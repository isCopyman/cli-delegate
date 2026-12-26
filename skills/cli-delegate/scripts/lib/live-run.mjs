import crypto from "node:crypto"
import { spawn } from "node:child_process"

import { buildInvocation, effortForCli, interpretOutput, tmpCleanup, withCliDefaults } from "./backends.mjs"
import { commitDelivery, listPending, publicDelivery } from "./inbox.mjs"
import { attachAgy, agyLiveArgs } from "./live-agy.mjs"
import { attachClaude, claudeLiveArgs } from "./live-claude.mjs"
import { attachCodex, codexLiveArgs } from "./live-codex.mjs"
import { attachGrok, grokLiveArgs } from "./live-grok.mjs"
import { listNativeSessions } from "./sessions.mjs"
import { killProcessTree, planSpawn, readExtendUntil, runProcess } from "./spawn.mjs"
import { stopRequested } from "./workers.mjs"

/** Same cadence as the extend deadline poll in runProcess. */
const POLL_MS = 250

const LIVE_CLIS = new Set(["claude", "codex", "grok", "agy"])

export function usesLive(cli, options) {
  return LIVE_CLIS.has(cli) && !options.schema
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function childEnv(cli, env, jobId) {
  const next = { ...env, CLI_DELEGATE_JOB: jobId }
  if (cli !== "claude") return next
  // Claude refuses a nested -p session while these are set. The host gate
  // already decided nesting is allowed before we spawn.
  delete next.CLAUDECODE
  delete next.CLAUDE_CODE_ENTRYPOINT
  return next
}

function spawnChild(binary, args, { cwd, env }) {
  const planned = planSpawn(binary, args, env, { stdin: true })
  const child = spawn(planned.command, planned.args, {
    cwd,
    env,
    windowsHide: true,
    shell: planned.shell,
    windowsVerbatimArguments: planned.windowsVerbatimArguments,
    stdio: ["pipe", "pipe", "pipe"],
  })
  child.stdin?.on("error", () => {})
  return child
}

function rememberSession(interpreted, invocation, sessionId) {
  return interpreted.sessionId || invocation.assignedSessionId || sessionId || null
}

/**
 * Deliver one inbox file.
 * Live: now steers the open turn, interrupt stops it, next waits.
 * Agy has no inject: now and next both write a user line (agy queues it).
 * now's receipt stays fallback-next. interrupt kills; the runner resumes.
 * One-shot (cursor / --schema): now is fallback-next; interrupt kills the child.
 */
function deliverMessage(message, { live, turnRunning, steer, interrupt, enqueue, restartInterrupt }) {
  if ((message.mode === "now" || message.mode === "next") && enqueue) {
    try {
      enqueue(message.prompt, message.messageId)
      return {
        delivery: message.mode === "now" ? "fallback-next" : "queued",
        queue: null,
      }
    } catch (error) {
      return { delivery: "failed", reason: error.message, queue: null }
    }
  }
  if (!live && message.mode === "now") {
    return { delivery: "fallback-next", queue: "later" }
  }
  if (message.mode === "now") {
    if (!turnRunning) return { delivery: "queued", queue: "later" }
    return steer(message.prompt).then(
      () => ({ delivery: "steered", queue: null }),
      (error) => {
        if (error?.code === "NO_TURN") return { delivery: "queued", queue: "later" }
        return { delivery: "failed", reason: error.message, queue: null }
      }
    )
  }
  if (message.mode === "interrupt") {
    if (!turnRunning) return { delivery: "queued", queue: "later" }
    if (!live) return { delivery: "interrupted", queue: "urgent", kill: true }
    return interrupt().then(
      () => ({ delivery: "interrupted", queue: "urgent", restart: Boolean(restartInterrupt) }),
      (error) => {
        if (error?.code === "NO_TURN") return { delivery: "queued", queue: "later" }
        return { delivery: "failed", reason: error.message, queue: null }
      }
    )
  }
  return { delivery: "queued", queue: "later" }
}

function waitForOpen(driver, exited, remainingMs) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      finish(reject, Object.assign(new Error("timeout"), { timeout: true }))
    }, Math.max(0, remainingMs))
    function finish(fn, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    driver.open().then(
      (id) => finish(resolve, id),
      (error) => finish(reject, error)
    )
    exited.then((code) => finish(reject, new Error(`child exited (${code})`)))
  })
}

async function takeInbox(jobId, env, ctx) {
  const accepted = []
  for (const message of listPending(jobId, env)) {
    const outcome = await deliverMessage(message, ctx)
    const record = commitDelivery(jobId, message.name, outcome.delivery, outcome.reason, env)
    accepted.push({ message, outcome, record })
  }
  return accepted
}

