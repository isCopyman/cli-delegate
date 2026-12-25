import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { describe, it } from "node:test"

import { attachAgy, agyLiveArgs } from "../skills/cli-delegate/scripts/lib/live-agy.mjs"
import { AGY_READ_ONLY_SETTINGS } from "../skills/cli-delegate/scripts/lib/backends.mjs"
import { attachClaude, claudeLiveArgs } from "../skills/cli-delegate/scripts/lib/live-claude.mjs"
import { attachCodex, codexLiveArgs, codexPermission } from "../skills/cli-delegate/scripts/lib/live-codex.mjs"
import { attachGrok, grokLiveArgs } from "../skills/cli-delegate/scripts/lib/live-grok.mjs"
import { recordJob } from "../skills/cli-delegate/scripts/lib/state.mjs"

const runner = path.resolve("skills/cli-delegate/scripts/cli-delegate.mjs")
const shims = path.resolve("tests/fixtures/shims")
const LIVE = ["claude", "codex", "grok", "agy"]
const STEER = ["claude", "codex", "grok"]

// Every case has its own home and its own fake, and mostly waits. One after
// the other they take a minute and a half.
const cases = []
const test = (...args) => cases.push(args)

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function bin(name) {
  if (process.platform === "win32") return path.join(shims, `${name}.cmd`)
  return path.join(shims, "node_modules", `${name}.js`)
}

function makeEnv(home) {
  const env = { ...process.env, CLI_DELEGATE_HOME: home }
  for (const key of [
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CODEX_CI",
    "GROK",
    "GROK_AGENT",
    "GROK_SESSION_ID",
    "GROK_HOME",
  ]) {
    delete env[key]
  }
  env.CLAUDE_CONFIG_DIR = path.join(home, "vendor-claude")
  env.CODEX_HOME = path.join(home, "vendor-codex")
  // Never let a test read or write the real Antigravity tree.
  env.GEMINI_HOME = path.join(home, "vendor-gemini")
  env.CLAUDE_BINARY = bin("fake-claude")
  env.CODEX_BINARY = bin("fake-codex")
  env.GROK_BINARY = bin("fake-grok")
  env.CURSOR_AGENT_BIN = bin("fake-cursor")
  env.AGY_BINARY = bin("fake-agy")
  env.FAKE_STATE_FILE = path.join(home, "fake-state.txt")
  return env
}

function samePath(left, right) {
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b
}

function stateText(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""
}

function countLines(file, prefix) {
  return stateText(file)
    .split(/\r?\n/)
    .filter((line) => line.startsWith(prefix)).length
}

function start(args, env) {
  const child = spawn(process.execPath, [runner, ...args], {
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  let out = ""
  let err = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk) => {
    out += chunk
  })
  child.stderr.on("data", (chunk) => {
    err += chunk
  })
  const done = new Promise((resolve) => {
    child.on("close", (code) => resolve({ code, out, err }))
  })
  return { child, done }
}

async function stop(proc) {
  if (proc.child.exitCode == null && proc.child.pid) {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(proc.child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
    } else {
      try {
        process.kill(proc.child.pid, "SIGTERM")
      } catch {
        // already gone
      }
    }
  }
  await Promise.race([proc.done, sleep(3000)])
}

function parseOut(result) {
  try {
    return JSON.parse(result.out)
  } catch {
    throw new Error(`stdout is not JSON (exit ${result.code})\n${result.out}\n${result.err}`)
  }
}

async function call(args, env) {
  const { code, out, err } = await start(args, env).done
  let json = null
  try {
    json = JSON.parse(out)
  } catch {
    json = null
  }
  return { code, stdout: out, stderr: err, json }
}

function runArgs(cli, cwd, prompt, options = {}) {
  const args = [
    options.command || "run",
    "--cli",
    cli,
    "--cwd",
    cwd,
    "--timeout",
    String(options.timeout ?? 60000),
    "--prompt",
    prompt,
  ]
  if (options.readOnly) args.push("--read-only")
  if (options.schema) args.push("--schema", options.schema)
  if (options.resume) args.push("--resume", options.resume)
  return args
}

async function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cli-delegate-live-"))
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cli-delegate-cwd-"))
  try {
    await fn(home, cwd)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(cwd, { recursive: true, force: true })
  }
}

