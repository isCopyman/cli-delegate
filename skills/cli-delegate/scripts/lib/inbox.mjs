import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { jobsDir } from "./state.mjs"

const MODES = new Set(["now", "next", "interrupt"])

export function jobDir(id, env = process.env) {
  return path.join(jobsDir(env), id)
}

export function inboxDir(id, env = process.env) {
  return path.join(jobDir(id, env), "inbox")
}

export function inboxDoneDir(id, env = process.env) {
  return path.join(inboxDir(id, env), "done")
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"))
}

function messageNames(dir) {
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json") && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort()
}

function nextSeq(id, env) {
  const nums = []
  for (const dir of [inboxDir(id, env), inboxDoneDir(id, env)]) {
    for (const name of messageNames(dir)) {
      const match = /^(\d+)-/.exec(name)
      if (match) nums.push(Number(match[1]))
    }
  }
  const next = (nums.length ? Math.max(...nums) : 0) + 1
  return String(next).padStart(6, "0")
}

export function isSendMode(mode) {
  return MODES.has(mode)
}

/**
 * Atomically drop a message in the job inbox. The runner delivers it.
 * Returns immediately; this does not wait for the child.
 */
export function enqueueInbox(id, { mode, prompt }, env = process.env) {
  if (!isSendMode(mode)) throw new Error(`Unknown send mode '${mode}'. Use now, next, or interrupt.`)
  const text = String(prompt ?? "")
  if (!text.trim()) throw new Error("A prompt is required. Pass --prompt or --prompt-file.")
  const dir = inboxDir(id, env)
  fs.mkdirSync(dir, { recursive: true })
  const messageId = crypto.randomUUID()
  const name = `${nextSeq(id, env)}-${messageId}.json`
  const payload = {
    messageId,
    mode,
    prompt: text,
    createdAt: new Date().toISOString(),
  }
  const finalPath = path.join(dir, name)
  const tmp = path.join(dir, `.${messageId}.tmp`)
  fs.writeFileSync(tmp, `${JSON.stringify(payload)}\n`, "utf8")
  fs.renameSync(tmp, finalPath)
  return payload
}

export function listPending(id, env = process.env) {
  const dir = inboxDir(id, env)
  const rows = []
  for (const name of messageNames(dir)) {
    try {
      rows.push({ name, ...readJson(path.join(dir, name)) })
    } catch {
      // a half-written temp is not a message; skip unreadable files
    }
  }
  return rows
}

export function listDeliveries(id, env = process.env, limit = 10) {
  const dir = inboxDoneDir(id, env)
  const rows = []
  for (const name of messageNames(dir)) {
    try {
      rows.push(readJson(path.join(dir, name)))
    } catch {
      // ignore
    }
  }
  const recent = limit > 0 ? rows.slice(-limit) : rows
  return recent.map(publicDelivery)
}

export function publicDelivery(record) {
  const delivery = {
    messageId: record.messageId,
    mode: record.mode,
    delivery: record.delivery,
    at: record.at,
  }
  if (record.reason) delivery.reason = record.reason
  return delivery
}

/** Move an inbox file to inbox/done and record how it was delivered. */
export function commitDelivery(id, name, delivery, reason, env = process.env) {
  const src = path.join(inboxDir(id, env), name)
  const record = readJson(src)
  const next = {
    ...record,
    delivery,
    reason: reason || null,
    at: new Date().toISOString(),
  }
  const destDir = inboxDoneDir(id, env)
  fs.mkdirSync(destDir, { recursive: true })
  fs.writeFileSync(path.join(destDir, name), `${JSON.stringify(next)}\n`, "utf8")
  fs.rmSync(src, { force: true })
  return next
}

/** Take a message back. False when the runner already has it. */
export function withdraw(id, messageId, env = process.env) {
  const row = listPending(id, env).find((item) => item.messageId === messageId)
  if (!row) return false
  try {
    fs.rmSync(path.join(inboxDir(id, env), row.name))
    return true
  } catch {
    return false
  }
}

export function inboxSummary(id, env = process.env) {
  const pending = listPending(id, env)
  return {
    pending: pending.length,
    ids: pending.map((item) => item.messageId),
    deliveries: listDeliveries(id, env, 10),
  }
}
