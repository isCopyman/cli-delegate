import { AGY_DEFAULT_MODEL, AGY_READ_ONLY_SETTINGS, agyDeniedReply } from "./backends.mjs"
import { readJsonLines, writeJsonLine } from "./lines.mjs"
import { killProcessTree } from "./spawn.mjs"

/**
 * Antigravity stream-json. Shapes measured 2026-11-29:
 * `-p=` (empty, with the equals sign) plus stream-json in and out.
 * Startup prints `init` with conversation_id. Each stdin line
 * `{"event":"user","message":{"role":"user","content":"…"}}` is one turn,
 * queued by agy itself, and ends with `result.result.response`.
 * No mid-turn cancel event. `--conversation <id>` resumes.
 */
export function agyLiveArgs(options) {
  const args = [
    "-p=",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
  ]
  if (options.resumeId) args.push("--conversation", options.resumeId)
  if (options.write) args.push("--dangerously-skip-permissions")
  else args.push("--mode", "plan", "--settings", AGY_READ_ONLY_SETTINGS)
  args.push("--model", options.model || AGY_DEFAULT_MODEL)
  if (options.effort) args.push("--effort", options.effort)
  if (Array.isArray(options.extraArgs)) args.push(...options.extraArgs)
  return args
}

function userMessage(text) {
  return {
    event: "user",
    message: { role: "user", content: String(text ?? "") },
  }
}

export function attachAgy(child) {
  let sessionId = null
  let sawInit = false
  let exited = false
  let interruptRequested = false
  let openWait = null
  const waiters = []

  function finishWaiters() {
    const pending = waiters.splice(0)
    pending.forEach((resolve, index) => {
      const interrupted = index === 0 && interruptRequested
      resolve({ status: interrupted ? "interrupted" : "error", result: "" })
    })
    interruptRequested = false
  }

  function failOpen(message) {
    if (!openWait || sawInit) return
    const reject = openWait.reject
    openWait = null
    reject(new Error(message))
  }

  child.on("error", () => {
    exited = true
    failOpen("spawn failed")
    finishWaiters()
  })
  child.on("close", () => {
    exited = true
    failOpen("child exited")
    finishWaiters()
  })

  readJsonLines(child.stdout, (message) => {
    if (message.event === "init") {
      if (typeof message.conversation_id === "string" && message.conversation_id) {
        sessionId = message.conversation_id
      }
      sawInit = true
      if (openWait) {
        const resolve = openWait.resolve
        openWait = null
        resolve(sessionId)
      }
      return
    }
    if (message.event !== "result") return
    const body = message.result || {}
    if (typeof body.conversation_id === "string" && body.conversation_id) {
      sessionId = body.conversation_id
    }
    const resolve = waiters.shift()
    if (!resolve) return
    const denied = agyDeniedReply(body)
    if (denied) return resolve({ status: "error", result: denied })
    const response = body.response == null ? "" : String(body.response)
    resolve({
      status: body.status === "SUCCESS" ? "completed" : "error",
      result: response,
    })
  })

  function noTurn() {
    const error = new Error("no active turn")
    error.code = "NO_TURN"
    return error
  }

  return {
    queuesInput: true,
    restartsOnInterrupt: true,
    get sessionId() {
      return sessionId
    },
    open() {
      if (sawInit) return Promise.resolve(sessionId)
      if (exited) return Promise.reject(new Error("child exited"))
      return new Promise((resolve, reject) => {
        openWait = { resolve, reject }
      })
    },
    startTurn(text) {
      if (exited) throw new Error("stdin closed")
      return new Promise((resolve, reject) => {
        waiters.push(resolve)
        try {
          writeJsonLine(child.stdin, userMessage(text))
        } catch (error) {
          waiters.pop()
          reject(error)
        }
      })
    },
    async steer() {
      throw noTurn()
    },
    async interrupt() {
      if (!waiters.length) throw noTurn()
      interruptRequested = true
      killProcessTree(child.pid)
    },
  }
}