function newestJob(home) {
  const file = path.join(home, "state.json")
  if (!fs.existsSync(file)) return null
  const state = JSON.parse(fs.readFileSync(file, "utf8"))
  return state.jobs?.[0] || null
}

async function waitHolding(proc, file) {
  const start = Date.now()
  while (Date.now() - start < 12000) {
    if (proc.child.exitCode != null) {
      const result = await proc.done
      throw new Error(`exited before holding (${result.code})\n${result.out}\n${result.err}\n${stateText(file)}`)
    }
    if (stateText(file).includes("\nholding") || stateText(file).startsWith("holding")) return
    await sleep(20)
  }
  throw new Error(`timed out waiting for holding\n${stateText(file)}`)
}

async function waitJob(home, proc) {
  const start = Date.now()
  while (Date.now() - start < 8000) {
    const job = newestJob(home)
    if (job?.id && job.status === "running" && job.pid) return job
    if (proc.child.exitCode != null) {
      const result = await proc.done
      throw new Error(`exited before the job was running\n${result.out}\n${result.err}`)
    }
    await sleep(20)
  }
  throw new Error(`no running job\n${fs.readFileSync(path.join(home, "state.json"), "utf8")}`)
}

async function waitCount(proc, file, prefix, count, timeout = 20000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (countLines(file, prefix) >= count) return
    if (proc.child.exitCode != null) break
    await sleep(30)
  }
  const result = proc.child.exitCode != null ? await proc.done : { code: "running", out: "", err: "" }
  throw new Error(
    `wanted ${count} ${prefix}, saw ${countLines(file, prefix)} (exit ${result.code})\n${result.out}\n${result.err}\n${stateText(file)}`
  )
}

function assertPayload(payload, { cli, cwd, status = "success", continued = false }) {
  for (const key of [
    "status",
    "result",
    "sessionId",
    "continued",
    "cli",
    "cwd",
    "jobId",
    "exitCode",
    "warnings",
    "worktreePath",
    "worktreeKind",
    "turns",
    "messages",
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(payload, key), true, `missing ${key}`)
  }
  assert.equal(payload.status, status)
  assert.equal(payload.cli, cli)
  assert.equal(samePath(payload.cwd, cwd), true, payload.cwd)
  assert.equal(payload.continued, continued)
  assert.ok(payload.sessionId)
  assert.ok(Array.isArray(payload.warnings))
  assert.equal(payload.worktreePath, null)
  assert.equal(payload.worktreeKind, null)
  assert.ok(Array.isArray(payload.turns) && payload.turns.length > 0)
  assert.ok(Array.isArray(payload.messages))
  if (status === "success") {
    assert.equal(payload.exitCode, 0)
    assert.equal(Object.prototype.hasOwnProperty.call(payload, "error"), false)
  }
  if (status === "partial") {
    assert.equal(payload.exitCode, 124)
    assert.equal(payload.error, "timeout")
  }
  const last = payload.turns[payload.turns.length - 1]
  assert.equal(payload.result, last.result)
  payload.turns.forEach((turn, index) => {
    assert.equal(turn.index, index)
    assert.ok(turn.trigger)
    assert.ok(["completed", "interrupted", "error", "partial"].includes(turn.status))
  })
  for (const message of payload.messages) {
    assert.ok(message.messageId)
    assert.ok(message.mode)
    assert.ok(message.delivery)
    assert.ok(message.at)
  }
}

function mockChild() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  return {
    stdin,
    stdout,
    stderr: new PassThrough(),
    pid: 4242,
    on() {
      return this
    },
  }
}

