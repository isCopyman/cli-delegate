import fs from "node:fs"
import path from "node:path"

import { head } from "./text.mjs"
import { jobDir, listPending } from "./inbox.mjs"
import { pidRunning } from "./spawn.mjs"
import { jobsDir, listJobs, writeFileWhole } from "./state.mjs"

/**
 * Named jobs: a host starts several, talks to them by name, and hears from
 * them while they work. Everything is a file under the job's own folder, so a
 * worker, its host, and a host that was restarted all see the same thing.
 */

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const PULSE_FRESH_MS = 60000

export function isWorkerName(value) {
  return NAME_RE.test(String(value ?? "")) && !/^run-/i.test(value)
}

export function clip(text, max) {
  const value = String(text ?? "").trim()
  const prefix = head(value, max)
  return prefix === value ? value : `${prefix}…`
}

function pulsePath(id, env) {
  return path.join(jobDir(id, env), "pulse.json")
}

/** The runner's sign of life, and when its child last did something. */
export function writePulse(id, pulse, env = process.env) {
  writeFileWhole(pulsePath(id, env), `${JSON.stringify({ ...pulse, at: Date.now() })}\n`)
}

export function readPulse(id, env = process.env) {
  try {
    return JSON.parse(fs.readFileSync(pulsePath(id, env), "utf8"))
  } catch {
    return null
  }
}

/**
 * Whether the runner behind a job still works. A pid alone is not enough:
 * Windows hands a dead runner's number to the next process.
 */
export function jobAlive(job, env = process.env) {
  if (job.status !== "running") return false
  const pulse = readPulse(job.id, env)
  if (!pulse) return pidRunning(job.pid)
  return pidRunning(pulse.pid) && Date.now() - pulse.at < PULSE_FRESH_MS
}

/** `running` whose runner is gone (killed, or the computer restarted) is `lost`. */
export function jobStatusNow(job, env = process.env) {
  return job.status === "running" && !jobAlive(job, env) ? "lost" : job.status
}

function eventsPath(id, env) {
  return path.join(jobDir(id, env), "events.jsonl")
}

export function appendEvent(id, event, env = process.env) {
  fs.mkdirSync(jobDir(id, env), { recursive: true })
  const record = { at: new Date().toISOString(), ...event }
  if (record.text) record.text = String(record.text).trim()
  fs.appendFileSync(eventsPath(id, env), `${JSON.stringify(record)}\n`, "utf8")
  return record
}

/** Whole lines after byte `from`, and where the next read starts. */
export function readEvents(id, from = 0, env = process.env) {
  let fd
  try {
    fd = fs.openSync(eventsPath(id, env), "r")
  } catch {
    return { events: [], next: from }
  }
  try {
    const size = fs.fstatSync(fd).size
    if (size <= from) return { events: [], next: from }
    const buffer = Buffer.alloc(size - from)
    const count = fs.readSync(fd, buffer, 0, buffer.length, from)
    const end = buffer.lastIndexOf(10, count - 1) + 1
    const events = []
    for (const line of buffer.toString("utf8", 0, end).split("\n")) {
      if (!line.trim()) continue
      try {
        events.push(JSON.parse(line))
      } catch {
        // one damaged line does not hide the rest
      }
    }
    return { events, next: from + end }
  } finally {
    fs.closeSync(fd)
  }
}

export function eventsEnd(id, env = process.env) {
  try {
    return fs.statSync(eventsPath(id, env)).size
  } catch {
    return 0
  }
}

/** `app-*` or an exact name or job id. */
export function matcher(pattern) {
  const source = String(pattern)
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*")
  const re = new RegExp(`^${source}$`, "i")
  return (job) => re.test(job.id) || Boolean(job.name && re.test(job.name))
}

/** The newest job behind each name, plus older ones asked for by id. */
export function matchJobs(patterns, env = process.env, { all = false } = {}) {
  const tests = patterns.map(matcher)
  const seen = new Set()
  const rows = []
  for (const job of listJobs({ limit: Infinity }, env).sort(newestFirst)) {
    if (!tests.some((test) => test(job))) continue
    const key = (job.name || job.id).toLowerCase()
    // An exact id reaches an older job behind a name that moved on.
    if (seen.has(key) && !all && !patterns.includes(job.id)) continue
    seen.add(key)
    rows.push(job)
  }
  return rows
}

