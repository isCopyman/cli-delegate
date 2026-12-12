#!/usr/bin/env node
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import process from "node:process"

import { ArgError, loadPrompt, parseArgv } from "./lib/args.mjs"
import {
  ConfigError,
  applyUserConfig,
  configPath,
  exampleConfigPath,
  getConfigValue,
  knownConfigKeys,
  loadConfig,
  probeClaudeSettings,
  saveConfig,
  setConfigValue,
} from "./lib/config.mjs"
import {
  CLI_NAMES,
  defaultTimeoutMs,
  missingBinaryHint,
  nestedHostBlocked,
  normalizeCli,
  probeBinary,
  resolveBinary,
} from "./lib/backends.mjs"
import { enqueueInbox, inboxSummary, isSendMode } from "./lib/inbox.mjs"
import { runLiveJob, runOneshotJob, usesLive } from "./lib/live-run.mjs"
import { effortHint, modelListArgs, parseModelList } from "./lib/models.mjs"
import { extractTranscript } from "./lib/extract.mjs"
import { previewPrompt } from "./lib/parse.mjs"
import { loadSchemaObject } from "./lib/schema.mjs"
import { DEFAULT_TIMEOUT_MS, pidRunning, runProcess } from "./lib/spawn.mjs"
import { prepareWorktree } from "./lib/worktree.mjs"
import {
  generateJobId,
  getJob,
  jobExtendPath,
  lastSession,
  lastWorktreePath,
  listJobs,
  listResumeCandidates,
  ResumeAmbiguousError,
  resolveResumeTarget,
  readJobExtend,
  readJobResult,
  recordJob,
  writeJobExtend,
  writeJobResult,
} from "./lib/state.mjs"

const USAGE = `Usage:
  node cli-delegate.mjs run --cli <grok|cursor|claude|codex|agy> [options] <prompt>
  node cli-delegate.mjs resume --cli <grok|cursor|claude|codex|agy> [--id <session>] [prompt]
  node cli-delegate.mjs send --id <jobId> --mode now|next|interrupt (--prompt "…" | --prompt-file <abs>)
  node cli-delegate.mjs status [--cli <name>] [--cwd <dir>]
  node cli-delegate.mjs show <jobId>
  node cli-delegate.mjs extend [--id <jobId>] [--timeout <ms>]
  node cli-delegate.mjs extract --file <jsonl> [--max-chars N]
  node cli-delegate.mjs list [--cli <name>] [--cwd <dir>] [--limit N]
  node cli-delegate.mjs sessions [--cli <name>] [--cwd <dir>] [--limit N]
  node cli-delegate.mjs which --cli <name>
  node cli-delegate.mjs models [--cli <name>]
  node cli-delegate.mjs config
  node cli-delegate.mjs config get <key>
  node cli-delegate.mjs config set <key> <value>

Options for run/resume:
  --cwd <dir>            Workspace (default: current directory)
  --prompt-file <path>   Task brief from a file (prefer this over a quoted prompt)
  --schema <file>        JSON Schema file. Grok/Claude/agy: --json-schema; Codex: --output-schema
  --worktree             New throwaway git worktree from the current checkout HEAD
  --worktree-name <slug> Sticky named lane (implies --worktree). Reuse across runs
  --allow-stale          Do not warn when a reused worktree is behind source HEAD
  --model <id>           Optional. Omit to use the child CLI default
                         (agy has no print-mode default: omitting sends gemini-4-neon-high;
                          codex: omitting sends gpt-6.3-astra, effort xhigh)
  --effort <level>       Optional. Unified effort: low|medium|high|xhigh|max
  --settings <name|file> Claude overlay. Name from config.json, or a JSON path.
                         Omit to leave Claude on its own default settings.
  --read-only            Plan/review mode, no edits
  --last, --resume-last  Most recently updated session for this cwd+cli
  --resume <id>          Continue a specific session id (required when several exist)
  --fresh                Force a new session
  --allow-nested         Allow spawning the same CLI as the current host
  --timeout <ms>         Kill after this many milliseconds (default 3000000).
                         On extend: add this many ms from now (default 3000000)
  --                     Extra argv passed through to the child CLI
`

function clipText(text, max = 2000) {
  const value = String(text ?? "").trim()
  if (value.length <= max) return value
  return value.slice(-max)
}