test("live argv maps permissions the same way as one-shot", () => {
  const claudeWrite = claudeLiveArgs({ write: true, sessionId: "sid", extraArgs: ["--foo"] })
  assert.equal(claudeWrite.includes("--input-format"), true)
  assert.equal(claudeWrite.includes("stream-json"), true)
  assert.equal(claudeWrite.includes("--verbose"), true)
  assert.equal(claudeWrite.includes("bypassPermissions"), true)
  assert.equal(claudeWrite.includes("--dangerously-skip-permissions"), false)
  assert.equal(claudeWrite.at(-1), "--foo")
  assert.ok(claudeWrite.includes("--session-id"))
  const claudeRead = claudeLiveArgs({ write: false, resumeId: "rid" })
  assert.equal(claudeRead.includes("plan"), true)
  assert.equal(claudeRead.includes("--session-id"), false)
  assert.ok(claudeRead.includes("-r"))
  assert.deepEqual(grokLiveArgs({ write: true, model: "m", effort: "high", extraArgs: ["--x"] }), [
    "agent",
    "--always-approve",
    "-m",
    "m",
    "--effort",
    "high",
    "--x",
    "stdio",
  ])
  assert.deepEqual(grokLiveArgs({ write: false }), ["agent", "stdio"])
  assert.deepEqual(codexLiveArgs({ extraArgs: ["--x"] }), ["app-server", "--x"])
  assert.deepEqual(codexPermission(true), { sandbox: "danger-full-access", approvalPolicy: "never" })
  assert.deepEqual(codexPermission(false), { sandbox: "read-only", approvalPolicy: "never" })
  assert.deepEqual(agyLiveArgs({ write: true, extraArgs: ["--foo"] }), [
    "-p=",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--dangerously-skip-permissions",
    "--model",
    "gemini-4-neon-high",
    "--foo",
  ])
  assert.equal(agyLiveArgs({ write: true }).includes("-p"), false)
  assert.deepEqual(
    agyLiveArgs({ write: false, resumeId: "conv-9", model: "m", effort: "max", extraArgs: ["--x"] }),
    [
      "-p=",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--conversation",
      "conv-9",
      "--mode",
      "plan",
      "--settings",
      AGY_READ_ONLY_SETTINGS,
      "--model",
      "m",
      "--effort",
      "max",
      "--x",
    ]
  )
})

test("steer and interrupt with no turn use NO_TURN", async () => {
  const cases = [
    attachClaude(mockChild(), { sessionId: "s" }),
    attachCodex(mockChild(), { write: true, cwd: process.cwd() }),
    attachGrok(mockChild(), { write: true, cwd: process.cwd() }),
    attachAgy(mockChild()),
  ]
  for (const driver of cases) {
    await assert.rejects(driver.steer("x"), (error) => error.code === "NO_TURN")
    await assert.rejects(driver.interrupt(), (error) => error.code === "NO_TURN")
  }
})

test("status reports a pending inbox message", async () => {
  await withHome(async (home, cwd) => {
    const env = makeEnv(home)
    const stamp = new Date().toISOString()
    recordJob(
      {
        id: "run-pending",
        cli: "claude",
        cwd,
        sourceCwd: cwd,
        status: "running",
        pid: process.pid,
        createdAt: stamp,
        updatedAt: stamp,
      },
      env
    )
    const sent = await call(["send", "--id", "run-pending", "--mode", "next", "--prompt", "HELLO"], env)
    assert.equal(sent.code, 0, sent.stderr || sent.stdout)
    assert.equal(sent.json.status, "accepted")
    const snap = await call(["status", "--cwd", cwd], env)
    assert.equal(snap.code, 0, snap.stderr || snap.stdout)
    const row = snap.json.jobs.find((job) => job.id === "run-pending")
    assert.equal(row.inboxPending, 1)
    assert.deepEqual(row.deliveries, [])
  })
})

for (const cli of STEER) {
  test(`${cli} now steers into the running turn`, { timeout: 25000 }, async () => {
    await withHome(async (home, cwd) => {
      const env = makeEnv(home)
      const proc = start(runArgs(cli, cwd, "[[HOLD:3000]] ALPHA"), env)
      try {
        await waitHolding(proc, env.FAKE_STATE_FILE)
        const job = await waitJob(home, proc)
        const sent = await call(["send", "--id", job.id, "--mode", "now", "--prompt", "BETA"], env)
        assert.equal(sent.code, 0, sent.stderr || sent.stdout)
        assert.equal(sent.json.status, "accepted")
        const result = await proc.done
        assert.equal(result.code, 0, `${result.err}\n${result.out}\n${stateText(env.FAKE_STATE_FILE)}`)
        const payload = parseOut(result)
        assertPayload(payload, { cli, cwd })
        assert.equal(payload.turns.length, 1)
        assert.equal(payload.turns[0].status, "completed")
        assert.equal(payload.turns[0].trigger, "initial")
        assert.match(payload.result, /ALPHA/)
        assert.match(payload.result, /BETA/)
        assert.equal(payload.messages.length, 1)
        assert.equal(payload.messages[0].messageId, sent.json.messageId)
        assert.equal(payload.messages[0].mode, "now")
        assert.equal(payload.messages[0].delivery, "steered")
      } finally {
        await stop(proc)
      }
    })
  })
}