function newestFirst(a, b) {
  return String(b.createdAt || "").localeCompare(String(a.createdAt || ""))
}

/** Resolve the whole recipient list before any send can change a name's owner. */
export function findJobs(refs, env = process.env) {
  const jobs = listJobs({ limit: Infinity }, env).sort(newestFirst)
  return refs.map((ref) => {
    const name = String(ref).toLowerCase()
    return jobs.find((job) => job.id === ref) || jobs.find((job) => job.name?.toLowerCase() === name) || null
  })
}

export function findJob(ref, env = process.env) {
  return ref ? findJobs([ref], env)[0] : null
}

export class NameTakenError extends Error {
  constructor(job) {
    super(`'${job.name}' is still running (${job.id}). Use send to talk to it, or stop it first.`)
    this.job = job
  }
}

/** Runs under the state lock, so two starts cannot both get the name. */
export function claimName(name, id, env = process.env) {
  return (state) => {
    const holder = state.jobs.find(
      (job) => job.id !== id && job.name?.toLowerCase() === name.toLowerCase() && jobAlive(job, env)
    )
    if (holder) throw new NameTakenError(holder)
  }
}

function stopPath(id, env) {
  return path.join(jobDir(id, env), "stop")
}

export function requestStop(id, env = process.env) {
  writeFileWhole(stopPath(id, env), `${new Date().toISOString()}\n`)
}

export function stopRequested(id, env = process.env) {
  return fs.existsSync(stopPath(id, env))
}

export function finalPath(id, env = process.env) {
  return path.join(jobsDir(env), `${id}.final.json`)
}

export function writeFinal(id, payload, env = process.env) {
  writeFileWhole(finalPath(id, env), `${JSON.stringify(payload, null, 2)}\n`)
}

export function readFinal(id, env = process.env) {
  try {
    return JSON.parse(fs.readFileSync(finalPath(id, env), "utf8"))
  } catch {
    return null
  }
}

/** What a named worker is told besides its brief. */
export function workerNote(name, script) {
  const call = `node "${script.replaceAll("\\", "/")}" report --id ${name}`
  return [
    "",
    "---",
    `You are the worker "${name}". Another agent, your lead, started you and is not watching your output. It gets your final answer when you stop, and nothing before that unless you send it:`,
    "",
    `  ${call} --prompt "<text>"`,
    `  ${call} --prompt-file "<absolute path>"    (long text, or text with quotes)`,
    "",
    "Add --question to report when you need a decision or are blocked. It wakes the lead early.",
    "Report when something needs the lead's decision, when you are blocked, and when a milestone is done. Do not report every step. Say what you checked and what you did not.",
    "The lead's messages arrive in this conversation, also in the middle of your work. If you cannot go on without an answer, use report --question and end your turn; the answer continues this conversation with everything you know now.",
  ].join("\n")
}

/** One row per worker, short enough to read twenty of them. */
export function workerRow(job, env = process.env) {
  const status = jobStatusNow(job, env)
  const pulse = readPulse(job.id, env)
  const since = Date.parse(job.createdAt || "")
  const until = status === "running" ? Date.now() : Date.parse(job.updatedAt || "")
  const row = {
    name: job.name || null,
    jobId: job.id,
    cli: job.cli,
    model: job.model || null,
    effort: job.effort || null,
    account: job.account || null,
    status,
    minutes: Number.isFinite(since) && Number.isFinite(until) ? Math.round((until - since) / 60000) : null,
    cwd: job.cwd,
    sessionId: job.sessionId || null,
    waiting: listPending(job.id, env).length,
  }
  if (pulse?.activityAt) row.quietSeconds = Math.round((Date.now() - pulse.activityAt) / 1000)
  if (pulse?.said) row.said = pulse.said
  if (status !== "running") delete row.quietSeconds
  if (job.error) row.error = clip(job.error, 300)
  return row
}
