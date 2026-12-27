#!/usr/bin/env node
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import process from "node:process"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

import { head, tail } from "./lib/text.mjs"
import { ArgError, loadPrompt, parseArgv } from "./lib/args.mjs"
import {
  ConfigError,
  accountEnv,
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
  withCliDefaults,
  defaultTimeoutMs,
  missingBinaryHint,
  nestedHostBlocked,
  normalizeCli,
  probeBinary,
  resolveBinary,
} from "./lib/backends.mjs"
import { enqueueInbox, inboxSummary, isSendMode, jobDir, withdraw } from "./lib/inbox.mjs"
import { runLiveJob, runOneshotJob, usesLive } from "./lib/live-run.mjs"
import { effortHint, modelListArgs, parseModelList } from "./lib/models.mjs"
import { extractTranscript } from "./lib/extract.mjs"
import { quota } from "./lib/quota.mjs"
import { previewPrompt } from "./lib/parse.mjs"
import { loadSchemaObject } from "./lib/schema.mjs"
import { DEFAULT_TIMEOUT_MS, pidRunning, runProcess } from "./lib/spawn.mjs"
import { prepareWorktree } from "./lib/worktree.mjs"
import {
  generateJobId,
  getJob,
  homeDir,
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
  updateJob,
  writeJobExtend,
  writeJobResult,
} from "./lib/state.mjs"
import { reportsSince, waitFor, waitForReport, watch } from "./lib/watch.mjs"
import {
  NameTakenError,
  appendEvent,
  claimName,
  clip,
  findJob,
  findJobs,
  jobAlive,
  jobStatusNow,
  matchJobs,
  readEvents,
  readFinal,
  requestStop,
  workerNote,
  workerRow,
  writeFinal,
  writePulse,
} from "./lib/workers.mjs"

const SCRIPT = fileURLToPath(import.meta.url)
const PULSE_MS = 5000
/** A detached run has no host shell above it, so only a forgotten one should hit this. */
const DETACHED_TIMEOUT_MS = 12 * 60 * 60 * 1000

const USAGE = `Usage:
  node cli-delegate.mjs run --cli <grok|cursor|claude|codex|agy> [options] <prompt>
  node cli-delegate.mjs resume --cli <grok|cursor|claude|codex|agy> [--id <session>] [prompt]
  node cli-delegate.mjs run --cli codex --name <worker> --detach --cwd <dir> --prompt-file <abs>
  node cli-delegate.mjs send --id <job|name> [--id …] --mode now|next|interrupt (--prompt "…" | --prompt-file <abs>)
  node cli-delegate.mjs report --id <name> [--question] (--prompt "…" | --prompt-file <abs>)   # called by a worker
  node cli-delegate.mjs watch [--once [--min-ms N]] [--events report,question,error,lost] [--max-chars N] <name|pattern>...
  node cli-delegate.mjs watch <name> --until <report-regex> [--since <ISO>] [--timeout <ms>]
  node cli-delegate.mjs reports <name|pattern>... [--since <ISO>]
  node cli-delegate.mjs wait <name|pattern>... [--timeout <ms>]
  node cli-delegate.mjs stop <name|pattern>...
  node cli-delegate.mjs status [--running] [<name|pattern>...] [--cli <name>] [--cwd <dir>]
  node cli-delegate.mjs show <job|name>
  node cli-delegate.mjs extend [--id <jobId>] [--timeout <ms>]
  node cli-delegate.mjs extract --file <jsonl> [--max-chars N]
  node cli-delegate.mjs list [--cli <name>] [--cwd <dir>] [--limit N]
  node cli-delegate.mjs sessions [--cli <name>] [--cwd <dir>] [--limit N]
  node cli-delegate.mjs which --cli <name>
  node cli-delegate.mjs models [--cli <name>]
  node cli-delegate.mjs quota   # last recorded Codex limits per account, offline
  node cli-delegate.mjs config
  node cli-delegate.mjs config get <key>
  node cli-delegate.mjs config set <key> <value>

Options for run/resume:
  --cwd <dir>            Workspace (default: current directory)
  --prompt-file <path>   Repeat to join files in order with a blank line (also on send)
  --schema <file>        JSON Schema file. Grok/Claude/agy: --json-schema; Codex: --output-schema
  --worktree             New throwaway git worktree from the current checkout HEAD
  --worktree-name <slug> Sticky named lane (implies --worktree). Reuse across runs
  --allow-stale          Do not warn when a reused worktree is behind source HEAD
  --model <id>           Optional. Omit to use the child CLI default
                         (agy has no print-mode default: omitting sends gemini-4-neon-high;
                          codex: gpt-6.3-astra, effort from codex.effort or xhigh)
  --effort <level>       Optional. low|medium|high|xhigh|max; Codex also ultra|persistent
  --settings <name|file> Claude overlay. Name from config.json, or a JSON path.
                         Omit to leave Claude on its own default settings.
  --read-only            Plan/review mode, no edits
  --fast / --no-fast     Codex: twice the speed for twice the usage, or not. With send, how a finished worker goes on
  --last, --resume-last  Most recently updated session for this cwd+cli
  --resume <id>          Continue a specific session id (required when several exist)
  --fresh                Force a new session
  --name <worker>        Name the job. send/stop/status/watch take the name. The child is told how to
                         report back, and send continues its session after it finished
  --detach               Return at once. The job outlives this shell and the host
  --account <name>       Codex login folder stored as codex.accounts.<name>
  --allow-nested         Allow spawning the same CLI as the current host
  --timeout <ms>         Kill after this many milliseconds (default 3000000; detached 12 h).
                         On extend: add this many ms from now (default 3000000)
  --                     Extra argv passed through to the child CLI
`