function fail(message, extra = {}) {
  process.stdout.write(
    `${JSON.stringify({ status: "error", error: message, ...extra }, null, 2)}\n`
  )
  process.exit(1)
}

function parseArgs(argv) {
  try {
    return parseArgv(argv)
  } catch (error) {
    fail(error instanceof ArgError ? error.message : error.message)
  }
}

function requireCli(raw) {
  const cli = normalizeCli(raw)
  if (!cli) fail(`Unknown --cli '${raw}'. Use grok, cursor, claude, codex, or agy.`)
  return cli
}

function prepareDelegate(options) {
  try {
    applyUserConfig(options)
  } catch (error) {
    fail(error instanceof ConfigError ? error.message : error.message)
  }
  const cli = requireCli(options.cli)
  let prompt
  try {
    prompt = loadPrompt(options)
  } catch (error) {
    fail(error instanceof ArgError ? error.message : error.message)
  }
  if (
    !prompt &&
    (options.continueLast || options.resumeId || options.command === "resume")
  ) {
    prompt =
      "Continue from the current thread state. Pick the next highest-value step and follow through until the task is resolved."
  }
  if (!prompt) fail("A prompt is required. Pass a positional prompt or --prompt-file.")

  if (nestedHostBlocked(cli, options)) {
    fail(
      `Refusing to nest ${cli} inside the same host. Pass --allow-nested, or pick another --cli. For a Claude overlay, pass --settings <name|file>.`
    )
  }

  const binary = resolveBinary(cli)
  if (!binary) fail(missingBinaryHint(cli), { cli })

  const warnings = []
  for (const key of options.configApplied ?? []) {
    warnings.push(`using ${key} from ${options.configPath}`)
  }
  if (options.schema) {
    try {
      loadSchemaObject(options.schema)
    } catch (error) {
      fail(error instanceof ArgError ? error.message : error.message)
    }
  }

  const sourceCwd = options.cwd
  options.sourceCwd = sourceCwd
  if (options.worktreeName) options.worktree = true

  let resumeTarget
  try {
    resumeTarget = resolveResumeTarget({
      cli,
      cwd: sourceCwd,
      command: options.command,
      resumeId: options.resumeId,
      continueLast: options.continueLast,
      fresh: options.fresh,
    })
  } catch (error) {
    if (error instanceof ResumeAmbiguousError) {
      fail(error.message, {
        cli,
        cwd: sourceCwd,
        candidates: error.candidates,
        hint: "Pass --resume <sessionId>, or --resume-last to take the newest.",
      })
    }
    fail(error.message)
  }

  const continuing = Boolean(
    resumeTarget.resumeId || resumeTarget.continueLast
  )

  if (continuing && resumeTarget.job?.worktreePath) {
    options.worktree = true
    options.worktreeName ||= resumeTarget.job.worktreeName || undefined
  }

  if (options.worktree) {
    try {
      let reusePath = null
      if (continuing && resumeTarget.job?.worktreePath) {
        reusePath = resumeTarget.job.worktreePath
      }
      if (continuing && !reusePath) reusePath = lastWorktreePath(cli, sourceCwd)
      const worktree = prepareWorktree({
        cwd: sourceCwd,
        cli,
        name: options.worktreeName,
        continuing,
        reusePath,
        allowStale: options.allowStale,
      })
      options.cwd = worktree.cwd
      options.worktreePath = worktree.cwd
      options.worktreeName = worktree.kind === "named" ? worktree.slug : null
      options.worktreeKind = worktree.kind
      options.sourceHead = worktree.sourceHead
      options.worktreeHead = worktree.worktreeHead
      warnings.push(...worktree.warnings)
      if (worktree.created) {
        warnings.push(
          `created ${worktree.kind} worktree ${worktree.cwd} at ${worktree.sourceHead.slice(0, 8)}`
        )
      }
    } catch (error) {
      fail(error instanceof ArgError ? error.message : error.message)
    }
  }

  if (options.readOnly && options.worktree) {
    warnings.push(
      "--read-only with --worktree hides uncommitted files in the source checkout. Drop --worktree for a review of the current tree."
    )
  }

  return {
    cli,
    prompt,
    binary,
    resumeId: resumeTarget.resumeId,
    continueLast: resumeTarget.continueLast,
    warnings,
  }
}