function pushTurn(turns, trigger, status, result, error) {
  const turn = {
    index: turns.length,
    trigger,
    status,
    result: result == null ? "" : String(result),
  }
  if (error) turn.error = String(error)
  turns.push(turn)
  return turn
}

function jobStatus(turns, timedOut, stopped) {
  if (stopped) return "stopped"
  if (timedOut) return "partial"
  const last = turns[turns.length - 1]
  if (!last || last.status === "error") return "error"
  return "success"
}

function exitCodeFor(status, childCode) {
  if (status === "success") return 0
  if (status === "partial") return 124
  if (status === "stopped") return 130
  return childCode && childCode !== 0 ? childCode : 1
}

export async function runLiveJob(spec) {
  const {
    cli,
    binary,
    prompt,
    cwd,
    env,
    write,
    resumeId,
    continueLast,
    settings,
    fast,
    extraArgs,
    jobId,
    deadlineAt,
    extendPath,
    onSpawn,
    onSession,
    onActivity = () => {},
    onTurnStart = () => {},
    onTurn = () => {},
  } = spec
  const { model, effort } = withCliDefaults(cli, spec.model, spec.effort)
  const mappedEffort = effortForCli(cli, effort)
  const sessionHint = cli === "claude" && !resumeId && !continueLast ? crypto.randomUUID() : null
  const childEnvVars = childEnv(cli, env, jobId)
  const turns = []
  const messages = []
  const later = []
  const urgent = []
  const inflight = []
  let stderr = ""
  let child = null
  let driver = null
  let exited = null
  let generation = 0
  let timedOut = false
  let stopped = false
  let failedOpen = null
  let replacing = false
  let knownSession = sessionHint
  let deadline = deadlineAt

  function refreshDeadline() {
    const until = readExtendUntil(extendPath)
    if (until && until > deadline) return until
    return deadline
  }

  function argsFor(nextResumeId) {
    if (cli === "claude") {
      return claudeLiveArgs({
        resumeId: nextResumeId,
        continueLast: nextResumeId ? false : continueLast,
        sessionId: sessionHint,
        settings,
        write,
        model,
        effort: mappedEffort,
        extraArgs,
      })
    }
    if (cli === "codex") return codexLiveArgs({ extraArgs })
    if (cli === "agy") {
      return agyLiveArgs({
        resumeId: nextResumeId,
        write,
        model,
        effort: mappedEffort,
        extraArgs,
      })
    }
    return grokLiveArgs({ write, model, effort: mappedEffort, extraArgs })
  }

  function bindDriver(nextChild, nextResumeId) {
    if (cli === "claude") return attachClaude(nextChild, { sessionId: nextResumeId || sessionHint })
    if (cli === "codex") {
      return attachCodex(nextChild, { write, cwd, model, effort: mappedEffort, fast, resumeId: nextResumeId, onSay: onActivity })
    }
    if (cli === "agy") return attachAgy(nextChild)
    return attachGrok(nextChild, { write, cwd, resumeId: nextResumeId })
  }

  function watchChild(nextChild) {
    nextChild.stdout?.on("data", () => onActivity())
    nextChild.stderr?.setEncoding("utf8")
    nextChild.stderr?.on("data", (chunk) => {
      if (stderr.length < 8000) stderr += chunk
    })
    if (typeof onSpawn === "function") {
      try {
        onSpawn(nextChild.pid)
      } catch {
        // bookkeeping must not kill the child
      }
    }
    return new Promise((resolve) => {
      nextChild.on("error", () => resolve(127))
      nextChild.on("close", (code) => resolve(code ?? 1))
    })
  }

  async function boot(nextResumeId) {
    const nextChild = spawnChild(binary, argsFor(nextResumeId), { cwd, env: childEnvVars })
    child = nextChild
    exited = watchChild(child)
    driver = bindDriver(child, nextResumeId)
    deadline = refreshDeadline()
    await waitForOpen(driver, exited, deadline - Date.now())
    if (driver.sessionId) knownSession = driver.sessionId
    if (typeof onSession === "function" && driver.sessionId) {
      try {
        onSession(driver.sessionId)
      } catch {
        // ignore
      }
    }
  }

  function launch(text, trigger) {
    const token = generation
    let markDone
    const done = new Promise((resolve) => {
      markDone = resolve
    })
    const entry = { trigger, done }
    onTurnStart()
    inflight.push(entry)
    let turnPromise
    try {
      turnPromise = driver.startTurn(text)
    } catch (error) {
      inflight.splice(inflight.indexOf(entry), 1)
      markDone()
      throw error
    }
    turnPromise.then(
      (turn) => {
        const index = inflight.indexOf(entry)
        if (index >= 0) inflight.splice(index, 1)
        if (token !== generation) return
        onTurn(pushTurn(turns, trigger, timedOut ? "partial" : turn.status, turn.result, turn.error), inflight.length > 0)
      },
      (error) => {
        const index = inflight.indexOf(entry)
        if (index >= 0) inflight.splice(index, 1)
        if (token !== generation) return
        onTurn(pushTurn(turns, trigger, timedOut ? "partial" : "error", "", error.message), inflight.length > 0)
        failedOpen = failedOpen || error
      }
    ).finally(markDone)
  }

  try {
    await boot(resumeId)
  } catch (error) {
    if (!child) {
      return {
        status: "error",
        exitCode: 127,
        result: "",
        sessionId: sessionHint,
        turns: [],
        messages: [],
        error: error.message,
      }
    }
    if (error.timeout) timedOut = true
    failedOpen = error
  }

  if (!failedOpen) {
    try {
      launch(prompt, "initial")
    } catch (error) {
      failedOpen = error
    }
  }

  while (!failedOpen) {
    deadline = refreshDeadline()
    stopped = stopRequested(jobId, env)
    if (stopped || Date.now() >= deadline) {
      timedOut = !stopped
      if (inflight.length) {
        const trigger = inflight[0].trigger
        const before = turns.length
        try {
          await driver.interrupt()
        } catch {
          // already finished, or the protocol has nothing to cancel
        }
        await Promise.race([inflight[0]?.done || Promise.resolve(), sleep(2000)])
        if (turns.length === before) {
          generation += 1
          inflight.length = 0
          pushTurn(turns, trigger, stopped ? "interrupted" : "partial", "")
        }
      }
      break
    }

    const accepted = await takeInbox(jobId, env, {
      live: true,
      turnRunning: inflight.length > 0,
      steer: (text) => driver.steer(text),
      interrupt: async () => {
        await driver.interrupt()
        if (driver.restartsOnInterrupt) replacing = true
      },
      restartInterrupt: Boolean(driver.restartsOnInterrupt),
      enqueue: driver.queuesInput
        ? (text, messageId) => {
            if (replacing) {
              later.push({ prompt: text, messageId })
              return
            }
            launch(text, messageId)
          }
        : null,
    })
    let killed = false
    for (const item of accepted) {
      messages.push(publicDelivery(item.record))
      if (item.outcome.queue === "urgent") urgent.push(item.message)
      else if (item.outcome.queue === "later") later.push(item.message)
      if (item.outcome.restart) replacing = true
      if (item.outcome.kill) killed = true
    }
    if (killed) break

    if (!inflight.length && (urgent.length || later.length)) {
      const message = urgent.shift() || later.shift()
      if (replacing) {
        replacing = false
        if (driver.sessionId) knownSession = driver.sessionId
        try {
          await boot(knownSession)
        } catch (error) {
          if (error.timeout) timedOut = true
          failedOpen = error
          pushTurn(turns, message.messageId, timedOut ? "partial" : "error", "")
          break
        }
      }
      try {
        launch(message.prompt, message.messageId)
      } catch (error) {
        failedOpen = error
        pushTurn(turns, message.messageId, "error", "")
        break
      }
      continue
    }
    if (!inflight.length && urgent.length === 0 && later.length === 0 && listPending(jobId, env).length === 0) {
      break
    }
    const head = inflight[0]
    const waiters = [sleep(POLL_MS)]
    if (head) waiters.push(head.done.then(() => {}, () => {}))
    await Promise.race(waiters)
  }

  try {
    child.stdin?.end()
  } catch {
    // already closed
  }
  const closed = await Promise.race([exited, sleep(1500).then(() => null)])
  if (closed == null && child.pid) killProcessTree(child.pid)

  const last = turns[turns.length - 1]
  if (timedOut && !turns.length) pushTurn(turns, "initial", "partial", "")

  const status = failedOpen && !turns.length ? "error" : jobStatus(turns, timedOut, stopped)
  const result = last?.result || ""
  return {
    status,
    exitCode: exitCodeFor(status, closed),
    result,
    sessionId: driver.sessionId || knownSession || null,
    turns,
    messages,
    error:
      status === "success"
        ? undefined
        : stopped
          ? "stopped"
          : timedOut
            ? "timeout"
            : (failedOpen && failedOpen.message) || last?.error || stderr.trim() || "live run failed",
  }
}

