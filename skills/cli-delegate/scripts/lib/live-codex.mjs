import { readJsonLines, writeJsonLine } from "./lines.mjs"

/**
 * Codex app-server. Shapes measured 2026-11-15 (Codex 0.167.1):
 * initialize, initialized, thread/start|thread/resume, turn/start,
 * turn/steer, turn/interrupt. sandbox "danger-full-access" matches
 * the one-shot --dangerously-bypass-approvals-and-sandbox flag.
 */
export function codexLiveArgs(options) {
  const args = ["app-server"]
  if (Array.isArray(options.extraArgs)) args.push(...options.extraArgs)
  return args
}

export function codexPermission(write) {
  return write
    ? { sandbox: "danger-full-access", approvalPolicy: "never" }
    : { sandbox: "read-only", approvalPolicy: "never" }
}

function textInput(text) {
  return [{ type: "text", text: String(text ?? "") }]
}

function approvalResult(method, params, write) {
  if (method.includes("permissions/requestApproval")) {
    if (!write) return { permissions: [] }
    return { permissions: params?.permissions || [], scope: "session" }
  }
  if (/elicitation/i.test(method)) {
    return write
      ? { action: "accept", content: {} }
      : { action: "decline", content: null }
  }
  const writeRequest = /requestApproval|fileChange|commandExecution|exec|patch/i.test(method)
  if (!write && writeRequest) return { decision: "decline" }
  return { decision: "accept" }
}

/** The vendor's own reason, with its short code: "usageLimitExceeded: …". */
function turnError(error) {
  if (!error?.message) return undefined
  const info = error.codexErrorInfo
  const code = typeof info === "string" ? info : info && typeof info === "object" ? Object.keys(info)[0] : null
  return code && code !== "other" ? `${code}: ${error.message}` : error.message
}

export function attachCodex(child, { write, cwd, model, effort, fast, resumeId, onSay } = {}) {
  let nextId = 1
  const pending = new Map()
  let threadId = resumeId || null
  let turnId = null
  let agentText = ""
  let active = null
  let turnRunning = false

  function request(method, params) {
    const id = nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, resolve)
      try {
        writeJsonLine(child.stdin, { jsonrpc: "2.0", id, method, params })
      } catch (error) {
        pending.delete(id)
        reject(error)
      }
    })
  }

  function notify(method, params) {
    writeJsonLine(child.stdin, { jsonrpc: "2.0", method, params })
  }

  function say(text) {
    try {
      onSay?.(text)
    } catch {
      // bookkeeping must not end the turn
    }
  }

  function finish(status, result, error) {
    const done = active
    active = null
    turnRunning = false
    turnId = null
    if (done) done({ status, result: result || "", ...(error && { error }) })
  }

  function failAll(message) {
    for (const resolve of pending.values()) resolve({ error: { message } })
    pending.clear()
    if (turnRunning) finish("error", agentText, message)
  }
  child.on("error", () => failAll("spawn failed"))
  child.on("close", () => failAll("child exited"))

  readJsonLines(child.stdout, (message) => {
    if (message.id != null && message.method) {
      const result = approvalResult(message.method, message.params, write !== false)
      try {
        writeJsonLine(child.stdin, { jsonrpc: "2.0", id: message.id, result })
      } catch {
        // child already gone
      }
      return
    }
    if (message.id != null && pending.has(message.id)) {
      const resolve = pending.get(message.id)
      pending.delete(message.id)
      resolve(message)
      return
    }
    const method = message.method
    const params = message.params || {}
    if (method === "turn/started") {
      const id = params.turn?.id
      if (id) turnId = id
      return
    }
    if (method === "item/completed" && params.item?.type === "agentMessage") {
      if (typeof params.item.text === "string") {
        agentText = params.item.text
        say(agentText)
      }
      return
    }
    if (method === "error") {
      if (params.willRetry) say(`retrying: ${turnError(params.error) || "unknown error"}`)
      return
    }
    if (method === "turn/completed") {
      const raw = String(params.turn?.status || "completed").toLowerCase()
      const status = raw === "interrupted" ? "interrupted" : raw === "completed" ? "completed" : "error"
      finish(status, agentText, status === "error" ? turnError(params.turn?.error) || raw : undefined)
    }
  })

  function noTurn() {
    const error = new Error("no active turn")
    error.code = "NO_TURN"
    return error
  }

  async function waitForTurnId() {
    const deadline = Date.now() + 2000
    while (turnRunning && !turnId && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  return {
    get sessionId() {
      return threadId
    },
    async open() {
      const init = await request("initialize", {
        clientInfo: { name: "cli-delegate", version: "0.1.0" },
      })
      if (init.error) throw new Error(init.error.message || "initialize failed")
      notify("initialized", {})
      const permission = codexPermission(write !== false)
      const params = {
        cwd,
        approvalPolicy: permission.approvalPolicy,
        sandbox: permission.sandbox,
      }
      if (model) params.model = model
      let response
      if (resumeId) {
        response = await request("thread/resume", {
          threadId: resumeId,
          excludeTurns: true,
          ...params,
        })
      } else {
        response = await request("thread/start", params)
      }
      if (response.error) throw new Error(response.error.message || "thread open failed")
      threadId = response.result?.thread?.id || resumeId || null
      if (!threadId) throw new Error("thread id missing")
      return threadId
    },
    startTurn(text) {
      if (turnRunning) throw new Error("turn already running")
      turnRunning = true
      turnId = null
      agentText = ""
      const params = { threadId, input: textInput(text) }
      if (model) params.model = model
      if (effort) params.effort = effort
      // A resumed thread keeps the tier it had, whatever the config says, so it is asked for here.
      if (fast !== undefined) params.serviceTier = fast ? "priority" : "default"
      const promise = new Promise((resolve) => {
        active = resolve
      })
      request("turn/start", params).then((response) => {
        const id = response.result?.turn?.id
        if (id) turnId = id
        if (response.error && turnRunning) finish("error", agentText, response.error.message || "turn/start failed")
      }).catch((error) => {
        if (turnRunning) finish("error", agentText, error.message)
      })
      return promise
    },
    async steer(text) {
      if (!turnRunning) throw noTurn()
      await waitForTurnId()
      if (!turnRunning) throw noTurn()
      if (!turnId) throw new Error("turn id unknown")
      const response = await request("turn/steer", {
        threadId,
        expectedTurnId: turnId,
        input: textInput(text),
      })
      if (response.error) {
        const error = new Error(response.error.message || "turn/steer failed")
        if (/no active turn/i.test(error.message)) error.code = "NO_TURN"
        throw error
      }
    },
    async interrupt() {
      if (!turnRunning) throw noTurn()
      await waitForTurnId()
      if (!turnRunning) throw noTurn()
      if (!turnId) throw new Error("turn id unknown")
      const response = await request("turn/interrupt", { threadId, turnId })
      if (response.error) {
        const error = new Error(response.error.message || "turn/interrupt failed")
        if (/no active turn/i.test(error.message)) error.code = "NO_TURN"
        throw error
      }
    },
  }
}