function touchJob(jobId, patch) {
  const current = getJob(jobId)
  if (!current) return
  recordJob({
    ...current,
    ...patch,
    updatedAt: new Date().toISOString(),
  })
}

async function runDelegate(options) {
  const prepared = prepareDelegate(options)
  const jobId = generateJobId()
  const startedAt = new Date().toISOString()
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs(prepared.cli)
  const until = Date.now() + timeoutMs
  const deadline = new Date(until).toISOString()
  writeJobExtend(jobId, until)
  recordJob({
    id: jobId,
    cli: prepared.cli,
    cwd: options.cwd,
    sourceCwd: options.sourceCwd || options.cwd,
    worktreePath: options.worktreePath || null,
    worktreeName: options.worktreeName || null,
    worktreeKind: options.worktreeKind || null,
    binary: prepared.binary,
    sessionId: null,
    resumeId: prepared.resumeId || null,
    continued: Boolean(prepared.resumeId || prepared.continueLast),
    status: "running",
    exitCode: null,
    promptPreview: previewPrompt(prepared.prompt),
    createdAt: startedAt,
    updatedAt: startedAt,
    pid: null,
    deadline,
  })
  const spec = {
    cli: prepared.cli,
    binary: prepared.binary,
    prompt: prepared.prompt,
    cwd: options.cwd,
    env: process.env,
    write: !options.readOnly,
    readOnly: Boolean(options.readOnly),
    resumeId: prepared.resumeId,
    continueLast: prepared.continueLast,
    model: options.model,
    effort: options.effort,
    settings: options.settings,
    extraArgs: options.extraArgs,
    schema: options.schema,
    jobId,
    deadlineAt: until,
    extendPath: jobExtendPath(jobId),
    onSpawn(pid) {
      touchJob(jobId, { pid })
    },
    onSession(sessionId) {
      touchJob(jobId, { sessionId })
    },
  }
  const outcome = usesLive(prepared.cli, options)
    ? await runLiveJob(spec)
    : await runOneshotJob(spec)
  const continued = Boolean(prepared.resumeId || prepared.continueLast)
  const job = {
    id: jobId,
    cli: prepared.cli,
    cwd: options.cwd,
    sourceCwd: options.sourceCwd || options.cwd,
    worktreePath: options.worktreePath || null,
    worktreeName: options.worktreeName || null,
    worktreeKind: options.worktreeKind || null,
    binary: prepared.binary,
    sessionId: outcome.sessionId,
    resumeId: prepared.resumeId || null,
    continued,
    status: outcome.status,
    exitCode: outcome.exitCode,
    promptPreview: previewPrompt(prepared.prompt),
    createdAt: startedAt,
    updatedAt: new Date().toISOString(),
    pid: getJob(jobId)?.pid ?? null,
    deadline,
  }
  writeJobResult(jobId, outcome.result)
  recordJob(job)

  const payload = {
    status: outcome.status,
    cli: prepared.cli,
    cwd: options.cwd,
    jobId,
    sessionId: outcome.sessionId,
    continued,
    exitCode: outcome.exitCode,
    result: outcome.result,
    warnings: prepared.warnings || [],
    worktreePath: options.worktreePath || null,
    worktreeKind: options.worktreeKind || null,
    turns: outcome.turns,
    messages: outcome.messages,
  }
  if (outcome.status !== "success") {
    payload.error = clipText(outcome.error) || `exit ${outcome.exitCode}`
  }
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  process.exit(outcome.status === "success" ? 0 : outcome.status === "partial" ? 124 : 1)
}

