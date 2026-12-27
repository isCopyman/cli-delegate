import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import process from "node:process"

import { getJob, homeDir, writeFileWhole } from "./state.mjs"
import { head } from "./text.mjs"
import { eventsEnd, jobAlive, jobStatusNow, matchJobs, readEvents } from "./workers.mjs"

const POLL_MS = 1000
const TEXT_MAX = 3000

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Until every one of them has ended. False when the time ran out first. */
export async function waitFor(jobs, { timeoutMs = Infinity, env = process.env } = {}) {
  const deadline = Date.now() + timeoutMs
  while (jobs.some((job) => jobAlive(getJob(job.id, env) || job, env))) {
    if (Date.now() >= deadline) return false
    await sleep(200)
  }
  return true
}

/** Read across all runs of each name. This cursor is private to the query. */
export function reportsSince(patterns, since = 0, places = new Map(), env = process.env) {
  const reports = []
  for (const job of matchJobs(patterns, env, { all: true }).reverse()) {
    const { events, next } = readEvents(job.id, places.get(job.id) || 0, env)
    places.set(job.id, next)
    for (const event of events) {
      if (event.type !== "report" || !(Date.parse(event.at) >= since)) continue
      reports.push({ name: job.name || null, jobId: job.id, at: event.at, text: event.text,
        ...(event.question && { question: true }) })
    }
  }
  return reports.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
}

export async function waitForReport(patterns, { until, since = Date.now(), maxChars = Infinity, timeoutMs = Infinity }) {
  const deadline = Date.now() + timeoutMs
  const places = new Map()
  for (;;) {
    const match = reportsSince(patterns, since, places).find((row) => until.test(row.text))
    if (match) {
      const job = { name: match.name, id: match.jobId }
      process.stdout.write(eventLine(job, { ...match, type: "report" }, maxChars) + "\n")
      return
    }
    const left = deadline - Date.now()
    if (left <= 0) {
      process.exitCode = 124
      return
    }
    await sleep(Math.min(POLL_MS, left))
  }
}

function minutes(job) {
  const ms = Date.now() - Date.parse(job.createdAt || "")
  return Number.isFinite(ms) ? `, ${Math.round(ms / 60000)} min` : ""
}

function eventKind(event) {
  if (event.type === "report" && event.question) return "question"
  if (event.status === "error" || event.status === "failed") return "error"
  return event.type
}

export function eventLine(job, event, max = TEXT_MAX) {
  const who = `[${job.name || job.id}]`
  let label
  let text = String(event.text ?? "").trim()
  if (event.type === "started") {
    label = "started"
    text = [event.cli, event.model, event.effort, event.account && `account ${event.account}`].filter(Boolean).join(" ")
  } else if (event.type === "report") {
    label = eventKind(event)
  } else if (event.type === "turn") {
    label = `answered, goes on (${event.status})`
  } else if (event.type === "finished") {
    label = `finished (${event.status}${minutes(job)})`
    if (event.error && event.error !== event.status) text = `${event.error} ${text}`.trim()
  } else if (event.type === "lost") {
    label = "lost"
    text = "its runner is gone without a result. send continues it."
  } else {
    return null
  }
  const prefix = head(text, max)
  let more = ""
  if (prefix !== text) {
    let count = 0
    for (const point of text.slice(prefix.length)) count++
    more = `… (${count} more characters, show ${job.id})`
  }
  return `${who} ${label}: ${prefix}${more}`
}

/** A filtered watch keeps a separate cursor. Preserve the original key for unfiltered watches. */
export async function watch(patterns, { env = process.env, once = false, events: filter, minMs, maxChars } = {}) {
  const start = Date.now()
  const scope = [...patterns].sort().join("\n").toLowerCase()
  const key = crypto.createHash("sha256").update(scope + (filter ? "\0" + [...filter].sort().join(",") : ""))
    .digest("hex").slice(0, 16)
  const file = path.join(homeDir(env), "watch", `${key}.json`)
  let places
  const save = () => {
    try {
      writeFileWhole(file, `${JSON.stringify(places)}\n`)
    } catch {
      // Only matters to the next watch.
    }
  }
  try {
    places = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    // First watch leaves out workers that already ended.
  }
  if (!places) {
    places = {}
    for (const job of matchJobs(patterns, env, { all: true })) {
      if (!jobAlive(job, env)) places[job.id] = eventsEnd(job.id, env)
    }
    save()
  }

  const batch = []
  let urgent = false
  let firstNews = null
  const collect = (job, event) => {
    const kind = eventKind(event)
    if (filter && !filter.has(kind) && !(kind === "error" && filter.has(event.type))) return
    const line = eventLine(job, event, maxChars)
    if (!line) return
    batch.push(line)
    firstNews ??= Date.now()
    if (["error", "lost", "question"].includes(kind)) urgent = true
  }

  for (;;) {
    let changed = false
    const newest = new Set(matchJobs(patterns, env).map((job) => job.id))
    // Oldest first, including a final answer from a previous job of the same name.
    for (const job of matchJobs(patterns, env, { all: true }).reverse()) {
      const { events, next } = readEvents(job.id, places[job.id] ?? 0, env)
      for (const event of events) collect(job, event)
      if (next !== (places[job.id] ?? 0)) {
        places[job.id] = next
        changed = true
      }
      const seen = `lost:${job.id}`
      if (newest.has(job.id) && !places[seen] && jobStatusNow(job, env) === "lost") {
        if (jobStatusNow(getJob(job.id, env) || job, env) !== "lost") continue
        places[seen] = 1
        changed = true
        collect(job, { type: "lost" })
      }
    }
    // Keep the cursor on disk behind any buffered output, even if killed mid-batch.
    const due = minMs === undefined ? firstNews + 1500 : start + minMs
    const done = once && firstNews !== null && (urgent || Date.now() >= due)
    if (batch.length && (minMs === undefined || done)) {
      await new Promise((resolve) => process.stdout.write(batch.join("\n") + "\n", resolve))
      batch.length = 0
      save()
    } else if (changed && !batch.length) save()
    if (done) return
    await sleep(once && firstNews !== null ? Math.max(0, Math.min(due - Date.now(), POLL_MS)) : POLL_MS)
  }
}
