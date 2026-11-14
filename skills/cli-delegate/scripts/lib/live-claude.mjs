import { readJsonLines, writeJsonLine } from "./lines.mjs"

/**
 * Claude stream-json. Shapes measured 2026-11-15 (Claude 2.1.322):
 * a user message on stdin merges at the next tool boundary;
 * control_request interrupt ends the turn with result subtype
 * error_during_execution; the next user message starts a new turn.
 */
export function claudeLiveArgs(options) {
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
  ]
  if (options.resumeId) args.push("-r", options.resumeId)
  else if (options.continueLast) args.push("-c")
  else if (options.sessionId) args.push("--session-id", options.sessionId)
  if (options.settings) args.push("--settings", options.settings)
  args.push("--permission-mode", options.write ? "bypassPermissions" : "plan")
  if (options.model) args.push("--model", options.model)
  if (options.effort) args.push("--effort", options.effort)
  if (Array.isArray(options.extraArgs)) args.push(...options.extraArgs)
  return args
}

function userMessage(text) {
  return {
    type: "user",
    message: { role: "user", content: [{ type: "text", text: String(text ?? "") }] },
  }
}

export function attachClaude(child, { sessionId } = {}) {
  let requestSeq = 0
  let active = null
  let interruptRequested = false
  const state = { sessionId: sessionId || null }

  child.on("close", () => {
    if (!active) return
    const finish = active
    active = null
    interruptRequested = false
    finish({ status: "error", result: "" })
  })

  readJsonLines(child.stdout, (message) => {
    const fromEvent = message.session_id || message.sessionId
    if (typeof fromEvent === "string" && fromEvent) state.sessionId = fromEvent
    if (message.type !== "result" || !active) return
    const subtype = String(message.subtype || "")
    let status = "completed"
    if (interruptRequested || subtype === "error_during_execution") status = "interrupted"
    else if (message.is_error || (subtype && subtype !== "success")) status = "error"
    const result = message.result == null ? "" : String(message.result)
    const finish = active
    active = null
    interruptRequested = false
    finish({ status, result })
  })

  function ensureTurn() {
    if (!active) {
      const error = new Error("no active turn")
      error.code = "NO_TURN"
      throw error
    }
  }

  return {
    get sessionId() {
      return state.sessionId
    },
    async open() {
      return state.sessionId
    },
    startTurn(text) {
      if (active) throw new Error("turn already running")
      interruptRequested = false
      return new Promise((resolve, reject) => {
        active = resolve
        try {
          writeJsonLine(child.stdin, userMessage(text))
        } catch (error) {
          active = null
          reject(error)
        }
      })
    },
    async steer(text) {
      ensureTurn()
      writeJsonLine(child.stdin, userMessage(text))
    },
    async interrupt() {
      ensureTurn()
      interruptRequested = true
      requestSeq += 1
      writeJsonLine(child.stdin, {
        type: "control_request",
        request_id: `int-${requestSeq}`,
        request: { subtype: "interrupt" },
      })
    },
  }
}
