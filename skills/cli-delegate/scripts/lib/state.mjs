import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { listNativeSessions } from "./sessions.mjs"

const MAX_JOBS = 300
const LOCK_STALE_MS = 5000
const LOCK_WAIT_MS = 15000

export function homeDir(env = process.env) {
  if (env.CLI_DELEGATE_HOME) return path.resolve(env.CLI_DELEGATE_HOME)
  if (process.platform === "win32") {
    const base = env.LOCALAPPDATA || os.homedir()
    return path.join(base, "cli-delegate")
  }
  return path.join(os.homedir(), ".local", "share", "cli-delegate")
}

export function cwdKey(cwd) {
  const resolved = path.resolve(cwd)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

export function generateJobId() {
  return `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function emptyState() {
  return { workspaces: {}, jobs: [] }
}

export function statePath(env = process.env) {
  return path.join(homeDir(env), "state.json")
}

export function loadState(env = process.env) {
  const file = statePath(env)
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"))
    if (!parsed || typeof parsed !== "object") return emptyState()
    const workspaces = parsed.workspaces && typeof parsed.workspaces === "object" ? parsed.workspaces : {}
    const jobs = Array.isArray(parsed.jobs) ? parsed.jobs : []
    // Older writers keep workspace fields but truncate jobs. A recent record
    // always wins over the copy, including updates from an older runner.
    const seen = new Set(jobs.map((job) => job.id))
    for (const workspace of Object.values(workspaces)) {
      for (const job of workspace.workers || []) {
        if (!seen.has(job.id)) jobs.push(job)
      }
    }
    return { workspaces, jobs }
  } catch {
    return emptyState()
  }
}

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Readers see the old file or the new one, never half of it. */
export function writeFileWhole(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  fs.writeFileSync(tmp, text, "utf8")
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file)
      return
    } catch (error) {
      // Windows refuses the swap for the moment another process has the file open.
      if (attempt >= 50 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) {
        fs.rmSync(tmp, { force: true })
        throw error
      }
      pause(10)
    }
  }
}

export function saveState(state, env = process.env) {
  const next = {
    workspaces: state.workspaces ?? {},
    jobs: (state.jobs ?? []).slice(0, MAX_JOBS),
  }
  // One continuation per name, even after hundreds of unrelated turns.
  const latest = new Map()
  for (const job of state.jobs || []) {
    if (!job.name || !job.cwd) continue
    const key = job.name.toLowerCase()
    const prior = latest.get(key)
    if (!prior || (job.createdAt || "") > (prior.createdAt || "")) latest.set(key, job)
  }
  for (const workspace of Object.values(next.workspaces)) delete workspace.workers
  for (const job of latest.values()) {
    const workspace = next.workspaces[cwdKey(job.sourceCwd || job.cwd)] ||= {}
    workspace.workers ||= []
    workspace.workers.push(job)
  }
  writeFileWhole(statePath(env), `${JSON.stringify(next, null, 2)}\n`)
}

/**
 * Every runner writes the same state.json. Without this, two that finish
 * together each save the list they read, and one job is gone.
 */
export function withState(change, env = process.env) {
  const lock = path.join(homeDir(env), "state.lock")
  fs.mkdirSync(homeDir(env), { recursive: true })
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      fs.mkdirSync(lock)
      break
    } catch (error) {
      if (!["EEXIST", "EPERM", "EACCES"].includes(error.code)) throw error
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${lock}`)
      try {
        // Left behind by a runner killed while holding it. The work inside takes milliseconds.
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmdirSync(lock)
      } catch {
        // someone else just released it
      }
      pause(5 + Math.random() * 15)
    }
  }
  try {
    const state = loadState(env)
    const result = change(state)
    saveState(state, env)
    return result
  } finally {
    try {
      fs.rmdirSync(lock)
    } catch {
      // already taken over as stale
    }
  }
}

function touchWorkspace(state, cwd, cli, patch) {
  if (!cwd || !cli) return
  const key = cwdKey(cwd)
  if (!state.workspaces[key]) state.workspaces[key] = {}
  state.workspaces[key][cli] = { ...state.workspaces[key][cli], ...patch }
}