for (const cli of LIVE) {
  test(`${cli} next runs as a second turn`, { timeout: 25000 }, async () => {
    await withHome(async (home, cwd) => {
      const env = makeEnv(home)
      const proc = start(runArgs(cli, cwd, "[[HOLD:1500]] ALPHA"), env)
      try {
        await waitHolding(proc, env.FAKE_STATE_FILE)
        const job = await waitJob(home, proc)
        const sent = await call(["send", "--id", job.id, "--mode", "next", "--prompt", "BETA"], env)
        assert.equal(sent.code, 0, sent.stderr || sent.stdout)
        const result = await proc.done
        assert.equal(result.code, 0, `${result.err}\n${result.out}\n${stateText(env.FAKE_STATE_FILE)}`)
        const payload = parseOut(result)
        assertPayload(payload, { cli, cwd })
        assert.equal(payload.turns.length, 2)
        assert.match(payload.turns[0].result, /ALPHA/)
        assert.equal(payload.turns[0].result.includes("BETA"), false)
        assert.match(payload.turns[1].result, /BETA/)
        assert.equal(payload.turns[1].trigger, sent.json.messageId)
        assert.equal(payload.turns[1].status, "completed")
        assert.equal(payload.messages[0].delivery, "queued")
        assert.equal(payload.messages[0].mode, "next")
        assert.equal(countLines(env.FAKE_STATE_FILE, "boot live"), 1)
        if (cli === "agy") assert.match(payload.turns[1].result, /resumed=no/)
        const snap = await call(["status", "--cwd", cwd], env)
        const row = snap.json.jobs.find((item) => item.id === payload.jobId)
        assert.equal(row.inboxPending, 0)
        assert.equal(row.deliveries.length, 1)
        assert.equal(row.deliveries[0].delivery, "queued")
        assert.equal(row.deliveries[0].messageId, sent.json.messageId)
      } finally {
        await stop(proc)
      }
    })
  })

  test(`${cli} interrupt stops the turn and starts the next`, { timeout: 25000 }, async () => {
    await withHome(async (home, cwd) => {
      const env = makeEnv(home)
      const proc = start(runArgs(cli, cwd, "[[HOLD:4000]] ALPHA"), env)
      try {
        await waitHolding(proc, env.FAKE_STATE_FILE)
        const job = await waitJob(home, proc)
        const sent = await call(["send", "--id", job.id, "--mode", "interrupt", "--prompt", "BETA"], env)
        assert.equal(sent.code, 0, sent.stderr || sent.stdout)
        const result = await proc.done
        assert.equal(result.code, 0, `${result.err}\n${result.out}\n${stateText(env.FAKE_STATE_FILE)}`)
        const payload = parseOut(result)
        assertPayload(payload, { cli, cwd })
        assert.equal(payload.turns.length, 2)
        assert.equal(payload.turns[0].status, "interrupted")
        assert.equal(payload.turns[1].status, "completed")
        assert.match(payload.turns[1].result, /BETA/)
        assert.equal(payload.turns[1].trigger, sent.json.messageId)
        assert.equal(payload.messages[0].mode, "interrupt")
        assert.equal(payload.messages[0].delivery, "interrupted")
        assert.equal(payload.result, payload.turns[1].result)
        if (cli === "agy") {
          assert.equal(countLines(env.FAKE_STATE_FILE, "boot live"), 2)
          assert.match(payload.turns[1].result, /resumed=yes/)
          assert.equal(payload.sessionId, "agy-conv-1")
        } else {
          assert.equal(countLines(env.FAKE_STATE_FILE, "boot live"), 1)
        }
      } finally {
        await stop(proc)
      }
    })
  })

  test(`${cli} stays up between turns and exits when idle`, { timeout: 25000 }, async () => {
    await withHome(async (home, cwd) => {
      const env = makeEnv(home)
      const proc = start(runArgs(cli, cwd, "[[HOLD:1000]] ALPHA"), env)
      try {
        await waitHolding(proc, env.FAKE_STATE_FILE)
        const job = await waitJob(home, proc)
        const sent = await call(["send", "--id", job.id, "--mode", "next", "--prompt", "[[HOLD:1500]] BETA"], env)
        assert.equal(sent.code, 0, sent.stderr || sent.stdout)
        await waitCount(proc, env.FAKE_STATE_FILE, "turn-end", 1)
        await sleep(400)
        assert.equal(proc.child.exitCode, null)
        assert.equal(countLines(env.FAKE_STATE_FILE, "stdin-end"), 0)
        const result = await proc.done
        assert.equal(result.code, 0, `${result.err}\n${result.out}`)
        assert.equal(countLines(env.FAKE_STATE_FILE, "turn-end"), 2)
        assert.equal(countLines(env.FAKE_STATE_FILE, "stdin-end"), 1)
        const payload = parseOut(result)
        assert.equal(payload.turns.length, 2)
        assert.equal(payload.messages[0].delivery, "queued")
        assert.match(payload.turns[1].result, /BETA/)
      } finally {
        await stop(proc)
      }
    })
  })

  test(`${cli} timeout covers later turns`, { timeout: 25000 }, async () => {
    await withHome(async (home, cwd) => {
      const env = makeEnv(home)
      const proc = start(runArgs(cli, cwd, "[[HOLD:1500]] ALPHA", { timeout: 5000 }), env)
      try {
        await waitHolding(proc, env.FAKE_STATE_FILE)
        const job = await waitJob(home, proc)
        const sent = await call(["send", "--id", job.id, "--mode", "next", "--prompt", "[[HOLD:30000]] BETA"], env)
        assert.equal(sent.code, 0, sent.stderr || sent.stdout)
        const result = await proc.done
        assert.equal(result.code, 124, `${result.err}\n${result.out}\n${stateText(env.FAKE_STATE_FILE)}`)
        const payload = parseOut(result)
        assertPayload(payload, { cli, cwd, status: "partial" })
        assert.equal(payload.turns.length, 2)
        assert.equal(payload.turns[0].status, "completed")
        assert.equal(payload.turns[1].status, "partial")
        assert.equal(payload.messages[0].mode, "next")
        assert.equal(payload.messages[0].delivery, "queued")
        assert.equal(payload.messages[0].messageId, sent.json.messageId)
      } finally {
        await stop(proc)
      }
    })
  })

  test(`${cli} extend keeps a hold that outlasts the original deadline`, { timeout: 30000 }, async () => {
    await withHome(async (home, cwd) => {
      const env = makeEnv(home)
      const proc = start(runArgs(cli, cwd, "[[HOLD:7000]] ALPHA", { timeout: 4000 }), env)
      try {
        await waitHolding(proc, env.FAKE_STATE_FILE)
        const job = await waitJob(home, proc)
        const ext = await call(["extend", "--id", job.id, "--timeout", "20000"], env)
        assert.equal(ext.code, 0, ext.stderr || ext.stdout)
        const result = await proc.done
        assert.equal(result.code, 0, `${result.err}\n${result.out}\n${stateText(env.FAKE_STATE_FILE)}`)
        const payload = parseOut(result)
        assertPayload(payload, { cli, cwd })
        assert.equal(payload.turns.length, 1)
        assert.equal(payload.turns[0].status, "completed")
        assert.match(payload.result, /ALPHA/)
      } finally {
        await stop(proc)
      }
    })
  })

  test(`${cli} output fields and send to a finished job`, { timeout: 20000 }, async () => {
    await withHome(async (home, cwd) => {
      const env = makeEnv(home)
      const proc = start(runArgs(cli, cwd, "PING"), env)
      try {
        const result = await proc.done
        assert.equal(result.code, 0, `${result.err}\n${result.out}\n${stateText(env.FAKE_STATE_FILE)}`)
        const payload = parseOut(result)
        assertPayload(payload, { cli, cwd })
        assert.equal(payload.turns.length, 1)
        assert.equal(payload.turns[0].trigger, "initial")
        assert.equal(payload.turns[0].status, "completed")
        assert.deepEqual(payload.messages, [])
        assert.match(payload.result, /PING/)
        if (cli === "claude") assert.match(payload.result, /perm=bypassPermissions/)
        if (cli === "codex") {
          assert.match(payload.result, /sandbox=danger-full-access/)
          assert.match(payload.result, /approval=never/)
          assert.match(payload.result, /perms=write/)
          assert.match(payload.result, /ephemeral=no/)
          assert.match(payload.result, /resumed=no/)
        }
        if (cli === "grok") {
          assert.match(payload.result, /perm=allow/)
          assert.match(payload.result, /approve=yes/)
          assert.match(payload.result, /resumed=no/)
        }
        if (cli === "agy") {
          assert.match(payload.result, /model=gemini-4-neon-high/)
          assert.match(payload.result, /skip=yes/)
          assert.match(payload.result, /mode=none/)
          assert.match(payload.result, /resumed=no/)
          assert.equal(payload.sessionId, "agy-conv-1")
          assert.equal(countLines(env.FAKE_STATE_FILE, "empty-p"), 1)
        }
        const sent = await call(["send", "--id", payload.jobId, "--mode", "now", "--prompt", "LATE"], env)
        assert.equal(sent.code, 1)
        assert.equal(sent.json.error, "job_finished")
        assert.match(sent.json.hint, /resume/)
        assert.equal(sent.json.jobId, payload.jobId)
      } finally {
        await stop(proc)
      }
    })
  })

  test(`${cli} read-only answers permissions the safe way`, { timeout: 20000 }, async () => {
    await withHome(async (home, cwd) => {
      const env = makeEnv(home)
      const proc = start(runArgs(cli, cwd, "PING", { readOnly: true }), env)
      try {
        const result = await proc.done
        assert.equal(result.code, 0, `${result.err}\n${result.out}\n${stateText(env.FAKE_STATE_FILE)}`)
        const payload = parseOut(result)
        if (cli === "claude") assert.match(payload.result, /perm=plan/)
        if (cli === "codex") {
          assert.match(payload.result, /sandbox=read-only/)
          assert.match(payload.result, /perms=none/)
        }
        if (cli === "grok") {
          assert.match(payload.result, /perm=reject/)
          assert.match(payload.result, /approve=no/)
        }
        if (cli === "agy") {
          assert.match(payload.result, /mode=plan/)
          assert.match(payload.result, /skip=no/)
        }
      } finally {
        await stop(proc)
      }
    })
  })

  test(`${cli} resume reuses the live session`, { timeout: 20000 }, async () => {
    await withHome(async (home, cwd) => {
      const env = makeEnv(home)
      const firstProc = start(runArgs(cli, cwd, "PING"), env)
      let sessionId
      try {
        const first = await firstProc.done
        assert.equal(first.code, 0, `${first.err}\n${first.out}`)
        sessionId = parseOut(first).sessionId
        assert.match(parseOut(first).result, /resumed=no/)
      } finally {
        await stop(firstProc)
      }
      const secondProc = start(runArgs(cli, cwd, "PONG", { command: "resume", resume: sessionId }), env)
      try {
        const second = await secondProc.done
        assert.equal(second.code, 0, `${second.err}\n${second.out}\n${stateText(env.FAKE_STATE_FILE)}`)
        const payload = parseOut(second)
        assertPayload(payload, { cli, cwd, continued: true })
        assert.equal(payload.sessionId, sessionId)
        assert.match(payload.result, /resumed=yes/)
        assert.match(payload.result, /PONG/)
      } finally {
        await stop(secondProc)
      }
    })
  })
}