function clipText(text, max = 2000) {
  const value = String(text ?? "").trim()
  if (value.length <= max) return value
  return tail(value, max)
}

class CliError extends Error {}

function fail(message, extra = {}) {
  throw Object.assign(new CliError(message), { extra })
}

function parseArgs(argv) {
  try {
    const base = process.env.CLI_DELEGATE_LAUNCH_DIR
    delete process.env.CLI_DELEGATE_LAUNCH_DIR
    return parseArgv(argv, base)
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

  let env
  try {
    env = accountEnv(cli, options.account)
  } catch (error) {
    fail(error.message, { cli })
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
    }, env)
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

  // Its session is stored with the login it ran on.
  if (continuing && !options.account && resumeTarget.job?.account) {
    options.account = resumeTarget.job.account
    try {
      env = accountEnv(cli, options.account)
    } catch (error) {
      fail(error.message, { cli })
    }
  }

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
    env,
    resumeId: resumeTarget.resumeId,
    continueLast: resumeTarget.continueLast,
    warnings,
  }
}

function touchJob(jobId, patch) {
  try {
    updateJob(jobId, patch)
  } catch {
    // bookkeeping must not end the run
  }
}

async function runDelegate(options) {
  if (options.detach) return startDetached(process.argv.slice(2), options)
  const prepared = prepareDelegate(options)
  const jobId = options.jobId || generateJobId()
  const picked = withCliDefaults(prepared.cli, options.model, options.effort)
  // The brief as given stays the job's title; the note is only for the child.
  const prompt = options.name && !options.noNote
    ? `${prepared.prompt}\n${workerNote(options.name, SCRIPT)}`
    : prepared.prompt
  const pulse = { pid: process.pid, activityAt: Date.now(), said: undefined }
  const beat = () => {
    try {
      writePulse(jobId, pulse)
    } catch {
      // the next one is due in seconds
    }
  }
  beat()
  const facts = {
    name: options.name || null,
    account: options.account || null,
    model: picked.model,
    effort: picked.effort,
    settings: options.settings || null,
    readOnly: Boolean(options.readOnly),
    fast: options.fast,
    extraArgs: options.extraArgs,
  }
  const startedAt = new Date().toISOString()
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs(prepared.cli)
  const until = Date.now() + timeoutMs
  const deadline = new Date(until).toISOString()
  writeJobExtend(jobId, until)
  const first = {
    ...facts,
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
  }
  try {
    recordJob(first, process.env, options.name ? claimName(options.name, jobId) : undefined)
  } catch (error) {
    if (!(error instanceof NameTakenError)) throw error
    fail(error.message, { code: "name_taken", jobId: error.job.id })
  }
  const heart = setInterval(beat, PULSE_MS)
  const event = (value) => {
    try {
      appendEvent(jobId, value)
    } catch {
      // the final result is kept apart from the events
    }
  }
  event({ type: "started", cli: prepared.cli, model: picked.model, effort: picked.effort, account: options.account })
  // The last answer comes with `finished`; one that another turn follows is told by itself.
  let answered = null
  const tellAnswer = () => {
    if (answered) event({ type: "turn", status: answered.status, text: answered.result || answered.error })
    answered = null
  }
  const spec = {
    cli: prepared.cli,
    binary: prepared.binary,
    prompt,
    cwd: options.cwd,
    env: prepared.env,
    write: !options.readOnly,
    readOnly: Boolean(options.readOnly),
    resumeId: prepared.resumeId,
    continueLast: prepared.continueLast,
    model: options.model,
    effort: options.effort,
    settings: options.settings,
    fast: options.fast,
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
    onActivity(said) {
      pulse.activityAt = Date.now()
      if (said) pulse.said = clip(said, 300)
    },
    onTurnStart: tellAnswer,
    onTurn(turn, more) {
      tellAnswer()
      answered = turn
      if (more) tellAnswer()
    },
  }
  const outcome = usesLive(prepared.cli, options)
    ? await runLiveJob(spec)
    : await runOneshotJob(spec)
  const continued = Boolean(prepared.resumeId || prepared.continueLast)
  const job = {
    ...facts,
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
  const payload = {
    status: outcome.status,
    cli: prepared.cli,
    ...(options.name && { name: options.name }),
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
    job.error = payload.error
  }
  clearInterval(heart)
  // The answer goes to disk before the job counts as finished.
  writeJobResult(jobId, outcome.result)
  writeFinal(jobId, payload)
  event({ type: "finished", status: outcome.status, text: outcome.result, error: payload.error })
  try {
    recordJob(job)
  } catch (error) {
    payload.warnings.push(`job record not saved: ${error.message}`)
  }
  print(payload, { success: 0, partial: 124, stopped: 130 }[outcome.status] ?? 1)
}

/**
 * Start the same command in a process of its own and return once it has taken
 * the job, or with the error it ended on. Its brief has been read by then.
 */
async function startDetached(argv, options) {
  const jobId = options.jobId || generateJobId()
  const end = argv.indexOf("--")
  const own = (end < 0 ? argv : argv.slice(0, end)).filter((token) => token !== "--detach")
  own.push("--job-id", jobId)
  if (!options.timeoutGiven) own.push("--timeout", String(DETACHED_TIMEOUT_MS))
  const dir = jobDir(jobId)
  fs.mkdirSync(dir, { recursive: true })
  const outFile = path.join(dir, "runner.out")
  const out = fs.openSync(outFile, "w")
  const child = spawn(process.execPath, [SCRIPT, ...own, ...(end < 0 ? [] : argv.slice(end))], {
    // A checkout cleanup may kill every process whose cwd is that checkout.
    // Only the vendor process belongs in a workspace.
    cwd: dir,
    env: { ...process.env, CLI_DELEGATE_HOME: homeDir(), CLI_DELEGATE_LAUNCH_DIR: process.cwd() },
    detached: true,
    windowsHide: true,
    stdio: ["ignore", out, out],
  })
  fs.closeSync(out)
  let ended = null
  child.on("error", (error) => (ended = { error }))
  child.on("exit", (code) => (ended = { code }))
  for (;;) {
    const job = getJob(jobId)
    if (job) {
      child.unref()
      return {
        status: "started",
        name: job.name,
        jobId,
        cli: job.cli,
        model: job.model,
        effort: job.effort,
        account: job.account,
        cwd: job.cwd,
        worktreePath: job.worktreePath,
      }
    }
    if (ended) {
      const text = fs.readFileSync(outFile, "utf8")
      try {
        return JSON.parse(text)
      } catch {
        return { status: "error", error: ended.error?.message || clipText(text) || `exit ${ended.code}` }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

function print(value, exitCode) {
  // Old jobs can contain a lone surrogate. Escaping it as JSON would still
  // leave a string that downstream readers cannot encode as UTF-8.
  const clean = (_, v) => typeof v === "string" ? v.replace(/[\ud800-\udfff]/gu, "�") : v
  const text = JSON.stringify(value, clean, 2) + "\n"
  process.stdout.write(text, exitCode === undefined ? undefined : () => process.exit(exitCode))
}

function cmdExtend(options) {
  const id = options.resumeId || options.positional[0]
  let job = findJob(id)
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
  updateJob(job.id, { deadline })
  print({
    status: "success",
    jobId: job.id,
    cli: job.cli,
    pid: job.pid,
    addedMs: addMs,
    until,
    deadline,
  })
}

async function cmdSend(options) {
  const id = options.resumeId || options.positional[0]
  if (!id) fail("Pass --id <jobId>.")
  if (!isSendMode(options.mode)) fail("Pass --mode now, next, or interrupt.")
  let prompt
  try {
    prompt = loadPrompt(options)
  } catch (error) {
    fail(error instanceof ArgError ? error.message : error.message)
  }
  if (!prompt) fail("A prompt is required. Pass --prompt or --prompt-file.")
  const ids = options.ids || [id]
  const deliveries = new Map()
  const results = await Promise.all(findJobs(ids).map(async (job, i) => {
    if (!job) return { status: "error", error: `Unknown job ${ids[i]}` }
    try {
      if (!deliveries.has(job.id)) deliveries.set(job.id, sendOne(job, prompt, options))
      return await deliveries.get(job.id)
    } catch (error) {
      return { status: "error", error: error.message, ...error.extra }
    }
  }))
  const failed = results.some((row) => row.status === "error")
  if (failed) process.exitCode = 1
  if (results.length === 1) return print(results[0])
  print({
    status: failed ? "error" : "success",
    results: results.map((row, i) => ({ id: ids[i], ...row })),
  })
}

async function sendOne(job, prompt, options) {
  for (let attempt = 0; attempt < 3; attempt++) {
    // Named: whoever holds the name now, also when that changed a moment ago.
    if (job.name && attempt) job = findJob(job.name)
    if (jobAlive(job)) {
      const message = enqueueInbox(job.id, { mode: options.mode, prompt })
      // The runner looks four times a second. One that just finished looks no more.
      for (let i = 0; i < 40 && jobAlive(getJob(job.id)); i++) {
        if (!inboxSummary(job.id).ids.includes(message.messageId)) break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      if (jobAlive(getJob(job.id)) || !withdraw(job.id, message.messageId)) {
        return { status: "accepted", messageId: message.messageId, jobId: job.id, mode: options.mode }
      }
    }
    if (!job.name || !job.sessionId) {
      fail("job_finished", { hint: "Job has finished. Use resume.", jobId: job.id })
    }
    const started = await continueWorker({
      ...job,
      fast: options.fast ?? job.fast,
      effort: job.cli === "codex" ? options.effort ?? job.effort : job.effort,
    }, prompt)
    if (started.status === "started") return { ...started, status: "resumed", from: job.id }
    if (started.code !== "name_taken") return started
  }
  fail("The worker kept changing while the message was sent. Check status and send again.", { jobId: job.id })
}

/** A finished worker goes on in its own session, set up the way it was. */
function continueWorker(job, prompt) {
  const jobId = generateJobId()
  const promptFile = path.join(jobDir(jobId), "prompt.txt")
  fs.mkdirSync(path.dirname(promptFile), { recursive: true })
  fs.writeFileSync(promptFile, prompt, "utf8")
  const argv = ["resume", "--cli", job.cli, "--resume", job.sessionId, "--cwd", job.sourceCwd || job.cwd]
  argv.push("--name", job.name, "--no-note", "--allow-nested", "--allow-stale", "--prompt-file", promptFile)
  for (const flag of ["model", "effort", "account", "settings"]) if (job[flag]) argv.push(`--${flag}`, job[flag])
  if (job.readOnly) argv.push("--read-only")
  if (typeof job.fast === "boolean") argv.push(job.fast ? "--fast" : "--no-fast")
  if (job.extraArgs?.length) argv.push("--", ...job.extraArgs)
  return startDetached(argv, { jobId })
}

/** Called by a worker while it works. */
function cmdReport(options) {
  const job = findJob(options.resumeId || process.env.CLI_DELEGATE_JOB)
  if (!job) fail("Pass --id <name>.")
  let text
  try {
    text = loadPrompt(options)
  } catch (error) {
    fail(error.message)
  }
  if (!text.trim()) fail("Pass --prompt or --prompt-file.")
  appendEvent(job.id, { type: "report", text, question: options.question })
  print({ status: "accepted", name: job.name, jobId: job.id })
}

function chosen(options) {
  const patterns = [...(options.resumeId ? [options.resumeId] : []), ...options.positional]
  if (!patterns.length) fail("Pass a worker's name, a pattern like 'team-*', or a job id.")
  return patterns
}

async function cmdStop(options) {
  const patterns = chosen(options)
  const jobs = matchJobs(patterns).filter((job) => jobAlive(job))
  for (const job of jobs) requestStop(job.id)
  await waitFor(jobs, { timeoutMs: 15000 })
  print({
    status: "success",
    stopped: jobs.map((job) => ({ name: job.name || null, jobId: job.id, status: jobStatusNow(getJob(job.id)) })),
  })
}

async function cmdWait(options) {
  const jobs = matchJobs(chosen(options))
  if (!jobs.length) fail("No such job.")
  const done = await waitFor(jobs, { timeoutMs: options.timeoutGiven ? options.timeoutMs : Infinity })
  const rows = jobs.map((job) => readFinal(job.id) || workerRow(getJob(job.id)))
  print(rows.length === 1 ? rows[0] : { status: done ? "success" : "running", jobs: rows })
}

function cmdStatus(options) {
  if (options.running) {
    const cli = options.cli ? requireCli(options.cli) : null
    const patterns = options.positional.length || options.resumeId ? chosen(options) : ["*"]
    for (const job of matchJobs(patterns)) {
      if ((cli && cli !== job.cli) || !jobAlive(job)) continue
      const row = workerRow(job)
      const said = (row.said || "-").replace(/\s+/gu, " ")
      process.stdout.write(`${row.name || row.jobId}\t${row.minutes ?? "?"} min\tquiet ${row.quietSeconds ?? "?"}s\t${said}\n`)
    }
    return
  }
  if (options.positional.length || options.resumeId) {
    return print({ status: "success", workers: matchJobs(chosen(options)).map((job) => workerRow(job)) })
  }
  const cli = options.cli ? requireCli(options.cli) : null
  const jobs = listJobs({ cli, cwd: options.cwd, limit: 20 }).map((job) => {
    const summary = inboxSummary(job.id)
    return { ...job, status: jobStatusNow(job), inboxPending: summary.pending, deliveries: summary.deliveries }
  })
  const last = cli ? lastSession(cli, options.cwd) : null
  print({ status: "success", cli, cwd: options.cwd, lastSessionId: last, jobs })
}

async function cmdWhich(options) {
  const cli = requireCli(options.cli)
  const binary = resolveBinary(cli)
  if (!binary) fail(missingBinaryHint(cli), { cli })
  const probe = await probeBinary(cli, binary)
  print({ status: "success", cli, binary, ready: probe.ok, detail: probe.detail })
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
      error: head((spawned.stderr || spawned.stdout).trim(), 800) || `exit ${spawned.exitCode}`,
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
    return print(one, one.status === "error" ? 1 : 0)
  }
  print({ status: "success", results })
}

function cmdSessions(options) {
  const cli = options.cli ? requireCli(options.cli) : null
  const limit = options.limit ?? 20
  const sessions = (cli ? [cli] : CLI_NAMES)
    .flatMap((name) => listResumeCandidates(name, options.cwd, process.env, { limit }))
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
    .slice(0, limit)
  print({ status: "success", cli, cwd: options.cwd, sessions })
}

function cmdShow(options) {
  const id = options.resumeId || options.positional[0]
  if (!id) fail("Pass a job id.")
  const job = findJob(id)
  if (!job) fail(`Unknown job ${id}`)
  const { events } = readEvents(job.id)
  const reports = events.filter((event) => event.type === "report")
  const turns = events.filter((event) => event.type === "turn")
  print({
    status: "success",
    job: { ...job, status: jobStatusNow(job) },
    result: readJobResult(job.id),
    ...(reports.length && { reports: reports.map(({ at, text, question }) => ({ at, text, question })) }),
    ...(turns.length && { turns }),
  })
}

function cmdConfig(options) {
  const [action, key, ...rest] = options.positional
  try {
    if (!action || action === "show" || action === "path") {
      const file = configPath()
      const exists = fs.existsSync(file)
      const config = loadConfig()
      print({
        status: "success",
        path: file,
        exists,
        example: exampleConfigPath(),
        keys: knownConfigKeys(config),
        config,
        probe: { claude: { settings: probeClaudeSettings(config) } },
      })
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
      if (typeof value === "string" && key !== "codex.effort") payload.exists = fs.existsSync(value)
      print(payload)
      return
    }
    if (action === "set") {
      const config = loadConfig()
      if (!key) fail("Pass a key. Known: " + knownConfigKeys(config).join(", "))
      const raw = rest.join(" ").trim()
      if (!raw) fail(`Pass a value for ${key}, or null to remove it.`)
      const value = setConfigValue(config, key, raw === "null" ? "" : raw)
      const file = saveConfig(config)
      const payload = { status: "success", path: file, key, value }
      if (typeof value === "string" && key !== "codex.effort") payload.exists = fs.existsSync(value)
      print(payload)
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
  print({ status: "success", file, chars: text.length, result: text })
}

async function main() {
  const argv = process.argv.slice(2)
  const parsed = parseArgs(argv)
  if (!parsed.command || parsed.help || parsed.command === "help") {
    process.stderr.write(USAGE)
    process.exit(parsed.help || parsed.command === "help" ? 0 : 2)
  }

  if (parsed.command === "run" || parsed.command === "resume") {
    const started = await runDelegate(parsed)
    if (started) {
      print(started, started.status === "started" ? 0 : 1)
    }
  } else if (parsed.command === "send") {
    await cmdSend(parsed)
  } else if (parsed.command === "report") {
    cmdReport(parsed)
  } else if (parsed.command === "reports") {
    print({ status: "success", reports: reportsSince(chosen(parsed), parsed.since) })
  } else if (parsed.command === "watch" && parsed.until) {
    await waitForReport(chosen(parsed), {
      until: parsed.until, since: parsed.since, maxChars: parsed.maxChars,
      timeoutMs: parsed.timeoutGiven ? parsed.timeoutMs : Infinity,
    })
  } else if (parsed.command === "watch") {
    await watch(chosen(parsed), parsed)
  } else if (parsed.command === "wait") {
    await cmdWait(parsed)
  } else if (parsed.command === "stop") {
    await cmdStop(parsed)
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
  } else if (parsed.command === "quota") {
    try {
      print({ status: "success", accounts: quota(loadConfig().codex.accounts) })
    } catch {
      fail("Cannot read Codex quota. Check the account configuration.")
    }
  } else if (parsed.command === "config") {
    cmdConfig(parsed)
  } else {
    fail(`Unknown command '${parsed.command}'`)
  }
}

try {
  await main()
} catch (error) {
  if (!(error instanceof CliError)) throw error
  print({ status: "error", error: error.message, ...error.extra }, 1)
}