function putJob(state, job) {
  const stamp = job.updatedAt ?? new Date().toISOString()
  const patch = {
    lastJobId: job.id,
    lastWorktreePath: job.worktreePath || null,
    lastWorktreeName: job.worktreeName || null,
    updatedAt: stamp,
  }
  if (job.sessionId) patch.lastSessionId = job.sessionId
  const sourceCwd = job.sourceCwd || job.cwd
  touchWorkspace(state, sourceCwd, job.cli, patch)
  if (job.cwd && cwdKey(job.cwd) !== cwdKey(sourceCwd)) {
    touchWorkspace(state, job.cwd, job.cli, patch)
  }
  state.jobs = [job, ...state.jobs.filter((item) => item.id !== job.id)]
  return job
}

/** `guard(state)` runs under the same lock and may throw to refuse the write. */
export function recordJob(job, env = process.env, guard) {
  return withState((state) => {
    guard?.(state)
    return putJob(state, job)
  }, env)
}

export function updateJob(id, patch, env = process.env) {
  return withState((state) => {
    const current = state.jobs.find((job) => job.id === id)
    if (!current) return null
    return putJob(state, { ...current, ...patch, updatedAt: new Date().toISOString() })
  }, env)
}

export function lastSession(cli, cwd, env = process.env) {
  const state = loadState(env)
  const entry = state.workspaces[cwdKey(cwd)]?.[cli]
  return entry?.lastSessionId ?? null
}

export function lastWorktreePath(cli, cwd, env = process.env) {
  const state = loadState(env)
  const entry = state.workspaces[cwdKey(cwd)]?.[cli]
  return entry?.lastWorktreePath ?? null
}

export function findJobBySession(cli, sessionId, env = process.env) {
  if (!sessionId) return null
  return (
    loadState(env).jobs.find(
      (job) => job.cli === cli && job.sessionId === sessionId
    ) ?? null
  )
}

export class ResumeAmbiguousError extends Error {
  constructor(candidates) {
    super(
      `Multiple sessions for this cwd+cli. Pass --resume <sessionId> or --resume-last.`
    )
    this.candidates = candidates
  }
}

function candidateFromJob(job) {
  return {
    id: job.sessionId,
    sessionId: job.sessionId,
    cli: job.cli,
    cwd: job.cwd || job.worktreePath || job.sourceCwd || null,
    title: job.promptPreview || null,
    path: null,
    source: "delegate",
    jobId: job.id,
    updatedAt: job.updatedAt || job.createdAt || null,
    promptPreview: job.promptPreview || null,
    worktreePath: job.worktreePath || null,
    worktreeName: job.worktreeName || null,
    status: job.status || null,
  }
}

export function listResumeCandidates(cli, cwd, env = process.env, { limit = Infinity } = {}) {
  const jobs = listJobs({ cli, cwd, limit: Infinity }, env)
  const bySession = new Map()
  for (const job of jobs) {
    if (!job.sessionId) continue
    if (!bySession.has(job.sessionId)) bySession.set(job.sessionId, job)
  }
  const last = lastSession(cli, cwd, env)
  if (last && !bySession.has(last)) {
    const entry = loadState(env).workspaces[cwdKey(cwd)]?.[cli]
    bySession.set(last, {
      id: entry?.lastJobId || null,
      cli,
      cwd: entry?.lastWorktreePath || cwd,
      sessionId: last,
      updatedAt: entry?.updatedAt || null,
      worktreePath: entry?.lastWorktreePath || null,
      worktreeName: entry?.lastWorktreeName || null,
    })
  }
  const candidates = new Map([...bySession.values()].map((job) => [job.sessionId, candidateFromJob(job)]))
  const scopes = new Map([[cwdKey(cwd), cwd]])
  for (const job of bySession.values()) {
    if (job.worktreePath) scopes.set(cwdKey(job.worktreePath), job.worktreePath)
  }
  for (const scope of scopes.values()) {
    for (const row of listNativeSessions(cli, scope, { limit }, env)) {
      const recorded = candidates.get(row.id)
      const updatedAt = [recorded?.updatedAt, row.updatedAt].filter(Boolean).sort().at(-1) || null
      candidates.set(row.id, {
        ...recorded,
        ...row,
        sessionId: row.id,
        cli,
        cwd: scope,
        title: row.title || recorded?.title || null,
        updatedAt,
        source: recorded ? "delegate+native" : "native",
        worktreePath: recorded?.worktreePath || (cwdKey(scope) !== cwdKey(cwd) ? scope : null),
      })
    }
  }
  return [...candidates.values()]
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
    .slice(0, limit)
}