function oneshotModes(cli, label, extraArgs, { resumesAfterInterrupt = true } = {}) {
  test(`${label} now falls back to next`, { timeout: 25000 }, async () => {
    await withHome(async (home, cwd) => {
      const env = makeEnv(home)
      const proc = start(runArgs(cli, cwd, "[[HOLD:1500]] ALPHA", extraArgs(home)), env)
      try {
        await waitHolding(proc, env.FAKE_STATE_FILE)
        const job = await waitJob(home, proc)
        const sent = await call(["send", "--id", job.id, "--mode", "now", "--prompt", "BETA"], env)
        assert.equal(sent.code, 0, sent.stderr || sent.stdout)
        const result = await proc.done
        assert.equal(result.code, 0, `${result.err}\n${result.out}\n${stateText(env.FAKE_STATE_FILE)}`)
        const payload = parseOut(result)
        assertPayload(payload, { cli, cwd })
        assert.equal(payload.turns.length, 2)
        assert.match(payload.turns[0].result, /ALPHA/)
        assert.equal(payload.turns[0].result.includes("BETA"), false)
        assert.match(payload.turns[1].result, /BETA/)
        assert.match(payload.turns[1].result, /resumed=yes/)
        assert.equal(payload.messages[0].mode, "now")
        assert.equal(payload.messages[0].delivery, "fallback-next")
        assert.equal(payload.messages[0].messageId, sent.json.messageId)
        if (cli === "cursor") assert.equal(payload.sessionId, "cur-1")
        if (cli === "agy") assert.equal(payload.sessionId, "agy-conv-1")
      } finally {
        await stop(proc)
      }
    })
  })

  test(`${label} next and interrupt resume`, { timeout: 30000 }, async () => {
    await withHome(async (home, cwd) => {
      const env = makeEnv(home)
      const nextProc = start(runArgs(cli, cwd, "[[HOLD:1200]] ALPHA", extraArgs(home)), env)
      try {
        await waitHolding(nextProc, env.FAKE_STATE_FILE)
        const job = await waitJob(home, nextProc)
        const sent = await call(["send", "--id", job.id, "--mode", "next", "--prompt", "BETA"], env)
        assert.equal(sent.code, 0, sent.stderr || sent.stdout)
        const result = await nextProc.done
        assert.equal(result.code, 0, `${result.err}\n${result.out}`)
        const payload = parseOut(result)
        assert.equal(payload.turns.length, 2)
        assert.equal(payload.messages[0].delivery, "queued")
        assert.match(payload.turns[1].result, /BETA/)
        assert.match(payload.turns[1].result, /resumed=yes/)
      } finally {
        await stop(nextProc)
      }
    })
    await withHome(async (home, cwd) => {
      const env = makeEnv(home)
      const proc = start(runArgs(cli, cwd, "[[HOLD:6000]] ALPHA", extraArgs(home)), env)
      try {
        await waitHolding(proc, env.FAKE_STATE_FILE)
        const job = await waitJob(home, proc)
        const sent = await call(["send", "--id", job.id, "--mode", "interrupt", "--prompt", "GAMMA"], env)
        assert.equal(sent.code, 0, sent.stderr || sent.stdout)
        const result = await proc.done
        assert.equal(result.code, 0, `${result.err}\n${result.out}\n${stateText(env.FAKE_STATE_FILE)}`)
        const payload = parseOut(result)
        assertPayload(payload, { cli, cwd })
        assert.equal(payload.turns[0].status, "interrupted")
        assert.equal(payload.turns.length, 2)
        assert.match(payload.turns[1].result, /GAMMA/)
        // One-shot agy prints conversation_id only when the turn finishes, so a
        // killed turn has nothing to resume. Live agy does not use this path.
        assert.match(payload.turns[1].result, resumesAfterInterrupt ? /resumed=yes/ : /resumed=no/)
        assert.equal(payload.messages[0].mode, "interrupt")
        assert.equal(payload.messages[0].delivery, "interrupted")
      } finally {
        await stop(proc)
      }
    })
  })
}

