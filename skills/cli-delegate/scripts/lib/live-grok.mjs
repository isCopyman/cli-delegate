import crypto from "node:crypto"

import { readJsonLines, writeJsonLine } from "./lines.mjs"

/**
 * Grok ACP stdio. Shapes measured 2026-11-15 (Grok 1.0.77):
 * initialize, session/new|session/load, session/prompt,
 * _x.ai/interject, session/cancel.
 */
export function grokLiveArgs(options) {
  const args = ["agent"]
  if (options.write) args.push("--always-approve")
  if (options.model) args.push("-m", options.model)
  if (options.effort) args.push("--effort", options.effort)
  if (Array.isArray(options.extraArgs)) args.push(...options.extraArgs)
  args.push("stdio")
  return args
}

function textBlocks(text) {
  return [{ type: "text", text: String(text ?? "") }]
}

function permissionResult(params, write) {
  const options = Array.isArray(params?.options) ? params.options : []
  const kind = String(params?.toolCall?.kind || params?.kind || "")
  const writeClass = /edit|delete|move|execute|write|fetch/i.test(kind)
  const allow = write || !writeClass
  const chosen = options.find((option) => {
    const optionKind = String(option?.kind || "")
    return allow ? optionKind.startsWith("allow") : optionKind.startsWith("reject")
  })
  if (!chosen) {
    if (!allow) return { outcome: { outcome: "cancelled" } }
    const fallback = options[0]
    if (!fallback) return { outcome: { outcome: "cancelled" } }
    return { outcome: { outcome: "selected", optionId: fallback.optionId } }
  }
  return { outcome: { outcome: "selected", optionId: chosen.optionId } }
}

function turnStatus(response, text) {
  if (response.error) return { status: "error", result: response.error.message || text || "" }
  const stop = String(response.result?.stopReason || "")
  if (stop === "cancelled" || stop === "canceled") return { status: "interrupted", result: text || "" }
  if (stop === "refusal") return { status: "error", result: text || "" }
  return { status: "completed", result: text || "" }
}

export function attachGrok(child, { write, cwd, resumeId } = {}) {
  let nextId = 1
  const pending = new Map()
  let sessionId = resumeId || null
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

  function finish(status, result) {
    const done = active
    active = null
    turnRunning = false
    if (done) done({ status, result: result || "" })
  }

  function failAll(message) {
    for (const resolve of pending.values()) resolve({ error: { message } })
    pending.clear()
    if (turnRunning) finish("error", message)
  }
  child.on("error", () => failAll("spawn failed"))
  child.on("close", () => failAll("child exited"))

  readJsonLines(child.stdout, (message) => {
    if (message.id != null && message.method) {
      let result = {}
      if (message.method === "session/request_permission") {
        result = permissionResult(message.params, write === true)
      }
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
    if (message.method !== "session/update") return
    const update = message.params?.update || {}
    if (update.sessionUpdate === "agent_message_chunk") {
      agentText += update.content?.text || ""
    } else if (update.sessionUpdate === "agent_message" && typeof update.content?.text === "string") {
      agentText += update.content.text
    }
  })

  function noTurn() {
    const error = new Error("no active turn")
    error.code = "NO_TURN"
    return error
  }

  return {
    get sessionId() {
      return sessionId
    },
    async open() {
      const init = await request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      })
      if (init.error) throw new Error(init.error.message || "initialize failed")
      if (resumeId) {
        const loaded = await request("session/load", {
          sessionId: resumeId,
          cwd,
          mcpServers: [],
        })
        if (loaded.error) throw new Error(loaded.error.message || "session/load failed")
        sessionId = loaded.result?.sessionId || resumeId
      } else {
        const created = await request("session/new", { cwd, mcpServers: [] })
        if (created.error) throw new Error(created.error.message || "session/new failed")
        sessionId = created.result?.sessionId || null
      }
      if (!sessionId) throw new Error("session id missing")
      return sessionId
    },
    startTurn(text) {
      if (turnRunning) throw new Error("turn already running")
      turnRunning = true
      agentText = ""
      const promise = new Promise((resolve) => {
        active = resolve
      })
      request("session/prompt", {
        sessionId,
        prompt: textBlocks(text),
      }).then((response) => {
        const outcome = turnStatus(response, agentText)
        finish(outcome.status, outcome.result)
      }).catch((error) => {
        finish("error", error.message)
      })
      return promise
    },
    async steer(text) {
      if (!turnRunning) throw noTurn()
      const body = String(text ?? "")
      const response = await request("_x.ai/interject", {
        sessionId,
        text: body,
        content: textBlocks(body),
        interjectionId: crypto.randomUUID(),
      })
      if (response.error) {
        const error = new Error(response.error.message || "interject failed")
        if (/no active|not running|cancelled/i.test(error.message)) error.code = "NO_TURN"
        throw error
      }
    },
    async interrupt() {
      if (!turnRunning) throw noTurn()
      notify("session/cancel", { sessionId })
    },
  }
}