function cmdExtend(options) {
  const id = options.resumeId || options.positional[0]
  let job = id ? getJob(id) : null
  if (!job) {
    const cli = options.cli ? requireCli(options.cli) : null
    const running = listJobs({ cli, cwd: options.cwd, limit: 20 }).filter(
      (item) => item.status === "running" && pidRunning(item.pid)
    )
    if (running.length === 1) job = running[0]
    else if (running.length > 1) {
      fail("Multiple running jobs. Pass --id <jobId>.", {
        candidates: running.map((item) => ({
          jobId: item.id,
          cli: item.cli,
          pid: item.pid,
          deadline: item.deadline || null,
        })),
      })
    }
  }
  if (!job) fail("No running job. Pass --id <jobId> from the run JSON.")
  if (job.status !== "running" || !pidRunning(job.pid)) {
    fail(`Job ${job.id} is not running.`)
  }
  const addMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const until = Math.max(readJobExtend(job.id) || 0, Date.now() + addMs)
  writeJobExtend(job.id, until)
  const deadline = new Date(until).toISOString()
  recordJob({
    ...job,
    deadline,
    updatedAt: new Date().toISOString(),
  })
  process.stdout.write(
    `${JSON.stringify(
      {
        status: "success",
        jobId: job.id,
        cli: job.cli,
        pid: job.pid,
        addedMs: addMs,
        until,
        deadline,
      },
      null,
      2
    )}\n`
  )
}

function cmdSend(options) {
  const id = options.resumeId || options.positional[0]
  if (!id) fail("Pass --id <jobId>.")
  if (!isSendMode(options.mode)) fail("Pass --mode now, next, or interrupt.")
  const job = getJob(id)
  if (!job) fail(`Unknown job ${id}`)
  if (job.status !== "running") {
    fail("job_finished", {
      hint: "Job has finished. Use resume.",
      jobId: job.id,
    })
  }
  let prompt
  try {
    prompt = loadPrompt(options)
  } catch (error) {
    fail(error instanceof ArgError ? error.message : error.message)
  }
  if (!prompt) fail("A prompt is required. Pass --prompt or --prompt-file.")
  let message
  try {
    message = enqueueInbox(job.id, { mode: options.mode, prompt })
  } catch (error) {
    fail(error.message)
  }
  process.stdout.write(
    `${JSON.stringify(
      { status: "accepted", messageId: message.messageId, jobId: job.id, mode: options.mode },
      null,
      2
    )}\n`
  )
}

function cmdStatus(options) {
  const cli = options.cli ? requireCli(options.cli) : null
  const jobs = listJobs({ cli, cwd: options.cwd, limit: 20 }).map((job) => {
    const summary = inboxSummary(job.id)
    return { ...job, inboxPending: summary.pending, deliveries: summary.deliveries }
  })
  const last = cli ? lastSession(cli, options.cwd) : null
  process.stdout.write(
    `${JSON.stringify({ status: "success", cli, cwd: options.cwd, lastSessionId: last, jobs }, null, 2)}\n`
  )
}

async function cmdWhich(options) {
  const cli = requireCli(options.cli)
  const binary = resolveBinary(cli)
  if (!binary) fail(missingBinaryHint(cli), { cli })
  const probe = await probeBinary(cli, binary)
  process.stdout.write(
    `${JSON.stringify({ status: "success", cli, binary, ready: probe.ok, detail: probe.detail }, null, 2)}\n`
  )
}

async function listModelsForCli(cli) {
  const spec = modelListArgs(cli)
  const binary = resolveBinary(cli)
  if (!spec || spec.unsupported) {
    return {
      status: "unsupported",
      cli,
      binary: binary || null,
      source: spec?.source || null,
      default: null,
      models: [],
      note: spec?.note || "No models-list command. Omit --model; the child uses its own default.",
    }
  }
  const effort = effortHint(cli)
  if (!binary) {
    return { status: "error", cli, error: missingBinaryHint(cli), effort }
  }
  const spawned = await runProcess(binary, spec.args, {
    cwd: os.tmpdir(),
    timeoutMs: 25000,
  })
  if (spawned.exitCode !== 0) {
    return {
      status: "error",
      cli,
      binary,
      source: spec.source,
      error: (spawned.stderr || spawned.stdout).trim().slice(0, 800) || `exit ${spawned.exitCode}`,
      effort,
    }
  }
  const parsed = parseModelList(cli, spawned.stdout || spawned.stderr)
  return {
    status: parsed.error ? "error" : "success",
    cli,
    binary,
    source: spec.source,
    default: parsed.default,
    models: parsed.models,
    effort,
    error: parsed.error || undefined,
  }
}