oneshotModes("cursor", "cursor", () => ({}))
oneshotModes("agy", "agy --schema", (home) => {
  const schema = path.join(home, "schema.json")
  fs.writeFileSync(schema, '{"type":"object","properties":{"ok":{"type":"boolean"}}}\n')
  return { schema }
}, { resumesAfterInterrupt: false })
test("agy live: pinned model, plan on read-only, resume by id", { timeout: 25000 }, async () => {
  await withHome(async (home, cwd) => {
    const env = makeEnv(home)
    let sessionId
    const writeProc = start(runArgs("agy", cwd, "PING"), env)
    try {
      const result = await writeProc.done
      assert.equal(result.code, 0, `${result.err}\n${result.out}`)
      const payload = parseOut(result)
      assertPayload(payload, { cli: "agy", cwd })
      assert.match(payload.result, /PING/)
      assert.match(payload.result, /model=gemini-4-neon-high/)
      assert.match(payload.result, /skip=yes/)
      assert.match(payload.result, /mode=none/)
      assert.match(payload.result, /resumed=no/)
      sessionId = payload.sessionId
    } finally {
      await stop(writeProc)
    }

    const readProc = start(runArgs("agy", cwd, "PING", { readOnly: true }), env)
    try {
      const result = await readProc.done
      assert.equal(result.code, 0, `${result.err}\n${result.out}`)
      const payload = parseOut(result)
      assert.match(payload.result, /mode=plan/)
      assert.match(payload.result, /skip=no/)
    } finally {
      await stop(readProc)
    }

    const resumeProc = start(
      runArgs("agy", cwd, "PONG", { command: "resume", resume: sessionId }),
      env
    )
    try {
      const result = await resumeProc.done
      assert.equal(result.code, 0, `${result.err}\n${result.out}`)
      const payload = parseOut(result)
      assertPayload(payload, { cli: "agy", cwd, continued: true })
      assert.equal(payload.sessionId, sessionId)
      assert.match(payload.result, /PONG/)
      assert.match(payload.result, /resumed=yes/)
    } finally {
      await stop(resumeProc)
    }
  })
})