/**
 * Pick which child session to continue.
 * `resume` with no id: 0 discovered → error; 1 → that id; 2+ → throw.
 * `--resume-last` is the explicit "use newest" override.
 */
export function resolveResumeTarget(options, env = process.env) {
  const cli = options.cli
  const cwd = options.cwd
  // A new run needs no transcript scan.
  const wantsResume = !options.fresh && (options.resumeId || options.continueLast || options.command === "resume")
  const candidates = wantsResume ? listResumeCandidates(cli, cwd, env) : []
  const targetJob = (id) => findJobBySession(cli, id, env) || candidates.find((item) => item.sessionId === id) || null
  if (options.fresh) {
    return { resumeId: null, continueLast: false, job: null, candidates }
  }
  if (options.resumeId) {
    return {
      resumeId: options.resumeId,
      continueLast: false,
      job: targetJob(options.resumeId),
      candidates,
    }
  }
  if (options.continueLast) {
    const last = candidates[0]?.sessionId || null
    if (!last) throw new Error("No sessions found for this cwd+cli. Use list to inspect another workspace, or run to start a new session.")
    return {
      resumeId: last,
      continueLast: !last,
      job: targetJob(last),
      candidates,
    }
  }
  if (options.command !== "resume") {
    return { resumeId: null, continueLast: false, job: null, candidates }
  }
  if (candidates.length === 0) {
    throw new Error("No sessions found for this cwd+cli. Use list to inspect another workspace, or run to start a new session.")
  }
  if (candidates.length === 1) {
    const sessionId = candidates[0].sessionId
    return {
      resumeId: sessionId,
      continueLast: false,
      job: targetJob(sessionId),
      candidates,
    }
  }
  throw new ResumeAmbiguousError(candidates)
}

export function listJobs({ cli, cwd, limit = 10 } = {}, env = process.env) {
  const state = loadState(env)
  const key = cwd ? cwdKey(cwd) : null
  return state.jobs
    .filter((job) => (cli ? job.cli === cli : true))
    .filter((job) => {
      if (!key) return true
      return cwdKey(job.cwd) === key || cwdKey(job.sourceCwd || "") === key
    })
    .slice(0, limit)
}

export function getJob(id, env = process.env) {
  return loadState(env).jobs.find((job) => job.id === id) ?? null
}

export function jobsDir(env = process.env) {
  return path.join(homeDir(env), "jobs")
}

export function jobResultPath(id, env = process.env) {
  return path.join(jobsDir(env), `${id}.result.txt`)
}

export function jobExtendPath(id, env = process.env) {
  return path.join(jobsDir(env), `${id}.extend.json`)
}

export function readJobResult(id, env = process.env) {
  try {
    return fs.readFileSync(jobResultPath(id, env), "utf8")
  } catch {
    return null
  }
}

export function writeJobResult(id, text, env = process.env) {
  const dir = jobsDir(env)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(jobResultPath(id, env), String(text ?? ""), "utf8")
}

export function writeJobExtend(id, until, env = process.env) {
  writeFileWhole(jobExtendPath(id, env), `${JSON.stringify({ until: Number(until) })}\n`)
}

export function readJobExtend(id, env = process.env) {
  try {
    const until = Number(JSON.parse(fs.readFileSync(jobExtendPath(id, env), "utf8")).until)
    return Number.isFinite(until) && until > 0 ? until : null
  } catch {
    return null
  }
}