async function cmdModels(options) {
  const names = options.cli ? [requireCli(options.cli)] : CLI_NAMES
  const results = []
  for (const cli of names) {
    results.push(await listModelsForCli(cli))
  }
  if (names.length === 1) {
    const one = results[0]
    process.stdout.write(`${JSON.stringify(one, null, 2)}\n`)
    process.exit(one.status === "error" ? 1 : 0)
  }
  process.stdout.write(`${JSON.stringify({ status: "success", results }, null, 2)}\n`)
}

function cmdSessions(options) {
  const cli = options.cli ? requireCli(options.cli) : null
  const limit = options.limit ?? 20
  const sessions = (cli ? [cli] : CLI_NAMES)
    .flatMap((name) => listResumeCandidates(name, options.cwd, process.env, { limit }))
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
    .slice(0, limit)
  process.stdout.write(
    `${JSON.stringify({ status: "success", cli, cwd: options.cwd, sessions }, null, 2)}\n`
  )
}

function cmdShow(options) {
  const id = options.resumeId || options.positional[0]
  if (!id) fail("Pass a job id.")
  const job = getJob(id)
  if (!job) fail(`Unknown job ${id}`)
  const result = readJobResult(id)
  process.stdout.write(`${JSON.stringify({ status: "success", job, result }, null, 2)}\n`)
}

function cmdConfig(options) {
  const [action, key, ...rest] = options.positional
  try {
    if (!action || action === "show" || action === "path") {
      const file = configPath()
      const exists = fs.existsSync(file)
      const config = loadConfig()
      process.stdout.write(
        `${JSON.stringify(
          {
            status: "success",
            path: file,
            exists,
            example: exampleConfigPath(),
            keys: knownConfigKeys(config),
            config,
            probe: { claude: { settings: probeClaudeSettings(config) } },
          },
          null,
          2
        )}\n`
      )
      return
    }
    if (action === "get") {
      const config = loadConfig()
      if (!key) fail("Pass a key. Known: " + knownConfigKeys(config).join(", "))
      const value = getConfigValue(config, key)
      const payload = {
        status: "success",
        path: configPath(),
        key,
        value,
      }
      if (typeof value === "string") payload.exists = fs.existsSync(value)
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
      return
    }
    if (action === "set") {
      const config = loadConfig()
      if (!key) fail("Pass a key. Known: " + knownConfigKeys(config).join(", "))
      const raw = rest.join(" ").trim()
      if (!raw) fail(`Pass a file path for ${key}, or null to remove that name.`)
      const value = setConfigValue(config, key, raw === "null" ? "" : raw)
      const file = saveConfig(config)
      const payload = { status: "success", path: file, key, value }
      if (typeof value === "string") payload.exists = fs.existsSync(value)
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
      return
    }
    fail(`Unknown config action '${action}'. Use show, get, or set.`)
  } catch (error) {
    fail(error instanceof ConfigError ? error.message : error.message)
  }
}

function cmdExtract(options) {
  const file = options.file || options.positional[0]
  if (!file) fail("Pass --file <jsonl>.")
  let raw
  try {
    raw = fs.readFileSync(file, "utf8")
  } catch (error) {
    fail(`Cannot read ${file}: ${error.message}`)
  }
  const text = extractTranscript(raw, options.maxChars)
  process.stdout.write(
    `${JSON.stringify({ status: "success", file, chars: text.length, result: text }, null, 2)}\n`
  )
}

const argv = process.argv.slice(2)
const parsed = parseArgs(argv)
if (!parsed.command || parsed.help || parsed.command === "help") {
  process.stderr.write(USAGE)
  process.exit(parsed.help || parsed.command === "help" ? 0 : 2)
}

if (parsed.command === "run" || parsed.command === "resume") {
  await runDelegate(parsed)
} else if (parsed.command === "send") {
  cmdSend(parsed)
} else if (parsed.command === "status") {
  cmdStatus(parsed)
} else if (parsed.command === "which") {
  await cmdWhich(parsed)
} else if (parsed.command === "models") {
  await cmdModels(parsed)
} else if (parsed.command === "sessions" || parsed.command === "list") {
  cmdSessions(parsed)
} else if (parsed.command === "show") {
  cmdShow(parsed)
} else if (parsed.command === "extend") {
  cmdExtend(parsed)
} else if (parsed.command === "extract") {
  cmdExtract(parsed)
} else if (parsed.command === "config") {
  cmdConfig(parsed)
} else {
  fail(`Unknown command '${parsed.command}'`)
}