test("agy now is the next turn on the same process", { timeout: 25000 }, async () => {
  await withHome(async (home, cwd) => {
    const env = makeEnv(home)
    const proc = start(runArgs("agy", cwd, "[[HOLD:1500]] ALPHA"), env)
    try {
      await waitHolding(proc, env.FAKE_STATE_FILE)
      const job = await waitJob(home, proc)
      const sent = await call(["send", "--id", job.id, "--mode", "now", "--prompt", "BETA"], env)
      assert.equal(sent.code, 0, sent.stderr || sent.stdout)
      const result = await proc.done
      assert.equal(result.code, 0, `${result.err}\n${result.out}\n${stateText(env.FAKE_STATE_FILE)}`)
      const payload = parseOut(result)
      assertPayload(payload, { cli: "agy", cwd })
      assert.equal(payload.turns.length, 2)
      assert.match(payload.turns[0].result, /ALPHA/)
      assert.equal(payload.turns[0].result.includes("BETA"), false)
      assert.match(payload.turns[1].result, /BETA/)
      assert.match(payload.turns[1].result, /resumed=no/)
      assert.equal(payload.messages[0].mode, "now")
      assert.equal(payload.messages[0].delivery, "fallback-next")
      assert.equal(payload.messages[0].messageId, sent.json.messageId)
      assert.equal(payload.sessionId, "agy-conv-1")
      assert.equal(countLines(env.FAKE_STATE_FILE, "boot live"), 1)
    } finally {
      await stop(proc)
    }
  })
})

