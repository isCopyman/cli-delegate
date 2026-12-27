import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import process from "node:process"

import os from "node:os"

import { head } from "./text.mjs"
import { interpretCliOutput } from "./parse.mjs"
export { agyDeniedReply } from "./parse.mjs"
import { schemaArgs } from "./schema.mjs"
import { DEFAULT_TIMEOUT_MS, runProcess, which, writeTempPrompt } from "./spawn.mjs"

export const CLI_NAMES = ["grok", "cursor", "claude", "codex", "agy"]

/**
 * `agy models` marks no default and print mode documents none, so a run with
 * no `--model` would depend on whatever the local install last selected.
 * Pin Neon instead, so a delegated run is reproducible.
 */
export const AGY_DEFAULT_MODEL = "gemini-4-neon-high"
/** The user's pick for delegated Codex work (2026-12-12): GPT-6.3 Astra at
 * xhigh. Used only when the caller names no model / effort. */
export const CODEX_DEFAULT_MODEL = "gpt-6.3-astra"
export const CODEX_DEFAULT_EFFORT = "xhigh"

/** Model and effort a run actually asks for: the caller's, else the CLI's
 * default here (Codex), else none — the child CLI's own default. */
export function withCliDefaults(cli, model, effort) {
  if (cli === "codex") {
    return { model: model || CODEX_DEFAULT_MODEL, effort: effort || CODEX_DEFAULT_EFFORT }
  }
  return { model: model || null, effort: effort || null }
}

/**
 * Read-only agy runs in plan mode, where reading a file outside the
 * workspace (a global AGENTS.md the prompt points at, a sibling repo) needs
 * a permission that headless mode cannot ask for. agy then auto-denies it
 * and ends the turn with an empty reply and `status: SUCCESS` (measured
 * 2026-12-05, agy 1.5.x). Pre-allow the reading tools for the session; a
 * bare tool name is not accepted, `name(*)` is.
 */
export const AGY_READ_ONLY_SETTINGS = JSON.stringify({
  permissions: {
    allow: ["read_file(*)", "view_file(*)", "list_dir(*)", "grep_search(*)", "find_by_name(*)"],
  },
})


export function normalizeCli(value) {
  const raw = String(value ?? "")
    .trim()
    .toLowerCase()
  if (raw === "cursor-agent" || raw === "cursor") return "cursor"
  if (raw === "claude-code" || raw === "claude") return "claude"
  if (raw === "antigravity" || raw === "antigravity-cli" || raw === "agy") return "agy"
  if (CLI_NAMES.includes(raw)) return raw
  return null
}

export function detectHost(env = process.env) {
  if (env.CLAUDECODE === "1" || env.CLAUDE_CODE_ENTRYPOINT) return "claude"
  if (env.CODEX_HOME && env.CODEX_CI) return "codex"
  // Grok TUI injects GROK_SESSION_ID / GROK_AGENT=1; GROK_HOME is often unset.
  if (env.GROK_SESSION_ID || env.GROK_AGENT || env.GROK_HOME || env.GROK) {
    return "grok"
  }
  return null
}

function winAgyCandidates(env = process.env) {
  const local = env.LOCALAPPDATA
  if (!local) return []
  return [path.join(local, "agy", "bin", "agy.exe")]
}

function winCursorCandidates(env = process.env) {
  const local = env.LOCALAPPDATA
  if (!local) return []
  return [
    path.join(local, "cursor-agent", "agent.cmd"),
    path.join(local, "cursor-agent", "cursor-agent.cmd"),
    path.join(local, "cursor-agent", "agent.exe"),
  ]
}

export function resolveBinary(cli, env = process.env) {
  if (cli === "grok") {
    return env.GROK_BINARY || which("grok", env)
  }
  if (cli === "claude") {
    return env.CLAUDE_BINARY || which("claude", env)
  }
  if (cli === "codex") {
    return env.CODEX_BINARY || which("codex", env)
  }
  if (cli === "agy") {
    if (env.AGY_BINARY) return env.AGY_BINARY
    const named = which("agy", env)
    if (named) return named
    for (const candidate of winAgyCandidates(env)) {
      if (fs.existsSync(candidate)) return candidate
    }
    return null
  }
  if (cli === "cursor") {
    if (env.CURSOR_AGENT_BIN) return env.CURSOR_AGENT_BIN
    const named = which("cursor-agent", env)
    if (named) return named
    for (const candidate of winCursorCandidates(env)) {
      if (fs.existsSync(candidate)) return candidate
    }
    return null
  }
  return null
}