export async function runOneshotJob(spec) {
  const {
    cli,
    binary,
    prompt,
    cwd,
    env,
    write,
    readOnly,
    resumeId,
    continueLast,
    model,
    effort,
    settings,
    extraArgs,
    schema,
    jobId,
    deadlineAt,
    extendPath,
    onSpawn,
    onSession,
    onTurnStart = () => {},
    onTurn = () => {},
  } = spec

  const turns = []
  const messages = []
  const later = []
  const urgent = []
  let sessionId = null
  let timedOut = false
  let stopped = false
  let nextPrompt = prompt
  let nextTrigger = "initial"
  let nextResume = resumeId || null
  let nextContinue = Boolean(continueLast) && !nextResume
  let lastCode = 0
  let lastStderr = ""
  let deadline = deadlineAt

  while (nextPrompt != null) {
    const extended = readExtendUntil(extendPath)
    if (extended && extended > deadline) deadline = extended
    if (Date.now() >= deadline) {
      timedOut = true
      if (!turns.length) pushTurn(turns, nextTrigger, "partial", "")
      break
    }

    let invocation
    try {
      invocation = buildInvocation(cli, {
        prompt: nextPrompt,
        cwd,
        write,
        readOnly,
        resumeId: nextResume,
        continueLast: nextContinue,
        model,
        effort,
        settings,
        extraArgs,
        schema,
      })
    } catch (error) {
      pushTurn(turns, nextTrigger, "error", "")
      lastStderr = error.message
      lastCode = 1
      break
    }
    const trigger = nextTrigger
    onTurnStart()
    let killForInterrupt = false
    let spawned
    try {
      spawned = await runProcess(binary, invocation.args, {
        cwd,
        env: childEnv(null, env, jobId),
        input: invocation.input,
        extendPath,
        deadlineAt: deadline,
        onSpawn,
        onTick() {
          if (stopRequested(jobId, env)) {
            stopped = true
            return "kill"
          }
          let kill = false
          for (const message of listPending(jobId, env)) {
            const outcome =
              message.mode === "now"
                ? { delivery: "fallback-next", queue: "later" }
                : message.mode === "interrupt"
                  ? { delivery: "interrupted", queue: "urgent", kill: true }
                  : { delivery: "queued", queue: "later" }
            const record = commitDelivery(jobId, message.name, outcome.delivery, null, env)
            messages.push(publicDelivery(record))
            if (outcome.queue === "urgent") urgent.push(message)
            else later.push(message)
            if (outcome.kill) kill = true
          }
          if (kill) {
            killForInterrupt = true
            return "kill"
          }
          return null
        },
      })
    } finally {
      tmpCleanup(invocation.promptFile, invocation.lastMessageFile)
    }

    lastCode = spawned.exitCode
    lastStderr = spawned.stderr || ""
    const interpreted = interpretOutput(
      cli,
      spawned.stdout,
      spawned.stderr,
      invocation.assignedSessionId,
      ""
    )
    sessionId = rememberSession(interpreted, invocation, sessionId)
    if (!sessionId) {
      const newest = listNativeSessions(cli, cwd, { limit: 1 }, env)[0]
      if (newest?.id) sessionId = newest.id
    }
    if (sessionId && typeof onSession === "function") {
      try {
        onSession(sessionId)
      } catch {
        // ignore
      }
    }

    if (spawned.exitCode === 124) {
      timedOut = true
      pushTurn(turns, trigger, "partial", interpreted.result)
      break
    }
    const ended = killForInterrupt || stopped
      ? "interrupted"
      : spawned.exitCode === 0 && !interpreted.failed ? "completed" : "error"
    onTurn(pushTurn(turns, trigger, ended, interpreted.result), false)
    if (stopped) break

    const idle = await takeInbox(jobId, env, {
      live: false,
      turnRunning: false,
      steer: async () => {},
      interrupt: async () => {},
    })
    for (const item of idle) {
      messages.push(publicDelivery(item.record))
      if (item.outcome.queue === "urgent") urgent.push(item.message)
      else if (item.outcome.queue === "later") later.push(item.message)
    }

    const message = urgent.shift() || later.shift()
    if (!message) break
    nextPrompt = message.prompt
    nextTrigger = message.messageId
    nextResume = sessionId
    nextContinue = false
  }

  const last = turns[turns.length - 1]
  const status = jobStatus(turns, timedOut, stopped)
  return {
    status,
    exitCode: exitCodeFor(status, lastCode),
    result: last?.result || "",
    sessionId,
    turns,
    messages,
    error:
      status === "success" ? undefined
        : stopped ? "stopped"
          : timedOut ? "timeout"
            : lastStderr.trim() || `exit ${lastCode}`,
  }
}