test("agy stream sample yields the init id and each result response", async () => {
  const child = mockChild()
  let stdin = ""
  child.stdin.on("data", (chunk) => {
    stdin += chunk
  })
  const driver = attachAgy(child)
  const lines = fs
    .readFileSync(path.resolve("tests/fixtures/agy-stream-sample.ndjson"), "utf8")
    .split(/\n/)
    .filter((line) => line.trim())
  const opened = driver.open()
  child.stdout.write(`${lines[0]}\n`)
  assert.equal(await opened, "00000000-0000-4000-8000-000000000001")
  const first = driver.startTurn("only A")
  const second = driver.startTurn("add B")
  for (const line of lines.slice(1)) child.stdout.write(`${line}\n`)
  const turnA = await first
  const turnB = await second
  assert.equal(turnA.status, "completed")
  assert.equal(turnA.result, "A\n")
  assert.equal(turnB.status, "completed")
  assert.equal(turnB.result, "AB\n")
  assert.equal(driver.sessionId, "00000000-0000-4000-8000-000000000001")
  const written = stdin
    .trim()
    .split(/\n/)
    .map((line) => JSON.parse(line))
  assert.deepEqual(written, [
    { event: "user", message: { role: "user", content: "only A" } },
    { event: "user", message: { role: "user", content: "add B" } },
  ])
})

test("agy result status other than SUCCESS is an error", async () => {
  const child = mockChild()
  const driver = attachAgy(child)
  const opened = driver.open()
  child.stdout.write(`${JSON.stringify({ event: "init", conversation_id: "c-1" })}\n`)
  assert.equal(await opened, "c-1")
  const pending = driver.startTurn("x")
  child.stdout.write(
    `${JSON.stringify({ event: "step_update", step_update: { text_delta: "nope" } })}\n`
  )
  child.stdout.write(
    `${JSON.stringify({ event: "result", result: { conversation_id: "c-1", status: "ERROR", response: "nope" } })}\n`
  )
  const turn = await pending
  assert.equal(turn.status, "error")
  assert.equal(turn.result, "nope")
  assert.equal(driver.sessionId, "c-1")
})

oneshotModes("claude", "claude --schema", (home) => {
  const schema = path.join(home, "schema.json")
  fs.writeFileSync(schema, '{"type":"object","properties":{"ok":{"type":"boolean"}}}\n')
  return { schema }
})

describe("live", { concurrency: 16 }, () => {
  for (const args of cases) it(...args)
})