export function normalizeEffort(raw) {
  const value = String(raw ?? "").trim().toLowerCase()
  return value || null
}

/** Map a unified effort string onto what each CLI actually accepts. */
export function effortForCli(cli, raw) {
  const effort = normalizeEffort(raw)
  if (!effort) return null
  if (cli === "grok") {
    if (effort === "xhigh" || effort === "max" || effort === "ultracode") return "high"
    return effort
  }
  if (cli === "claude") {
    if (effort === "ultracode") return "xhigh"
    return effort
  }
  if (cli === "codex") {
    // Which levels a model takes is the model's own list (`models --cli codex`).
    if (effort === "ultracode") return "ultra"
    return effort
  }
  if (cli === "agy") {
    // `agy --help`: --effort low|medium|high|xhigh|max.
    if (effort === "ultracode") return "max"
    return effort
  }
  if (cli === "cursor") return effort
  return effort
}

export function cursorModelWithEffort(model, effort) {
  const base = model && String(model).trim() ? String(model).trim() : null
  if (!effort) return base
  // `auto[effort=…]` is rejected. Bracket params only apply to a real model id.
  if (!base || base.toLowerCase() === "auto") return base
  const match = base.match(/^([^[]+)\[(.*)\]$/)
  if (!match) return `${base}[effort=${effort}]`
  const params = match[2]
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part && !part.toLowerCase().startsWith("effort="))
  params.push(`effort=${effort}`)
  return `${match[1]}[${params.join(",")}]`
}

export function nestedHostBlocked(cli, options = {}, env = process.env) {
  if (options.allowNested) return false
  const host = detectHost(env)
  if (!host) return false
  if (cli === "claude" && host === "claude" && !options.settings) return true
  if (cli === "codex" && host === "codex") return true
  if (cli === "grok" && host === "grok") return true
  return false
}

export function buildInvocation(cli, options) {
  const prompt = String(options.prompt ?? "")
  const cwd = path.resolve(options.cwd || process.cwd())
  const write = options.readOnly ? false : options.write !== false
  const resumeId = options.resumeId || null
  const continueLast = Boolean(options.continueLast) && !resumeId
  const picked = withCliDefaults(cli, options.model, options.effort)
  const model = picked.model
  const effort = effortForCli(cli, picked.effort)
  const extra = Array.isArray(options.extraArgs) ? options.extraArgs.map(String) : []
  const longPrompt = prompt.length > 3500
  const assignedSessionId =
    options.assignedSessionId ||
    (!resumeId && !continueLast && (cli === "grok" || cli === "claude")
      ? crypto.randomUUID()
      : null)

  if (cli === "grok") {
    const args = ["--no-alt-screen"]
    if (resumeId) args.push("-r", resumeId)
    else if (continueLast) args.push("-c")
    else if (assignedSessionId) args.push("--session-id", assignedSessionId)
    args.push("--cwd", cwd)
    if (write) {
      args.push("--always-approve")
      args.push("--permission-mode", "bypassPermissions")
    } else {
      args.push("--permission-mode", "plan")
      args.push("--sandbox", "read-only")
    }
    if (model) args.push("--model", model)
    if (effort) args.push("--effort", effort)
    args.push("--output-format", "json")
    args.push(...extra)
    args.push(...schemaArgs(cli, options.schema))
    const promptFile = writeTempPrompt(prompt)
    args.push("--prompt-file", promptFile)
    return {
      args,
      assignedSessionId,
      promptFile,
      lastMessageFile: null,
      input: null,
      format: "json",
    }
  }

  if (cli === "claude") {
    const args = ["-p"]
    const input = longPrompt ? prompt : null
    if (!longPrompt) args.push(prompt)
    args.push("--output-format", "json", "--bare")
    if (resumeId) args.push("-r", resumeId)
    else if (continueLast) args.push("-c")
    else if (assignedSessionId) args.push("--session-id", assignedSessionId)
    if (options.settings) args.push("--settings", options.settings)
    if (write) args.push("--dangerously-skip-permissions")
    else args.push("--permission-mode", "plan")
    if (model) args.push("--model", model)
    if (effort) args.push("--effort", effort)
    args.push(...extra)
    args.push(...schemaArgs(cli, options.schema))
    return {
      args,
      assignedSessionId,
      promptFile: null,
      lastMessageFile: null,
      input,
      format: "json",
    }
  }

  if (cli === "cursor") {
    const args = ["-p", "--output-format", "json", "--trust", "--workspace", cwd]
    if (resumeId) args.push("--resume", resumeId)
    else if (continueLast) args.push("--continue")
    if (write) args.push("--force")
    else args.push("--mode", "plan")
    const cursorModel = cursorModelWithEffort(model, effort)
    if (cursorModel) args.push("--model", cursorModel)
    args.push(...extra)
    args.push(...schemaArgs(cli, options.schema))
    return {
      args,
      assignedSessionId: null,
      promptFile: null,
      lastMessageFile: null,
      input: prompt,
      format: "json",
    }
  }

  if (cli === "agy") {
    // Flags first, prompt last: `-p` carries the prompt whether the vendor
    // parses it as the flag's value or as a trailing positional.
    // agy has no `--cwd`; the workspace is the spawn cwd.
    const args = ["--output-format", "json"]
    if (resumeId) args.push("-r", resumeId)
    else if (continueLast) args.push("-c")
    if (write) {
      // Same shape as Claude: skip the permission gate, no OS sandbox.
      // `--mode accept-edits` would still stop on non-edit tools.
      args.push("--dangerously-skip-permissions")
    } else {
      args.push("--mode", "plan", "--settings", AGY_READ_ONLY_SETTINGS)
    }
    args.push("--model", model || AGY_DEFAULT_MODEL)
    if (effort) args.push("--effort", effort)
    args.push(...extra)
    args.push(...schemaArgs(cli, options.schema))
    args.push("-p", prompt)
    return {
      args,
      assignedSessionId: null,
      promptFile: null,
      lastMessageFile: null,
      input: null,
      format: "json",
    }
  }

  if (cli === "codex") {
    const args = ["exec", "--skip-git-repo-check", "-C", cwd, "--json"]
    if (write) {
      // workspace-write (and even extra writable_roots) still force-mounts
      // `.git` read-only. Grok/Claude/Cursor write runs skip the permission
      // gate and do not use a Codex-style OS sandbox, so match that here.
      args.push("--dangerously-bypass-approvals-and-sandbox")
    } else args.push("--sandbox", "read-only")
    if (model) args.push("--model", model)
    if (effort) args.push("-c", `model_reasoning_effort="${effort}"`)
    args.push(...extra)
    args.push(...schemaArgs(cli, options.schema))
    const input = longPrompt ? prompt : null
    if (resumeId) args.push("resume", resumeId)
    else if (continueLast) args.push("resume", "--last")
    if (!longPrompt) args.push(prompt)
    return {
      args,
      assignedSessionId: null,
      promptFile: null,
      lastMessageFile: null,
      input,
      format: "jsonl",
    }
  }

  throw new Error(`Unsupported cli: ${cli}`)
}

