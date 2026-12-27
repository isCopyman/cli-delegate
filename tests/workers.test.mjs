import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { pathToFileURL } from "node:url"

import { loadState, recordJob } from "../skills/cli-delegate/scripts/lib/state.mjs"
import { appendEvent, isWorkerName, matcher, writePulse } from "../skills/cli-delegate/scripts/lib/workers.mjs"

const runner = path.resolve("skills/cli-delegate/scripts/cli-delegate.mjs")
const shims = path.resolve("tests/fixtures/shims")
const HOST_KEYS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_CI", "CODEX_HOME", "CLI_DELEGATE_JOB"]

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(what, read, timeout = 15000) {
  const start = Date.now()
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${what}`)
    await sleep(40)
  }
}

/** A home with a fake Codex that signs in from two folders. */
async function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cli-delegate-workers-"))
  const cwd = path.join(home, "work")
  fs.mkdirSync(cwd)
  const env = { ...process.env, CLI_DELEGATE_HOME: home, FAKE_STATE_FILE: path.join(home, "fake.txt") }
  for (const key of HOST_KEYS) delete env[key]
  env.CODEX_BINARY = process.platform === "win32"
    ? path.join(shims, "fake-codex.cmd")
    : path.join(shims, "node_modules", "fake-codex.js")
  env.CODEX_HOME = path.join(home, "codex-default")
  const open = []
  const run = (args, options = {}) => {
    const child = spawn(process.execPath, [runner, ...args], { env, cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let err = ""
    child.stdout.setEncoding("utf8").on("data", (chunk) => (out += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk) => (err += chunk))
    const done = new Promise((resolve) => child.on("close", (code) => resolve({ code, out, err })))
    if (options.open) {
      open.push({ child, done })
      return { done, text: () => out, kill: () => (child.kill(), done) }
    }
    return done.then(({ code }) => {
      try {
        return { code, ...JSON.parse(out) }
      } catch {
        throw new Error(`not JSON (exit ${code}): ${out}\n${err}`)
      }
    })
  }
  const worker = (name, prompt, ...more) =>
    run(["run", "--cli", "codex", "--name", name, "--detach", "--cwd", cwd, "--prompt", prompt, ...more])
  const fake = () => (fs.existsSync(env.FAKE_STATE_FILE) ? fs.readFileSync(env.FAKE_STATE_FILE, "utf8") : "")
  try {
    await fn({ home, cwd, env, run, worker, fake })
  } finally {
    await run(["stop", "*"])
    for (const { child } of open) child.kill()
    await Promise.all(open.map(({ done }) => done))
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

describe("workers", { concurrency: 6 }, () => {
  it("jobs written at the same moment are all kept", { timeout: 30000 }, () =>
    withHome(async ({ env }) => {
      const state = pathToFileURL(path.resolve("skills/cli-delegate/scripts/lib/state.mjs")).href
      const code = `const { recordJob } = await import(${JSON.stringify(state)});
        for (let i = 0; i < 10; i++) recordJob({ id: "run-" + process.argv[1] + "-" + i, cli: "codex", cwd: "." })`
      await Promise.all(Array.from({ length: 8 }, (_, n) => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", code, String(n)], { env, windowsHide: true, stdio: "inherit" })
        child.on("close", (exit) => (exit ? reject(new Error(`exit ${exit}`)) : resolve()))
      })))
      assert.equal(new Set(loadState(env).jobs.map((job) => job.id)).size, 80)
    }))

  it("a detached worker outlives its start, and wait brings its answer", { timeout: 30000 }, () =>
    withHome(async ({ run, worker, fake }) => {
      const started = await worker("team-a", "[[HOLD:1500]] PING", "--effort", "persistent")
      assert.equal(started.code, 0)
      assert.equal(started.status, "started")
      assert.equal(started.effort, "persistent")
      const [row] = (await run(["status", "team-*"])).workers
      assert.equal(row.status, "running")
      const final = await run(["wait", "team-a"])
      assert.equal(final.code, 0)
      assert.equal(final.status, "success")
      assert.equal(final.name, "team-a")
      assert.match(final.result, /PING/)
      // It was told how to report; the job's own title stays the brief.
      assert.match(final.result, /report --id team-a/)
      assert.doesNotMatch((await run(["show", "team-a"])).job.promptPreview, /report --id/)
      assert.match(fake(), /turn effort=persistent model=gpt-6\.3-astra/)
    }))

  it("watch tells reports and results, and after a restart only what it missed", { timeout: 30000 }, () =>
    withHome(async ({ run, worker }) => {
      await worker("team-a", "[[HOLD]] ONE")
      const first = run(["watch", "team-*"], { open: true })
      await until("the start", () => first.text().includes("[team-a] started: codex gpt-6.3-astra xhigh"))
      assert.equal((await run(["report", "--id", "team-a", "--prompt", "need a decision\nA or B"])).status, "accepted")
      await until("the report", () => first.text().includes("[team-a] report: need a decision\nA or B"))
      await until("the result", () => /\[team-a\] finished \(success, \d+ min\): ok \[\[HOLD\]\] ONE/.test(first.text()))
      await sleep(300)
      await first.kill()

      await worker("team-b", "TWO")
      await run(["wait", "team-b"])
      const second = run(["watch", "team-*"], { open: true })
      await until("the missed result", () => second.text().includes("[team-b] finished (success"))
      assert.doesNotMatch(second.text(), /team-a/)
      await second.kill()
      await worker("team-c", "THREE")
      const news = await run(["watch", "--once", "team-*"], { open: true }).done
      assert.equal(news.code, 0)
      assert.match(news.out, /^\[team-c\] started/)
      const shown = await run(["show", "team-a"])
      assert.deepEqual(shown.reports.map((report) => report.text), ["need a decision\nA or B"])
    }))

  it("send reaches a running worker, and continues a finished one in its session", { timeout: 40000 }, () =>
    withHome(async ({ home, run, worker, fake }) => {
      const account = path.join(home, "second")
      fs.mkdirSync(account)
      fs.writeFileSync(path.join(account, "auth.json"), "{}")
      await run(["config", "set", "codex.accounts.second", account])
      const started = await worker("kept", "[[HOLD:8000]] ONE", "--account", "second", "--effort", "max")
      await until("the turn", () => fake().includes("holding"))
      const steered = await run(["send", "--id", "kept", "--mode", "now", "--prompt", "ALSO"])
      assert.equal(steered.status, "accepted")
      assert.equal(steered.jobId, started.jobId)
      const first = await run(["wait", "kept"])
      assert.match(first.result, /ONE[\s\S]*\|ALSO/)
      assert.equal(first.messages[0].delivery, "steered")

      const again = await run(["send", "--id", "kept", "--mode", "now", "--prompt", "MORE"])
      assert.equal(again.status, "resumed")
      assert.equal(again.from, started.jobId)
      assert.notEqual(again.jobId, started.jobId)
      const second = await run(["wait", "kept"])
      assert.equal(second.jobId, again.jobId)
      assert.equal(second.sessionId, first.sessionId)
      assert.match(second.result, /^ok MORE sandbox=.* resumed=yes/)
      const log = fake()
      assert.equal(log.split(`home ${account}`).length, 3, log)
      assert.equal(log.split("turn effort=max").length, 3, log)
      assert.ok(log.includes(`job ${again.jobId}`))
      assert.ok(!log.includes("tier=priority"), log)

      // Asked once, it stays fast for as long as the worker goes on.
      assert.equal((await run(["send", "--id", "kept", "--mode", "next", "--fast", "--prompt", "QUICK"])).status, "resumed")
      await run(["wait", "kept"])
      assert.equal((await run(["send", "--id", "kept", "--mode", "next", "--prompt", "STILL"])).status, "resumed")
      await run(["wait", "kept"])
      assert.equal(fake().split("tier=priority").length, 3, fake())

      // And slow again until told otherwise.
      assert.equal((await run(["send", "--id", "kept", "--mode", "next", "--no-fast", "--prompt", "CALM"])).status, "resumed")
      await run(["wait", "kept"])
      assert.equal((await run(["send", "--id", "kept", "--mode", "next", "--prompt", "CALMER"])).status, "resumed")
      await run(["wait", "kept"])
      assert.equal(fake().split("tier=priority").length, 3, fake())
      assert.equal(fake().split("tier=default").length, 3, fake())
    }))

  it("a name belongs to one running worker", { timeout: 30000 }, () =>
    withHome(async ({ run, worker }) => {
      const [one, two] = await Promise.all([worker("solo", "[[HOLD:3000]] ONE"), worker("SOLO", "[[HOLD:3000]] TWO")])
      const taken = [one, two].find((start) => start.status !== "started")
      assert.equal([one, two].filter((start) => start.status === "started").length, 1)
      assert.equal(taken.code, "name_taken")
      assert.match(taken.error, /still running/)
      await run(["stop", "solo"])
      assert.equal((await worker("solo", "THREE")).status, "started")
    }))

  it("stop ends a worker, and send picks it up again", { timeout: 30000 }, () =>
    withHome(async ({ run, worker, fake }) => {
      await worker("team-a", "[[HOLD:20000]] ONE")
      await worker("other", "[[HOLD:20000]] TWO")
      await until("both turns", () => fake().split("holding").length === 3)
      const { stopped } = await run(["stop", "team-*"])
      assert.deepEqual(stopped.map(({ name, status }) => [name, status]), [["team-a", "stopped"]])
      const [other] = (await run(["status", "other"])).workers
      assert.equal(other.status, "running")
      const again = await run(["send", "--id", "team-a", "--mode", "next", "--prompt", "GO"])
      assert.equal(again.status, "resumed")
      assert.match((await run(["wait", "team-a"])).result, /^ok GO /)
    }))

  it("a worker whose runner died is lost, not running, and can go on", { timeout: 30000 }, () =>
    withHome(async ({ env, cwd, run }) => {
      const stamp = new Date().toISOString()
      recordJob({ id: "run-dead", name: "gone", cli: "codex", cwd, sourceCwd: cwd, status: "running", sessionId: "codex-thread-1", createdAt: stamp, updatedAt: stamp }, env)
      // Its number belongs to a living process now: this one.
      const pulse = path.join(env.CLI_DELEGATE_HOME, "jobs", "run-dead", "pulse.json")
      writePulse("run-dead", { pid: process.pid }, env)
      fs.writeFileSync(pulse, JSON.stringify({ pid: process.pid, at: Date.now() - 120000 }))
      assert.equal((await run(["status", "gone"])).workers[0].status, "lost")
      const watching = run(["watch", "gone"], { open: true })
      await until("the news", () => watching.text().includes("[gone] lost"))
      assert.equal((await run(["send", "--id", "gone", "--mode", "now", "--prompt", "GO"])).status, "resumed")
      await until("its answer", () => watching.text().includes("[gone] finished (success"))
    }))

  it("the vendor's own reason for a failed turn is passed on", { timeout: 30000 }, () =>
    withHome(async ({ run, worker }) => {
      await worker("poor", "[[FAIL]] ONE")
      const final = await run(["wait", "poor"])
      assert.equal(final.status, "error")
      assert.equal(final.error, "usageLimitExceeded: limit reached")
      assert.equal((await run(["status", "poor"])).workers[0].error, "usageLimitExceeded: limit reached")
    }))

  it("a start that cannot work says so at once", { timeout: 30000 }, () =>
    withHome(async ({ home, run, worker }) => {
      const missing = await run(["run", "--cli", "codex", "--detach", "--prompt-file", path.join(home, "none.md")])
      assert.equal(missing.code, 1)
      assert.match(missing.error, /Cannot read --prompt-file/)
      assert.match((await worker("a", "x", "--account", "nobody")).error, /Unknown account 'nobody'/)
      await run(["config", "set", "codex.accounts.empty", path.join(home, "empty")])
      assert.match((await worker("a", "x", "--account", "empty")).error, /no login in/)
    }))

  it("detached runners use their job directory while the worker keeps its own cwd", () =>
    withHome(async ({ run, home, env, cwd }) => {
      const trace = path.join(home, "trace.cjs")
      const log = path.join(home, "tree.jsonl")
      fs.writeFileSync(trace, `require("fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify({
        pid: process.pid, ppid: process.ppid, cwd: process.cwd(), command: process.argv[2]
      }) + "\\n")`)
      env.NODE_OPTIONS = `--require "${trace.replaceAll("\\", "/")}"`
      const target = path.join(cwd, "target")
      fs.mkdirSync(target)
      fs.writeFileSync(path.join(cwd, "brief.md"), "FIRST")
      const start = await run(["run", "--cli", "codex", "--name", "tree", "--detach", "--cwd", "target", "--prompt-file", "brief.md"])
      assert.equal(start.cwd, target)
      assert.match((await run(["wait", "tree"])).result, /FIRST/)
      const again = await run(["send", "--id", "tree", "--mode", "now", "--prompt", "SECOND"])
      assert.equal(again.status, "resumed")
      await run(["wait", "tree"])
      const processes = fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse)
      const children = processes.filter((p) => p.command === "app-server")
      assert.equal(children.length, 2)
      for (const [i, child] of children.entries()) {
        const parent = processes.find((p) => p.pid === child.ppid)
        const caller = processes.find((p) => p.pid === parent.ppid)
        assert.equal(caller.command, i ? "send" : "run")
        assert.equal(child.cwd, target)
        assert.equal(parent.cwd, path.join(home, "jobs", [start, again][i].jobId), JSON.stringify(processes))
      }
    }))

  it("named sessions survive the 300-job limit and a legacy state rewrite", () =>
    withHome(async ({ home, env, cwd, run }) => {
      const file = path.join(home, "state.json")
      const old = { name: "long-ago", id: "run-first", status: "success", cli: "codex", cwd,
        sessionId: "thread-old", createdAt: "2025-01-01T00:00:00Z", readOnly: true }
      const recent = Array.from({ length: 299 }, (_, i) => ({ id: "run-" + i, cwd, cli: "codex" }))
      // Start with an old-format file. Its writer only preserves workspaces and 300 jobs.
      const legacyWrite = ({ workspaces, jobs }) =>
        fs.writeFileSync(file, JSON.stringify({ workspaces, jobs: jobs.slice(0, 300) }))
      legacyWrite({ workspaces: {}, jobs: [...recent, old] })
      assert.equal((await run(["show", old.name])).job.sessionId, old.sessionId)
      recordJob({ id: "run-new", cli: "codex", cwd, name: "newer", status: "success" }, env)
      assert.deepEqual((await run(["show", old.name])).job, old)
      const legacy = JSON.parse(fs.readFileSync(file, "utf8"))
      assert.equal(legacy.jobs[0].name, "newer")
      assert.equal(legacy.workspaces[Object.keys(legacy.workspaces)[0]].codex.lastJobId, "run-new")
      legacyWrite(legacy)
      assert.deepEqual((await run(["show", old.id])).job, old)
      assert.equal(loadState(env).jobs.filter((j) => j.id === old.id).length, 1)
      assert.equal((await run(["send", "--id", old.name, "--mode", "next", "--prompt", "GO"])).status, "resumed")
      const next = await run(["wait", old.name])
      assert.equal(next.sessionId, old.sessionId)
      assert.equal(next.cwd, cwd)
      assert.match(next.result, /perms=none/)
    }))

  it("Unicode survives previews, event and extract limits and old broken strings", () =>
    withHome(async ({ run, cwd, env }) => {
      const text = "a".repeat(158) + "😀xy"
      const result = await run(["run", "--cli", "codex", "--name", "emoji", "--prompt", text])
      const job = (await run(["show", "emoji"])).job
      assert.equal(job.promptPreview, "a".repeat(158) + "😀…")
      const file = path.join(cwd, "turn.jsonl")
      fs.writeFileSync(file, JSON.stringify({ role: "user", text }))
      assert.equal((await run(["extract", "--file", file, "--max-chars", "3"])).result, "😀xy")
      const events = path.join(env.CLI_DELEGATE_HOME, "jobs", result.jobId, "events.jsonl")
      fs.appendFileSync(events, JSON.stringify({ type: "report", text: "old\ud800" }) + "\n")
      assert.equal((await run(["show", "emoji"])).reports[0].text, "old�")
    }))

  it("a large Unicode answer drains to the pipe as complete UTF-8 JSON", () =>
    withHome(async ({ run, cwd, env }) => {
      // Model a pipe that cannot take the full write immediately, even on Windows.
      const delay = path.join(cwd, "slow.cjs")
      fs.writeFileSync(delay, `const write = process.stdout.write.bind(process.stdout)
        process.stdout.write = (...args) => setTimeout(() => write(...args), 30)`)
      env.NODE_OPTIONS = `--require "${delay.replaceAll("\\", "/")}"`
      const text = "文😀".repeat(90000)
      fs.writeFileSync(path.join(cwd, "long.txt"), text)
      const { out } = await run(["run", "--cli", "codex", "--prompt-file", "long.txt"], { open: true }).done
      assert.ok(!out.includes("�"))
      assert.ok(JSON.parse(out).result.includes(text))
    }))

  it("run and send combine prompt files in order, stripping each BOM", () =>
    withHome(async ({ run, cwd }) => {
      fs.writeFileSync(path.join(cwd, "context"), "\uFEFFShared")
      fs.writeFileSync(path.join(cwd, "task"), "\uFEFFIndividual")
      const files = ["--prompt-file", "context", "--prompt-file", "task"]
      const start = await run(["run", "--cli", "codex", "--name", "pair", "--detach", ...files])
      assert.equal(start.code, 0)
      const first = (await run(["wait", "pair"])).result
      await run(["send", "--id", "pair", "--mode", "next", ...files])
      const second = (await run(["wait", "pair"])).result
      assert.ok(first.includes("Shared\n\nIndividual") && second.includes("Shared\n\nIndividual"))
      const missing = await run(["send", "--id", "pair", "--mode", "now", "--prompt-file", "missing", ...files])
      assert.match(missing.error, /missing/)
    }))

  it("send returns one receipt per target despite missing and failed workers", () =>
    withHome(async ({ run, worker }) => {
      await worker("idle", "FIRST")
      await run(["wait", "idle"])
      await worker("busy", "[[HOLD:10000]] SECOND")
      const reply = await run(["send", "--id", "missing", "--id", "busy", "--id", "idle", "--mode", "now", "--prompt", "NEWS"])
      assert.equal(reply.code, 1)
      assert.deepEqual(reply.results.map((r) => [r.id, r.status]),
        [["missing", "error"], ["busy", "accepted"], ["idle", "resumed"]])
      assert.match(reply.results[0].error, /Unknown job/)
      for (const name of ["busy", "idle"]) assert.match((await run(["wait", name])).result, /NEWS/)
      const both = await run(["send", "--id", "busy", "--id", "idle", "--mode", "next", "--prompt", "MORE"])
      assert.equal(both.code, 0)
      assert.ok(both.results.every((r) => r.status === "resumed"))
    }))

  it("Codex defaults yield to explicit flags and send keeps a worker's saved settings", () =>
    withHome(async ({ run, worker, fake }) => {
      assert.equal((await run(["config", "set", "codex.fast", "true"])).value, true)
      assert.equal((await run(["config", "set", "codex.effort", "high"])).value, "high")
      assert.equal((await run(["config", "get", "codex.fast"])).value, true)
      await worker("defaults", "ONE")
      await run(["wait", "defaults"])
      await worker("explicit", "TWO", "--no-fast", "--effort", "medium")
      await run(["wait", "explicit"])
      await run(["config", "set", "codex.fast", "false"])
      await run(["config", "set", "codex.effort", "low"])
      for (const extra of [[], ["--no-fast", "--effort", "max"], []]) {
        await run(["send", "--id", "defaults", "--mode", "next", "--prompt", "MORE", ...extra])
        await run(["wait", "defaults"])
      }
      await worker("new", "LAST")
      await run(["wait", "new"])
      const settings = [...fake().matchAll(/turn effort=(\w+) .*tier=(\w+)/g)].map((m) => m.slice(1))
      assert.deepEqual(settings, [
        ["high", "priority"], ["medium", "default"], ["high", "priority"],
        ["max", "default"], ["max", "default"], ["low", "default"],
      ])
    }))

  it("config rejects invalid speed and clears defaults with null", () =>
    withHome(async ({ run }) => {
      assert.match((await run(["config", "set", "codex.fast", "yes"])).error, /true or false/)
      await run(["config", "set", "codex.fast", "false"])
      assert.equal((await run(["config", "set", "codex.fast", "null"])).value, null)
      assert.equal((await run(["config", "get", "codex.fast"])).value, null)
    }))

  it("reports collects timestamped reports across names and earlier jobs since a cutoff", () =>
    withHome(async ({ run, env, cwd }) => {
      const since = "2026-01-01T04:00:00+02:00"
      for (const [i, name] of ["one", "two", "one", "other"].entries()) {
        const id = "run-" + i
        const at = new Date(Date.parse(since) + i * 1000).toISOString()
        recordJob({ id, name, cwd, status: "success", cli: "codex", createdAt: at }, env)
        appendEvent(id, { at: "2025-12-01T00:00:00Z", type: "report", text: "before" }, env)
        appendEvent(id, { at, type: "report", text: "item " + i }, env)
        appendEvent(id, { at, type: "turn", text: "not a report" }, env)
      }
      const rows = await run(["reports", "one", "tw*", "--since", since])
      assert.deepEqual(rows.reports.map((r) => [r.name, r.jobId, r.text]), [
        ["one", "run-0", "item 0"], ["two", "run-1", "item 1"], ["one", "run-2", "item 2"],
      ])
      assert.match((await run(["reports", "*", "--since", "no"])).error, /--since/)
    }))

  it("watch --until matches a fresh report from the right worker without moving watch", () =>
    withHome(async ({ run, env, cwd }) => {
      const since = "2026-01-01T00:00:00Z"
      for (const id of ["one", "two"]) {
        recordJob({ id, name: id, cwd, status: "running", cli: "codex", pid: process.pid }, env)
        appendEvent(id, { at: since, type: "report", text: "old 封口 0" }, env)
      }
      const args = ["watch", "one", "--until", "封口 \\d+", "--timeout", "6000"]
      const first = run(args, { open: true })
      await sleep(700)
      appendEvent("two", { type: "report", text: "another 封口 1" }, env)
      appendEvent("one", { type: "turn", text: "turn 封口 2" }, env)
      appendEvent("one", { type: "report", text: "unrelated" }, env)
      appendEvent("one", { type: "report", text: "new 封口 3" }, env)
      const result = await first.done
      for (const id of ["one", "two"]) recordJob({ id, name: id, cwd, status: "success" }, env)
      assert.equal(result.out.trim(), "[one] report: new 封口 3")
      assert.equal((await run([...args, "--since", since], { open: true }).done).out.trim(), "[one] report: old 封口 0")
      assert.equal(fs.existsSync(path.join(env.CLI_DELEGATE_HOME, "watch")), false)
      assert.match((await run(["watch", "one", "--until", "["])).error, /--until/)
    }))

  it("status --running prints one line per live worker", () =>
    withHome(async ({ run, env, cwd }) => {
      const createdAt = new Date(Date.now() - 180000).toISOString()
      for (const name of ["active", "done", "lost"]) {
        recordJob({ id: name, name, cwd, createdAt, status: name === "done" ? "success" : "running" }, env)
      }
      writePulse("active", { pid: process.pid, activityAt: Date.now() - 9000, said: "one\ntwo" }, env)
      const rows = await run(["status", "--running"], { open: true }).done
      recordJob({ id: "active", name: "active", cwd, status: "success" }, env)
      assert.match(rows.out.trim(), /^active\s+3 min\s+quiet \d+s\s+one two$/)
    }))

  it("watch batches from startup, filters per cursor and clips by code point with a full-text path", () =>
    withHome(async ({ run, env, cwd }) => {
      const job = { name: "batch", id: "run-batch", cli: "codex", pid: process.pid, cwd, status: "running" }
      recordJob(job, env)
      appendEvent(job.id, { type: "started", cli: "codex" }, env)
      appendEvent(job.id, { type: "report", text: "好😀abc" }, env)
      const start = Date.now()
      const args = ["watch", "--once", "batch", "--min-ms", "1800", "--events", "report", "--max-chars", "2"]
      const watcher = run(args, { open: true })
      await sleep(700)
      const early = watcher.text()
      appendEvent(job.id, { type: "report", text: "OK" }, env)
      const result = await watcher.done
      const elapsed = Date.now() - start
      const all = await run(["watch", "--once", "batch", "--min-ms", "1"], { open: true }).done
      recordJob({ ...job, status: "success" }, env)
      assert.equal(early, "")
      assert.ok(elapsed >= 1800)
      assert.match(result.out, /report: 好😀….*3 more.*show run-batch[\s\S]*report: OK/)
      assert.doesNotMatch(result.out, /started|abc|�/)
      assert.match(all.out, /started: codex[\s\S]*好😀abc/)
    }))

  for (const kind of ["question", "lost", "error"]) {
    it("watch wakes immediately on " + kind, { timeout: 12000 }, () =>
      withHome(async ({ run, cwd, env }) => {
        const job = { name: "wake", id: "run-wake", cli: "codex", cwd, status: "running",
          pid: kind === "lost" ? null : process.pid }
        recordJob(job, env)
        if (kind === "question") await run(["report", "--id", "wake", "--question", "--prompt", "Which?"])
        if (kind === "error") appendEvent(job.id, { type: "finished", status: "error", error: "bad news" }, env)
        const watcher = run(["watch", "wake", "--once", "--min-ms", "30000", "--events", kind], { open: true })
        const timer = setTimeout(() => watcher.kill(), 6000)
        const reply = await watcher.done
        clearTimeout(timer)
        recordJob({ ...job, status: "success" }, env)
        assert.equal(reply.code, 0, reply.out)
        assert.match(reply.out, { question: /question: Which\?/, lost: /lost:/, error: /finished \(error.*bad news/ }[kind])
        if (kind === "question") assert.equal((await run(["show", "wake"])).reports[0].question, true)
      }))
  }

  it("long reports remain available past the old event limit", () =>
    withHome(async ({ run, cwd, env }) => {
      const text = "a".repeat(19999) + "😀END"
      recordJob({ id: "run-long", name: "long", cwd, status: "success" }, env)
      fs.writeFileSync(path.join(cwd, "full"), text)
      await run(["report", "--id", "long", "--prompt-file", "full"])
      const report = (await run(["show", "long"])).reports[0]
      assert.ok(report.text.endsWith("😀END"))
    }))

  it("a restarted batch keeps unsent reports and wakes early when a question follows", { timeout: 15000 }, () =>
    withHome(async ({ run, env, cwd, home }) => {
      const job = { name: "bundle", id: "run-bundle", cli: "codex", cwd, pid: process.pid, status: "running" }
      recordJob(job, env)
      appendEvent(job.id, { type: "report", text: "progress" }, env)
      const args = ["watch", "--once", "bundle", "--min-ms", "30000"]
      const first = run(args, { open: true })
      await until("watch cursor", () => fs.existsSync(path.join(home, "watch")))
      await sleep(200)
      await first.kill()
      const next = run(args, { open: true })
      await sleep(500)
      await run(["report", "--id", "bundle", "--question", "--prompt", "Choose?"])
      const timer = setTimeout(() => next.kill(), 6000)
      const reply = await next.done
      clearTimeout(timer)
      recordJob({ ...job, status: "success" }, env)
      assert.equal(reply.code, 0)
      assert.match(reply.out, /report: progress[\s\S]*question: Choose\?/)
    }))

  it("quota shows only the newest Codex limits per home without login files", () =>
    withHome(async ({ env, home, run }) => {
      const directory = path.join(home, "second")
      await run(["config", "set", "codex.accounts.second", directory])
      await run(["config", "set", "codex.accounts.unused", path.join(home, "unused")])
      const at = "2026-03-14T04:00:00.000Z"
      const previous = "2026-03-13T04:00:00.000Z"
      const primary = { used_percent: 22.5, window_minutes: 300, resets_at: 1800000000, extra: "PRIVATE" }
      const sample = (timestamp, limits) => JSON.stringify({ timestamp, type: "event_msg",
        payload: { type: "token_count", rate_limits: { ...limits, plan_type: "PRIVATE" }, info: "PRIVATE" } })
      function write(folder, key, lines) {
        const day = path.join(folder, "sessions", "2026", "03", "14")
        fs.mkdirSync(day, { recursive: true })
        fs.writeFileSync(path.join(day, "rollout-" + key + ".jsonl"), lines.join("\n") + "\n")
      }
      write(env.CODEX_HOME, "older", [sample(previous, { primary }), sample(at, { primary,
        secondary: { used_percent: 0, resets_at: null } }), "a".repeat(65500), "{unfinished"])
      write(env.CODEX_HOME, "recent", [sample(previous, { primary: { used_percent: 99 } }),
        sample(at, { primary: { used_percent: "PRIVATE" } })])
      write(directory, "second", [sample(previous, { primary: { used_percent: 70 } }),
        JSON.stringify({ type: "response_item", timestamp: at, payload: { rate_limits: { primary } } })])
      // Fail on even a login existence check, a child CLI, or an outbound connection.
      const guard = path.join(home, "offline.cjs")
      fs.writeFileSync(guard, `const fs = require("node:fs")
        for (const key of ["existsSync", "statSync", "openSync", "readFileSync"]) {
          const original = fs[key]
          fs[key] = (file, ...rest) => {
            if (String(file).endsWith("auth.json")) process.exit(42)
            return original(file, ...rest)
          }
        }
        require("node:net").Socket.prototype.connect = () => process.exit(43)
        require("node:child_process").ChildProcess.prototype.spawn = () => process.exit(44)`)
      env.NODE_OPTIONS = `--require "${guard.replaceAll("\\", "/")}"`
      const result = await run(["quota"])
      assert.equal(result.code, 0)
      assert.deepEqual(result.accounts, [
        { account: null, at, primary: { usedPercent: 22.5, windowMinutes: 300, resetsAt: "2027-01-15T08:00:00.000Z" },
          secondary: { usedPercent: 0, windowMinutes: null, resetsAt: null } },
        { account: "second", at: previous, primary: { usedPercent: 70, windowMinutes: null, resetsAt: null }, secondary: null },
        { account: "unused", at: null, primary: null, secondary: null },
      ])
      assert.ok(!JSON.stringify(result).includes("PRIVATE"))
      assert.ok(!JSON.stringify(result).includes(JSON.stringify(home).slice(1, -1)))
    }))

  it("send delivers once per job and returns a receipt for every spelling", () =>
    withHome(async ({ worker, run, fake }) => {
      const job = await worker("Alpha", "[[HOLD:12000]] START")
      await until("first turn", () => fake().includes("holding"))
      const targets = ["Alpha", "missing", "Alpha", "ALPHA", job.jobId]
      const sent = await run(["send", ...targets.flatMap((id) => ["--id", id]), "--mode", "now", "--prompt", "NEWS"])
      assert.deepEqual(sent.results.map((r) => r.id), targets)
      assert.equal(sent.results[1].status, "error")
      const delivered = sent.results.filter((row) => row.status === "accepted")
      assert.equal(delivered.length, 4)
      assert.equal(new Set(delivered.map((row) => row.messageId)).size, 1)
      const final = await run(["wait", "Alpha"])
      assert.equal(final.messages.length, 1)
      assert.equal(final.result.split("NEWS").length, 2)
    }))

  it("send resumes an idle worker only once for name and job ID aliases", () =>
    withHome(async ({ worker, run, fake }) => {
      const first = await worker("idle", "FIRST")
      await run(["wait", "idle"])
      const sent = await run(["send", "--id", first.jobId, "--id", "IDLE", "--mode", "next", "--prompt", "NEXT"])
      assert.deepEqual(sent.results.map((row) => row.status), ["resumed", "resumed"])
      assert.equal(sent.results[0].jobId, sent.results[1].jobId)
      await run(["wait", "idle"])
      assert.equal(fake().split("turn effort=").length - 1, 2)
    }))

  it("a filtered watch wakes immediately on a real partial/124 timeout and reports it once", { timeout: 20000 }, () =>
    withHome(async ({ home, worker, run }) => {
      const args = ["watch", "--once", "timed", "--min-ms", "30000", "--events", "report,question,error,lost"]
      const first = run(args, { open: true })
      await until("watch cursor", () => fs.existsSync(path.join(home, "watch")))
      await worker("timed", "[[HOLD:15000]] slow", "--timeout", "1500")
      const final = await run(["wait", "timed"])
      assert.equal(final.status, "partial")
      assert.equal(final.exitCode, 124)
      const timer = setTimeout(() => first.kill(), 5000)
      const result = await first.done
      clearTimeout(timer)
      assert.equal(result.code, 0)
      assert.match(result.out, /\[timed\] finished \(partial, .*timeout/)
      await run(["report", "--id", "timed", "--question", "--prompt", "Retry?"])
      const second = run(args, { open: true })
      const guard = setTimeout(() => second.kill(), 5000)
      const next = await second.done
      clearTimeout(guard)
      assert.equal(next.out.trim(), "[timed] question: Retry?")
    }))

  it("error watches catch partial turns but skip requested interruptions and stops", () =>
    withHome(async ({ env, home, run, cwd }) => {
      const first = run(["watch", "--once", "check", "--min-ms", "30000", "--events", "error"], { open: true })
      await until("watch cursor", () => fs.existsSync(path.join(home, "watch")))
      const id = "run-check"
      recordJob({ id, name: "check", cli: "codex", cwd, status: "stopped" }, env)
      appendEvent(id, { type: "turn", status: "interrupted", text: "cancelled" }, env)
      appendEvent(id, { type: "turn", status: "partial", text: "timed out" }, env)
      appendEvent(id, { type: "finished", status: "stopped" }, env)
      const timer = setTimeout(() => first.kill(), 5000)
      const result = await first.done
      clearTimeout(timer)
      assert.equal(result.out.trim(), "[check] answered, goes on (partial): timed out")
    }))

  it("relative account directories in config resolve beside the file for detached runs and send", () =>
    withHome(async ({ home, run, worker, fake }) => {
      const folder = path.join(home, "accounts", "second")
      fs.mkdirSync(folder, { recursive: true })
      fs.writeFileSync(path.join(folder, "auth.json"), "{}")
      fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
        codex: { accounts: { second: "./accounts/second" } },
      }))
      const start = await worker("relative", "FIRST", "--account", "second")
      assert.equal(start.status, "started", start.error)
      await run(["wait", "relative"])
      assert.equal((await run(["config", "get", "codex.accounts.second"])).value, folder)
      await run(["config", "set", "codex.effort", "high"])
      const again = await run(["send", "--id", "relative", "--mode", "next", "--prompt", "SECOND"])
      assert.equal(again.status, "resumed")
      await run(["wait", "relative"])
      assert.equal(fake().split("home " + folder).length, 3)
    }))

  it("names and patterns", () => {
    assert.ok(isWorkerName("app-kept.2"))
    for (const bad of ["", "-a", "a b", "run-1", "a/b", "*"]) assert.equal(isWorkerName(bad), false, bad)
    assert.ok(matcher("app-*")({ id: "run-1", name: "App-kept" }))
    assert.equal(matcher("app-*")({ id: "run-1", name: "xapp-kept" }), false)
    assert.equal(matcher("a.b")({ id: "run-1", name: "aXb" }), false)
    assert.ok(matcher("run-1")({ id: "run-1" }))
  })
})
