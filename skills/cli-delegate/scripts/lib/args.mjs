import fs from "node:fs"
import path from "node:path"
import process from "node:process"

import { looksLikeSettingsPath } from "./config.mjs"
import { win32FromHostPath } from "./paths.mjs"
import { DEFAULT_TIMEOUT_MS } from "./spawn.mjs"
import { isWorkerName } from "./workers.mjs"

export class ArgError extends Error {}

function nextValue(rest, i, token) {
  const value = rest[i + 1]
  if (value === undefined) throw new ArgError(`Missing value for ${token}`)
  return value
}

/**
 * Parse cli-delegate argv (without the node/script prefix).
 * Throws ArgError on bad flags. Does not read --prompt-file contents.
 */
export function parseArgv(argv, base = process.cwd()) {
  let [command, ...rest] = argv
  if (command === "--help" || command === "-h") {
    return {
      command: "help",
      positional: [],
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxChars: 8000,
      extraArgs: [],
      help: true,
    }
  }
  const options = {
    command: command || "",
    positional: [],
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxChars: command === "watch" ? undefined : 8000,
    extraArgs: [],
  }
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]
    const next = () => {
      const value = nextValue(rest, i, token)
      i += 1
      return value
    }
    if (token === "--cli") options.cli = next()
    else if (token === "--cwd") options.cwd = next()
    else if (token === "--model") options.model = next()
    else if (token === "--effort") options.effort = next()
    else if (token === "--settings") options.settings = next()
    else if (token === "--resume") options.resumeId = next()
    else if (token === "--id") {
      options.resumeId = next()
      if (command === "send") {
        options.ids ||= []
        options.ids.push(options.resumeId)
      }
    }
    else if (token === "--file") options.file = next()
    else if (token === "--prompt-file") {
      options.promptFile = next()
      options.promptFiles ||= []
      options.promptFiles.push(options.promptFile)
    }
    else if (token === "--prompt") options.explicitPrompt = next()
    else if (token === "--mode") options.mode = next()
    else if (token === "--schema") options.schema = next()
    else if (token === "--worktree-name") {
      options.worktreeName = next()
      options.worktree = true
    }
    else if (token === "--max-chars") options.maxChars = Number(next())
    else if (token === "--timeout") {
      options.timeoutMs = Number(next())
      options.timeoutGiven = true
    }
    else if (token === "--name") options.name = next()
    else if (token === "--account") options.account = next()
    else if (token === "--job-id") options.jobId = next()
    else if (token === "--detach") options.detach = true
    else if (token === "--question" && command === "report") options.question = true
    else if (token === "--events" && command === "watch") {
      const kinds = next().split(",").map((kind) => kind.trim())
      const allowed = ["started", "report", "question", "turn", "finished", "error", "lost"]
      if (kinds.some((kind) => !allowed.includes(kind))) {
        throw new ArgError(`--events takes a comma-separated list of ${allowed.join(", ")}.`)
      }
      options.events = new Set(kinds)
    }
    else if (token === "--min-ms" && command === "watch") options.minMs = Number(next())
    else if (token === "--running" && command === "status") options.running = true
    else if (token === "--since" && ["reports", "watch"].includes(command)) {
      options.since = Date.parse(next())
      if (!Number.isFinite(options.since)) throw new ArgError("--since takes an ISO timestamp.")
    }
    else if (token === "--until" && command === "watch") {
      const pattern = next()
      try {
        options.until = new RegExp(pattern, "u")
      } catch (error) {
        throw new ArgError(`Invalid --until: ${error.message}`)
      }
    }
    else if (token === "--once") options.once = true
    else if (token === "--no-note") options.noNote = true
    else if (token === "--limit") options.limit = Number(next())
    else if (token === "--resume-last" || token === "--last") options.continueLast = true
    else if (token === "--fresh") options.fresh = true
    else if (token === "--read-only") options.readOnly = true
    else if (token === "--fast") options.fast = true
    else if (token === "--no-fast") options.fast = false
    else if (token === "--allow-nested") options.allowNested = true
    else if (token === "--worktree") options.worktree = true
    else if (token === "--allow-stale") options.allowStale = true
    else if (token === "--help" || token === "-h") options.help = true
    else if (token === "--") {
      options.extraArgs = rest.slice(i + 1)
      break
    } else if (token.startsWith("--")) {
      throw new ArgError(`Unknown option ${token}`)
    } else {
      options.positional.push(token)
    }
  }
  if (command === "watch") {
    if (options.maxChars !== undefined && !(Number.isSafeInteger(options.maxChars) && options.maxChars > 0)) {
      throw new ArgError("--max-chars must be a positive integer.")
    }
    if (options.minMs !== undefined && (!options.once || !Number.isSafeInteger(options.minMs) || options.minMs < 0)) {
      throw new ArgError("--min-ms takes a nonnegative integer with watch --once.")
    }
    if (options.until && (options.events || options.minMs !== undefined)) {
      throw new ArgError("--until waits for reports alone. Omit --events and --min-ms.")
    }
  }
  if (command === "watch" && options.since !== undefined && !options.until) {
    throw new ArgError("Use --since with watch --until or reports.")
  }
  options.prompt = options.positional.join(" ").trim()
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1)) {
    throw new ArgError("--limit must be a positive integer.")
  }
  if ([Boolean(options.resumeId), Boolean(options.continueLast), Boolean(options.fresh)].filter(Boolean).length > 1) {
    throw new ArgError("Use only one of --resume/--id, --last/--resume-last, or --fresh.")
  }
  if (options.name !== undefined && !isWorkerName(options.name)) {
    throw new ArgError("--name takes letters, digits, dot, _ or -, up to 64, and does not start with run-.")
  }
  if (options.timeoutGiven && !(options.timeoutMs > 0)) {
    throw new ArgError("--timeout must be a positive number of milliseconds.")
  }
  const resolve = (file) => path.resolve(base, win32FromHostPath(file, process.platform, base))
  options.cwd = options.cwd ? resolve(options.cwd) : base
  if (options.settings && looksLikeSettingsPath(options.settings)) {
    options.settings = resolve(options.settings)
  }
  if (options.file) options.file = win32FromHostPath(options.file)
  if (options.promptFiles) {
    options.promptFiles = options.promptFiles.map(resolve)
    options.promptFile = options.promptFiles.at(-1)
  }
  if (options.schema) options.schema = resolve(options.schema)
  return options
}

export function loadPrompt(options) {
  const command = options.command
  if (
    (command === "run" || command === "resume") &&
    options.file &&
    !options.promptFile
  ) {
    throw new ArgError(
      "--file is for extract. Pass the task brief with --prompt-file."
    )
  }
  if (options.explicitPrompt && (options.promptFile || options.prompt)) {
    throw new ArgError("Pass either --prompt-file or --prompt, not both.")
  }
  if (options.explicitPrompt) return options.explicitPrompt
  if (options.promptFile) {
    if (options.prompt) {
      throw new ArgError("Pass either --prompt-file or a positional prompt, not both.")
    }
    return (options.promptFiles || [options.promptFile]).map((file) => {
      let text
      try {
        text = fs.readFileSync(file, "utf8")
      } catch (error) {
        throw new ArgError(`Cannot read --prompt-file ${file}: ${error.message}`)
      }
      const prompt = text.replace(/^\uFEFF/, "")
      if (!prompt.trim()) throw new ArgError("--prompt-file is empty.")
      return prompt
    }).join("\n\n")
  }
  return options.prompt || ""
}