export async function probeBinary(cli, binary, env = process.env) {
  const attempts = cli === "grok" ? [["version"], ["--version"]] : [["--version"]]
  let detail = ""
  for (const args of attempts) {
    const result = await runProcess(binary, args, {
      cwd: os.tmpdir(),
      timeoutMs: 8000,
      env,
    })
    detail = head((result.stdout || result.stderr).trim(), 400)
    if (result.exitCode === 0) return { ok: true, detail }
  }
  return { ok: false, detail }
}

export function interpretOutput(cli, stdout, stderr, assignedSessionId, lastMessage) {
  return interpretCliOutput(cli, stdout, stderr, assignedSessionId, lastMessage)
}

export function missingBinaryHint(cli) {
  if (cli === "cursor") {
    return "Install Cursor CLI (`curl https://cursor.com/install -fsS | bash`) or set CURSOR_AGENT_BIN. On Windows the binary is usually %LOCALAPPDATA%\\cursor-agent\\agent.cmd — prefer `cursor-agent`, not `agent`."
  }
  if (cli === "grok") return "Install Grok Build and ensure `grok` is on PATH, or set GROK_BINARY."
  if (cli === "claude") return "Install Claude Code so `claude` is on PATH, or set CLAUDE_BINARY."
  if (cli === "codex") return "Install Codex CLI so `codex` is on PATH, or set CODEX_BINARY."
  if (cli === "agy") {
    return "Install Antigravity CLI so `agy` is on PATH, or set AGY_BINARY. On Windows it is usually %LOCALAPPDATA%\\agy\\bin\\agy.exe."
  }
  return `CLI '${cli}' was not found on PATH.`
}

export function defaultTimeoutMs() {
  return DEFAULT_TIMEOUT_MS
}

export function tmpCleanup(...files) {
  for (const file of files) {
    if (!file) continue
    try {
      fs.rmSync(path.dirname(file), { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
}
