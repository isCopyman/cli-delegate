import crypto from "node:crypto"
import { spawn } from "node:child_process"

import { buildInvocation, effortForCli, interpretOutput, tmpCleanup } from "./backends.mjs"
import { commitDelivery, listPending, publicDelivery } from "./inbox.mjs"
import { attachClaude, claudeLiveArgs } from "./live-claude.mjs"
import { attachCodex, codexLiveArgs } from "./live-codex.mjs"
import { attachGrok, grokLiveArgs } from "./live-grok.mjs"
import { listNativeSessions } from "./sessions.mjs"
import { killProcessTree, planSpawn, readExtendUntil, runProcess } from "./spawn.mjs"

/** Same cadence as the extend deadline poll in runProcess. */
const POLL_MS = 250

const LIVE_CLIS = new Set(["claude", "codex", "grok"])

export function usesLive(cli, options) {
  return LIVE_CLIS.has(cli) && !options.schema
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function childEnv(cli, env) {
  if (cli !== "claude") return env
  const next = { ...env }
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
 * One-shot (cursor / --schema): now is fallback-next; interrupt kills the child.
 */
function deliverMessage(message, { live, turnRunning, steer, interrupt }) {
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
      () => ({ delivery: "interrupted", queue: "urgent" }),
      (error) => {
        if (error?.code === "NO_TURN") return { delivery: "queued", queue: "later" }
        return { delivery: "failed", reason: error.message, queue: null }
      }
    )
  }
  return { delivery: "queued", queue: "later" }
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

function pushTurn(turns, trigger, status, result) {
  turns.push({
    index: turns.length,
    trigger,
    status,
    result: result == null ? "" : String(result),
  })
}

function jobStatus(turns, timedOut) {
  if (timedOut) return "partial"
  const last = turns[turns.length - 1]
  if (!last || last.status === "error") return "error"
  return "success"
}

function exitCodeFor(status, childCode) {
  if (status === "success") return 0
  if (status === "partial") return 124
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
    model,
    effort,
    settings,
    extraArgs,
    jobId,
    deadlineAt,
    extendPath,
    onSpawn,
    onSession,
  } = spec
  const mappedEffort = effortForCli(cli, effort)
  const sessionHint = cli === "claude" && !resumeId && !continueLast ? crypto.randomUUID() : null
  const args =
    cli === "claude"
      ? claudeLiveArgs({
          resumeId,
          continueLast,
          sessionId: sessionHint,
          settings,
          write,
          model,
          effort: mappedEffort,
          extraArgs,
        })
      : cli === "codex"
        ? codexLiveArgs({ extraArgs })
        : grokLiveArgs({ write, model, effort: mappedEffort, extraArgs })

  const childEnvVars = childEnv(cli, env)
  let stderr = ""
  let child
  try {
    child = spawnChild(binary, args, { cwd, env: childEnvVars })
  } catch (error) {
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
  child.stderr?.setEncoding("utf8")
  child.stderr?.on("data", (chunk) => {
    if (stderr.length < 8000) stderr += chunk
  })
  if (typeof onSpawn === "function") {
    try {
      onSpawn(child.pid)
    } catch {
      // bookkeeping must not kill the child
    }
  }

  const driver =
    cli === "claude"
      ? attachClaude(child, { sessionId: resumeId || sessionHint })
      : cli === "codex"
        ? attachCodex(child, { write, cwd, model, effort: mappedEffort, resumeId })
        : attachGrok(child, { write, cwd, resumeId })

  const exited = new Promise((resolve) => {
    child.on("error", () => resolve(127))
    child.on("close", (code) => resolve(code ?? 1))
  })

  const turns = []
  const messages = []
  const later = []
  const urgent = []
  let current = null
  let currentTrigger = "initial"
  let generation = 0
  let timedOut = false
  let failedOpen = null

  function refreshDeadline() {
    const until = readExtendUntil(extendPath)
    if (until && until > deadline) return until
    return deadline
  }
  let deadline = deadlineAt

  function arm(text, trigger) {
    const token = ++generation
    currentTrigger = trigger
    const turnPromise = driver.startTurn(text).then(
      (turn) => {
        if (token !== generation) return null
        pushTurn(turns, trigger, timedOut ? "partial" : turn.status, turn.result)
        return turn
      },
      (error) => {
        if (token !== generation) return null
        pushTurn(turns, trigger, timedOut ? "partial" : "error", "")
        failedOpen = failedOpen || error
        return null
      }
    )
    const tracked = turnPromise.finally(() => {
      if (current === tracked) current = null
    })
    current = tracked
    return tracked
  }

  try {
    await driver.open()
  } catch (error) {
    failedOpen = error
  }
  if (typeof onSession === "function" && driver.sessionId) {
    try {
      onSession(driver.sessionId)
    } catch {
      // ignore
    }
  }

  if (!failedOpen) arm(prompt, "initial")

  while (!failedOpen) {
    deadline = refreshDeadline()
    if (Date.now() >= deadline) {
      timedOut = true
      if (current) {
        const trigger = currentTrigger
        const before = turns.length
        try {
          await driver.interrupt()
        } catch {
          // already finished, or the protocol has nothing to cancel
        }
        await Promise.race([current, sleep(2000)])
        if (turns.length === before) {
          generation += 1
          current = null
          pushTurn(turns, trigger, "partial", "")
        }
      }
      break
    }

    const accepted = await takeInbox(jobId, env, {
      live: true,
      turnRunning: Boolean(current),
      steer: (text) => driver.steer(text),
      interrupt: () => driver.interrupt(),
    })
    let killed = false
    for (const item of accepted) {
      messages.push(publicDelivery(item.record))
      if (item.outcome.queue === "urgent") urgent.push(item.message)
      else if (item.outcome.queue === "later") later.push(item.message)
      if (item.outcome.kill) killed = true
    }
    if (killed) break

    if (!current && (urgent.length || later.length)) {
      const message = urgent.shift() || later.shift()
      arm(message.prompt, message.messageId)
      continue
    }
    if (!current && urgent.length === 0 && later.length === 0 && listPending(jobId, env).length === 0) {
      break
    }
    const waiters = [sleep(POLL_MS)]
    if (current) waiters.push(current.then(() => {}, () => {}))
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

  const status = failedOpen && !turns.length ? "error" : jobStatus(turns, timedOut)
  const result = last?.result || ""
  return {
    status,
    exitCode: exitCodeFor(status, closed),
    result,
    sessionId: driver.sessionId || sessionHint || null,
    turns,
    messages,
    error:
      status === "success"
        ? undefined
        : timedOut
          ? "timeout"
          : (failedOpen && failedOpen.message) || stderr.trim() || "live run failed",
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
  } = spec

  const turns = []
  const messages = []
  const later = []
  const urgent = []
  let sessionId = null
  let timedOut = false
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
    let killForInterrupt = false
    let spawned
    try {
      spawned = await runProcess(binary, invocation.args, {
        cwd,
        env,
        input: invocation.input,
        extendPath,
        deadlineAt: deadline,
        onSpawn,
        onTick() {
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
    if (killForInterrupt) pushTurn(turns, trigger, "interrupted", interpreted.result)
    else if (spawned.exitCode === 0) pushTurn(turns, trigger, "completed", interpreted.result)
    else pushTurn(turns, trigger, "error", interpreted.result)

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
  const status = jobStatus(turns, timedOut)
  return {
    status,
    exitCode: exitCodeFor(status, lastCode),
    result: last?.result || "",
    sessionId,
    turns,
    messages,
    error: status === "success" ? undefined : timedOut ? "timeout" : lastStderr.trim() || `exit ${lastCode}`,
  }
}
