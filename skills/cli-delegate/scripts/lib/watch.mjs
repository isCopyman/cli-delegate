import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import process from "node:process"

import { getJob, homeDir, writeFileWhole } from "./state.mjs"
import { clip, eventsEnd, jobAlive, jobStatusNow, matchJobs, readEvents } from "./workers.mjs"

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

export async function waitForReport(patterns, { until, since = Date.now(), timeoutMs = Infinity }) {
  const deadline = Date.now() + timeoutMs
  const places = new Map()
  for (;;) {
    const match = reportsSince(patterns, since, places).find((row) => until.test(row.text))
    if (match) {
      process.stdout.write(`[${match.name || match.jobId}] ${match.question ? "question" : "report"}: ${match.text}\n`)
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

export function eventLine(job, event) {
  const who = `[${job.name || job.id}]`
  const text = clip(event.text, TEXT_MAX)
  const more = String(event.text ?? "").trim().length > TEXT_MAX ? `\n(cut; whole text: show ${job.name || job.id})` : ""
  if (event.type === "started") {
    const how = [event.cli, event.model, event.effort, event.account && `account ${event.account}`]
    return `${who} started: ${how.filter(Boolean).join(" ")}`
  }
  if (event.type === "report") return `${who} report: ${text}${more}`
  if (event.type === "turn") return `${who} answered, goes on (${event.status}): ${text}${more}`
  if (event.type === "finished") {
    const reason = event.error && event.error !== event.status ? ` ${clip(event.error, 500)}` : ""
    return `${who} finished (${event.status}${minutes(job)}):${reason} ${text}${more}`
  }
  return null
}

/**
 * Print what the named workers say, one block per event, until killed. Where
 * the last watch of the same names stopped is kept, so a host that was
 * restarted hears what it missed. `once` ends after the first news, for a
 * host that is woken by a background command ending and starts the next one.
 */
export async function watch(patterns, { env = process.env, once = false } = {}) {
  const key = crypto.createHash("sha256").update([...patterns].sort().join("\n").toLowerCase()).digest("hex").slice(0, 16)
  const file = path.join(homeDir(env), "watch", `${key}.json`)
  let places = null
  try {
    places = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    // first watch of these names
  }
  const firstTime = !places
  places ||= {}
  const lost = new Set()
  let told = 0
  const write = (text) => {
    told ||= Date.now()
    process.stdout.write(text)
  }
  if (firstTime) {
    for (const job of matchJobs(patterns, env, { all: true })) if (!jobAlive(job, env)) places[job.id] = eventsEnd(job.id, env)
  }
  // Two that finish together come in one go.
  while (!(once && told && Date.now() - told > 1500)) {
    let changed = false
    const newest = new Set(matchJobs(patterns, env).map((job) => job.id))
    // Oldest first, and also the job a name had before: its last answer may still be untold.
    for (const job of matchJobs(patterns, env, { all: true }).reverse()) {
      const { events, next } = readEvents(job.id, places[job.id] ?? 0, env)
      for (const event of events) {
        const line = eventLine(job, event)
        if (line) write(`${line}\n`)
      }
      if (next !== (places[job.id] ?? 0)) {
        places[job.id] = next
        changed = true
      }
      const seen = `lost:${job.id}`
      if (newest.has(job.id) && jobStatusNow(job, env) === "lost" && !places[seen] && !lost.has(job.id)) {
        // Its record is read before its events are, so look once more before saying so.
        if (jobStatusNow(getJob(job.id, env) || job, env) !== "lost") continue
        lost.add(job.id)
        places[seen] = 1
        changed = true
        write(`[${job.name || job.id}] lost: its runner is gone without a result. send continues it.\n`)
      }
    }
    if (changed || firstTime) {
      try {
        writeFileWhole(file, `${JSON.stringify(places)}\n`)
      } catch {
        // only matters to the next watch
      }
    }
    await sleep(POLL_MS)
  }
}
