import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { grokSessionGroupNames } from "../skills/cli-delegate/scripts/lib/sessions.mjs"
import { buildInvocation } from "../skills/cli-delegate/scripts/lib/backends.mjs"

import {
  ResumeAmbiguousError,
  listResumeCandidates,
  recordJob,
  resolveResumeTarget,
} from "../skills/cli-delegate/scripts/lib/state.mjs"

function isolatedEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-delegate-resume-"))
  return { dir, env: { ...process.env, CLI_DELEGATE_HOME: dir } }
}

function job(overrides) {
  return {
    id: overrides.id,
    cli: "grok",
    cwd: overrides.cwd,
    sourceCwd: overrides.sourceCwd || overrides.cwd,
    sessionId: overrides.sessionId,
    status: "success",
    promptPreview: overrides.promptPreview || "task",
    worktreePath: overrides.worktreePath || null,
    updatedAt: overrides.updatedAt || new Date().toISOString(),
  }
}

function nativeSession(root, cwd, id, stamp) {
  const folder = path.join(root, "sessions", grokSessionGroupNames(cwd)[0], id)
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, "summary.json"), JSON.stringify({
    info: { id }, generated_title: `Native ${id}`, updated_at: stamp,
  }))
  fs.writeFileSync(path.join(folder, "updates.jsonl"), "")
}

test("list and resume latest merge native sessions, deduplicate and isolate workspaces", () => {
  const { dir, env } = isolatedEnv()
  env.GROK_HOME = path.join(dir, "grok")
  try {
    recordJob(job({ id: "run-1", cwd: dir, sessionId: "recorded", updatedAt: "2026-01-01T00:00:00.000Z" }), env)
    nativeSession(env.GROK_HOME, dir, "recorded", "2026-01-02T00:00:00.000Z")
    nativeSession(env.GROK_HOME, dir, "native-new", "2026-01-03T00:00:00.000Z")
    nativeSession(env.GROK_HOME, path.join(dir, "other"), "wrong-project", "2026-01-04T00:00:00.000Z")
    const rows = listResumeCandidates("grok", dir, env)
    assert.deepEqual(rows.map((row) => row.sessionId), ["native-new", "recorded"])
    assert.equal(rows[1].source, "delegate+native")
    assert.equal(rows[1].jobId, "run-1")
    assert.equal(rows[1].title, "Native recorded")
    const target = resolveResumeTarget({ cli: "grok", cwd: dir, command: "resume", continueLast: true }, env)
    assert.equal(target.resumeId, rows[0].sessionId)
    const invocation = buildInvocation("grok", { prompt: "Continue", cwd: dir, resumeId: target.resumeId })
    assert.equal(invocation.args[invocation.args.indexOf("-r") + 1], "native-new")
    assert.throws(() => resolveResumeTarget({ cli: "grok", cwd: dir, command: "resume" }, env), ResumeAmbiguousError)
    const runner = fileURLToPath(new URL("../skills/cli-delegate/scripts/cli-delegate.mjs", import.meta.url))
    for (const command of ["list", "sessions"]) {
      const proc = spawnSync(process.execPath, [runner, command, "--cli", "grok", "--cwd", dir, "--limit", "1"], { env, encoding: "utf8", windowsHide: true })
      assert.equal(proc.status, 0, proc.stderr || proc.stdout)
      const result = JSON.parse(proc.stdout)
      assert.equal(result.sessions.length, 1)
      assert.equal(result.sessions[0].sessionId, target.resumeId)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a single native session can be resumed without delegate history", () => {
  const { dir, env } = isolatedEnv()
  env.GROK_HOME = path.join(dir, "grok")
  try {
    nativeSession(env.GROK_HOME, dir, "native-only", "2026-01-03T00:00:00.000Z")
    const target = resolveResumeTarget({ cli: "grok", cwd: dir, command: "resume" }, env)
    assert.equal(target.resumeId, "native-only")
    assert.equal(target.continueLast, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("recent native activity in a recorded worktree preserves its checkout", () => {
  const { dir, env } = isolatedEnv()
  env.GROK_HOME = path.join(dir, "grok")
  try {
    const tree = path.join(dir, "lane")
    recordJob(job({ id: "run-tree", cwd: tree, sourceCwd: dir, worktreePath: tree, sessionId: "tree-session", updatedAt: "2026-01-01T00:00:00.000Z" }), env)
    nativeSession(env.GROK_HOME, tree, "tree-session", "2026-01-03T00:00:00.000Z")
    recordJob(job({ id: "run-main", cwd: dir, sessionId: "main-session", updatedAt: "2026-01-02T00:00:00.000Z" }), env)
    const target = resolveResumeTarget({ cli: "grok", cwd: dir, command: "resume", continueLast: true }, env)
    assert.equal(target.resumeId, "tree-session")
    assert.equal(target.job.worktreePath, tree)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("resume with no session fails instead of continuing an unrelated vendor session", () => {
  const { dir, env } = isolatedEnv()
  try {
    for (const continueLast of [false, true]) {
      assert.throws(() => resolveResumeTarget(
        { cli: "grok", cwd: dir, command: "resume", continueLast }, env
      ), /No sessions found/)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("resume with one session auto-picks it", () => {
  const { dir, env } = isolatedEnv()
  try {
    recordJob(job({ id: "run-1", cwd: dir, sessionId: "sess-a" }), env)
    const target = resolveResumeTarget(
      { cli: "grok", cwd: dir, command: "resume" },
      env
    )
    assert.equal(target.resumeId, "sess-a")
    assert.equal(target.continueLast, false)
    assert.equal(target.candidates.length, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("resume with two sessions refuses to guess", () => {
  const { dir, env } = isolatedEnv()
  try {
    recordJob(
      job({
        id: "run-1",
        cwd: dir,
        sessionId: "sess-a",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
      env
    )
    recordJob(
      job({
        id: "run-2",
        cwd: dir,
        sessionId: "sess-b",
        updatedAt: "2026-01-02T00:00:00.000Z",
      }),
      env
    )
    assert.equal(listResumeCandidates("grok", dir, env).length, 2)
    assert.throws(
      () => resolveResumeTarget({ cli: "grok", cwd: dir, command: "resume" }, env),
      (err) =>
        err instanceof ResumeAmbiguousError &&
        err.candidates.length === 2 &&
        /--resume/.test(err.message)
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("explicit --resume and --resume-last still work with several sessions", () => {
  const { dir, env } = isolatedEnv()
  try {
    recordJob(job({ id: "run-1", cwd: dir, sessionId: "sess-a" }), env)
    recordJob(job({ id: "run-2", cwd: dir, sessionId: "sess-b" }), env)
    const named = resolveResumeTarget(
      { cli: "grok", cwd: dir, command: "resume", resumeId: "sess-a" },
      env
    )
    assert.equal(named.resumeId, "sess-a")
    const newest = resolveResumeTarget(
      { cli: "grok", cwd: dir, command: "resume", continueLast: true },
      env
    )
    assert.equal(newest.resumeId, "sess-b")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("new run does not resume just because jobs exist", () => {
  const { dir, env } = isolatedEnv()
  try {
    recordJob(job({ id: "run-1", cwd: dir, sessionId: "sess-a" }), env)
    const target = resolveResumeTarget(
      { cli: "grok", cwd: dir, command: "run" },
      env
    )
    assert.equal(target.resumeId, null)
    assert.equal(target.continueLast, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
