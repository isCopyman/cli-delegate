import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import {
  buildInvocation,
  cursorModelWithEffort,
  effortForCli,
  interpretOutput,
  nestedHostBlocked,
  normalizeCli,
  tmpCleanup,
} from "../skills/cli-delegate/scripts/lib/backends.mjs"
import {
  encodeClaudeProjectDir,
  encodeCursorProjectDir,
} from "../skills/cli-delegate/scripts/lib/sessions.mjs"
import { extractResultText, extractSessionId } from "../skills/cli-delegate/scripts/lib/parse.mjs"

test("normalizeCli aliases", () => {
  assert.equal(normalizeCli("cursor-agent"), "cursor")
  assert.equal(normalizeCli("CLAUDE"), "claude")
  assert.equal(normalizeCli("antigravity"), "agy")
  assert.equal(normalizeCli("AGY"), "agy")
  assert.equal(normalizeCli("nope"), null)
})

test("nested host block", () => {
  assert.equal(nestedHostBlocked("claude", {}, { CLAUDECODE: "1" }), true)
  assert.equal(
    nestedHostBlocked("claude", { settings: "C:/tmp/settings.json" }, { CLAUDECODE: "1" }),
    false
  )
  assert.equal(nestedHostBlocked("grok", {}, { CLAUDECODE: "1" }), false)
  assert.equal(nestedHostBlocked("claude", { allowNested: true }, { CLAUDECODE: "1" }), false)
  assert.equal(
    nestedHostBlocked("grok", {}, { GROK_SESSION_ID: "sess-1", GROK_AGENT: "1" }),
    true
  )
  assert.equal(nestedHostBlocked("cursor", {}, { GROK_SESSION_ID: "sess-1" }), false)
  assert.equal(
    nestedHostBlocked("grok", { allowNested: true }, { GROK_SESSION_ID: "sess-1" }),
    false
  )
})

test("grok args include resume and prompt file", () => {
  const inv = buildInvocation("grok", {
    prompt: "fix the test",
    cwd: process.cwd(),
    resumeId: "abc-123",
    write: true,
  })
  try {
    assert.ok(inv.args.includes("-r"))
    assert.equal(inv.args[inv.args.indexOf("-r") + 1], "abc-123")
    assert.ok(inv.args.includes("--prompt-file"))
    assert.ok(inv.args.includes("--always-approve"))
  } finally {
    tmpCleanup(inv.promptFile)
  }
})

test("claude third-party settings and session id", () => {
  const inv = buildInvocation("claude", {
    prompt: "review src",
    cwd: process.cwd(),
    settings: "D:/tmp/settings-cpa.json",
    readOnly: true,
  })
  assert.ok(inv.args.includes("--settings"))
  assert.ok(inv.args.includes("--bare"))
  assert.ok(inv.args.includes("--session-id") || inv.args.includes("-c") || inv.args.includes("-r"))
  assert.ok(inv.args.includes("--permission-mode"))
})

test("cursor resume flag", () => {
  const inv = buildInvocation("cursor", {
    prompt: "keep going",
    cwd: process.cwd(),
    resumeId: "chat_1",
    write: true,
  })
  assert.ok(inv.args.includes("--resume"))
  assert.equal(inv.args[inv.args.indexOf("--resume") + 1], "chat_1")
  assert.ok(inv.args.includes("--force"))
  assert.equal(inv.input, "keep going")
  assert.equal(inv.args.includes("keep going"), false)
})

test("codex exec resume --last", () => {
  const inv = buildInvocation("codex", {
    prompt: "next step",
    cwd: process.cwd(),
    continueLast: true,
    write: true,
  })
  try {
    assert.ok(inv.args.includes("exec"))
    assert.ok(inv.args.includes("resume"))
    assert.ok(inv.args.includes("--last"))
    assert.ok(inv.args.includes("--json"))
    assert.equal(inv.args.includes("-o"), false)
  } finally {
    tmpCleanup(inv.lastMessageFile)
  }
})

test("codex write bypasses sandbox, read-only stays sandboxed", () => {
  const writeInv = buildInvocation("codex", {
    prompt: "commit the fix",
    cwd: process.cwd(),
    write: true,
  })
  try {
    assert.ok(writeInv.args.includes("--dangerously-bypass-approvals-and-sandbox"))
    assert.equal(writeInv.args.includes("workspace-write"), false)
    assert.equal(writeInv.args.includes("danger-full-access"), false)
  } finally {
    tmpCleanup(writeInv.lastMessageFile)
  }

  const readInv = buildInvocation("codex", {
    prompt: "review only",
    cwd: process.cwd(),
    readOnly: true,
  })
  try {
    assert.equal(readInv.args[readInv.args.indexOf("--sandbox") + 1], "read-only")
    assert.equal(readInv.args.includes("--dangerously-bypass-approvals-and-sandbox"), false)
  } finally {
    tmpCleanup(readInv.lastMessageFile)
  }
})

test("agy print mode: flags first, prompt last, Neon by default", () => {
  const inv = buildInvocation("agy", {
    prompt: "say ok",
    cwd: process.cwd(),
    write: true,
  })
  assert.equal(inv.args[0], "--output-format")
  assert.equal(inv.args[1], "json")
  assert.equal(inv.args.at(-2), "-p")
  assert.equal(inv.args.at(-1), "say ok")
  assert.equal(inv.input, null)
  assert.equal(inv.args[inv.args.indexOf("--model") + 1], "gemini-4-neon-high")
  assert.ok(inv.args.includes("--dangerously-skip-permissions"))
  assert.equal(inv.args.includes("--mode"), false)
  assert.equal(inv.args.includes("stream-json"), false)
})

test("agy read-only plans; resume and --last map to -r and -c", () => {
  const readInv = buildInvocation("agy", {
    prompt: "review",
    cwd: process.cwd(),
    readOnly: true,
    model: "gemini-4-carbon-high",
    effort: "max",
  })
  assert.equal(readInv.args[readInv.args.indexOf("--mode") + 1], "plan")
  // Plan mode alone auto-denies reading outside the workspace (no reply).
  const allow = JSON.parse(readInv.args[readInv.args.indexOf("--settings") + 1]).permissions.allow
  assert.ok(allow.includes("read_file(*)"))
  assert.equal(readInv.args.includes("--dangerously-skip-permissions"), false)
  assert.equal(readInv.args[readInv.args.indexOf("--model") + 1], "gemini-4-carbon-high")
  assert.equal(readInv.args[readInv.args.indexOf("--effort") + 1], "max")

  const resumeInv = buildInvocation("agy", {
    prompt: "keep going",
    cwd: process.cwd(),
    resumeId: "conv-7",
    write: true,
  })
  assert.equal(resumeInv.args[resumeInv.args.indexOf("-r") + 1], "conv-7")
  assert.equal(resumeInv.assignedSessionId, null)

  const lastInv = buildInvocation("agy", {
    prompt: "keep going",
    cwd: process.cwd(),
    continueLast: true,
    write: true,
  })
  assert.ok(lastInv.args.includes("-c"))
  assert.equal(lastInv.args.includes("-r"), false)
})

test("agy json gives the reply and the conversation id", () => {
  // Measured 2026-11-29 with agy 1.5.20, `-p --output-format json`.
  const stdout = JSON.stringify({
    conversation_id: "00000000-0000-4000-8000-000000000002",
    status: "SUCCESS",
    response: "OK\n",
    duration_seconds: 100.35,
    num_turns: 3,
    usage: { input_tokens: 29343, output_tokens: 916, total_tokens: 30259 },
  })
  const interpreted = interpretOutput("agy", stdout, "", null)
  assert.equal(interpreted.sessionId, "00000000-0000-4000-8000-000000000002")
  assert.equal(interpreted.result, "OK")
})

test("agy auto-denied tool is an error, not an empty success", () => {
  // Measured 2026-12-05: plan mode, headless, a read outside the workspace.
  const stdout = JSON.stringify({
    conversation_id: "00000000-0000-4000-8000-000000000003",
    status: "SUCCESS",
    response: "",
    num_turns: 1,
    denied_actions: [{ action: "read_file", display_name: "ReadFile" }],
  })
  const interpreted = interpretOutput("agy", stdout, "", null)
  assert.equal(interpreted.failed, true)
  assert.match(interpreted.result, /denied read_file/)
  // A reply that came through despite a denial is still the reply.
  const answered = interpretOutput("agy", JSON.stringify({ status: "SUCCESS", response: "ok", denied_actions: [{ action: "read_file" }] }), "", null)
  assert.equal(answered.failed, undefined)
  assert.equal(answered.result, "ok")
})

test("agy without a json envelope falls back to stdout text", () => {
  const interpreted = interpretOutput("agy", "OK\n", "booting agy\n", null)
  assert.equal(interpreted.sessionId, null)
  assert.equal(interpreted.result, "OK")
})

test("effort maps per cli", () => {
  assert.equal(effortForCli("grok", "xhigh"), "high")
  assert.equal(effortForCli("claude", "xhigh"), "xhigh")
  for (const level of ["max", "ultra", "persistent"]) assert.equal(effortForCli("codex", level), level)
  assert.equal(effortForCli("codex", "ultracode"), "ultra")
  assert.equal(effortForCli("cursor", "high"), "high")
  assert.equal(effortForCli("agy", "max"), "max")
  assert.equal(effortForCli("agy", "ultracode"), "max")
})

test("cursor model absorbs effort brackets", () => {
  assert.equal(cursorModelWithEffort("composer", "high"), "composer[effort=high]")
  assert.equal(
    cursorModelWithEffort("claude-opus-4-8[context=1m,effort=low]", "high"),
    "claude-opus-4-8[context=1m,effort=high]"
  )
  assert.equal(cursorModelWithEffort(null, "high"), null)
  assert.equal(cursorModelWithEffort("auto", "high"), "auto")
  assert.equal(cursorModelWithEffort("composer", null), "composer")
})

test("grok/claude/cursor omit --model unless the caller passed one", () => {
  const grok = buildInvocation("grok", {
    prompt: "x",
    cwd: process.cwd(),
  })
  try {
    assert.equal(grok.args.includes("--model"), false)
  } finally {
    tmpCleanup(grok.promptFile)
  }
  const claude = buildInvocation("claude", {
    prompt: "x",
    cwd: process.cwd(),
  })
  assert.equal(claude.args.includes("--model"), false)
  const cursor = buildInvocation("cursor", {
    prompt: "x",
    cwd: process.cwd(),
  })
  assert.equal(cursor.args.includes("--model"), false)
})

test("claude and grok get --effort; codex gets config", () => {
  const claude = buildInvocation("claude", {
    prompt: "x",
    cwd: process.cwd(),
    effort: "xhigh",
  })
  assert.equal(claude.args[claude.args.indexOf("--effort") + 1], "xhigh")

  const grok = buildInvocation("grok", {
    prompt: "x",
    cwd: process.cwd(),
    effort: "xhigh",
  })
  try {
    assert.equal(grok.args[grok.args.indexOf("--effort") + 1], "high")
  } finally {
    tmpCleanup(grok.promptFile)
  }

  const cursor = buildInvocation("cursor", {
    prompt: "x",
    cwd: process.cwd(),
    model: "composer",
    effort: "high",
  })
  assert.equal(cursor.args[cursor.args.indexOf("--model") + 1], "composer[effort=high]")

  const codex = buildInvocation("codex", {
    prompt: "x",
    cwd: process.cwd(),
    effort: "high",
  })
  try {
    assert.ok(codex.args.includes('model_reasoning_effort="high"'))
  } finally {
    tmpCleanup(codex.lastMessageFile)
  }
})

test("final output formats, not stream-json", () => {
  const claude = buildInvocation("claude", { prompt: "x", cwd: process.cwd() })
  assert.equal(claude.args[claude.args.indexOf("--output-format") + 1], "json")
  assert.equal(claude.args.includes("--verbose"), false)
  assert.equal(claude.args.includes("stream-json"), false)

  const cursor = buildInvocation("cursor", { prompt: "x", cwd: process.cwd() })
  assert.equal(cursor.args[cursor.args.indexOf("--output-format") + 1], "json")
  assert.equal(cursor.args.includes("stream-json"), false)

  const grok = buildInvocation("grok", { prompt: "x", cwd: process.cwd() })
  try {
    assert.equal(grok.args[grok.args.indexOf("--output-format") + 1], "json")
  } finally {
    tmpCleanup(grok.promptFile)
  }

  const schemaFile = path.join(os.tmpdir(), "cli-delegate-schema-stream.json")
  fs.writeFileSync(schemaFile, '{"type":"object"}')
  const grokSchema = buildInvocation("grok", {
    prompt: "x",
    cwd: process.cwd(),
    schema: schemaFile,
  })
  try {
    assert.equal(grokSchema.args[grokSchema.args.indexOf("--output-format") + 1], "json")
  } finally {
    tmpCleanup(grokSchema.promptFile)
    fs.rmSync(schemaFile, { force: true })
  }
})

test("extract session and result from claude json", () => {
  const text = JSON.stringify({
    type: "result",
    session_id: "11111111-2222-3333-4444-555555555555",
    result: "done",
  })
  assert.equal(extractSessionId(text), "11111111-2222-3333-4444-555555555555")
  assert.equal(extractResultText(text), "done")
})

test("extract result from grok streaming-json text deltas", () => {
  const text = [
    JSON.stringify({ type: "available_commands", tools: ["read_file"] }),
    JSON.stringify({ type: "thought", data: "The" }),
    JSON.stringify({ type: "text", data: "ping" }),
    JSON.stringify({ type: "available_commands", tools: ["read_file"] }),
    JSON.stringify({ type: "usage", usage: { output_tokens: 1 } }),
    JSON.stringify({ type: "end", sessionId: "01a0-stream", stopReason: "end_turn" }),
  ].join("\n")
  assert.equal(extractSessionId(text), "01a0-stream")
  assert.equal(extractResultText(text), "ping")
})

test("extract session from jsonl", () => {
  const text = [
    '{"type":"start"}',
    '{"type":"item","sessionId":"sess-9"}',
    '{"type":"result","result":"ok"}',
  ].join("\n")
  assert.equal(extractSessionId(text), "sess-9")
  assert.equal(extractResultText(text), "ok")
})

test("extract Claude stream-json last type=result, not assistant snapshot", () => {
  const text = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "sess-claude" }),
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "pong" }] },
      session_id: "sess-claude",
    }),
    JSON.stringify({
      type: "result",
      subtype: "success",
      result: "pong",
      session_id: "sess-claude",
      is_error: false,
    }),
  ].join("\n")
  assert.equal(extractSessionId(text), "sess-claude")
  assert.equal(extractResultText(text), "pong")
})

test("extract Cursor stream-json last type=result after thinking", () => {
  const text = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "sess-cursor" }),
    JSON.stringify({ type: "thinking", subtype: "delta", text: "I will say pong" }),
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "pong" }] },
      session_id: "sess-cursor",
    }),
    JSON.stringify({
      type: "result",
      subtype: "success",
      result: "pong",
      session_id: "sess-cursor",
      is_error: false,
    }),
  ].join("\n")
  assert.equal(extractSessionId(text), "sess-cursor")
  assert.equal(extractResultText(text), "pong")
})

test("extract last Codex agent_message, not command dumps", () => {
  const text = [
    JSON.stringify({ type: "thread.started", thread_id: "01abc-thread" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({
      type: "item.completed",
      item: { id: "item_0", type: "agent_message", text: "working" },
    }),
    JSON.stringify({
      type: "item.completed",
      item: {
        id: "item_1",
        type: "command_execution",
        command: "rg CLAUDE_CONFIG_DIR",
        aggregated_output: "A".repeat(4000),
        status: "completed",
      },
    }),
    JSON.stringify({
      type: "item.completed",
      item: { id: "item_2", type: "agent_message", text: "the actual report" },
    }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1 } }),
  ].join("\n")
  assert.equal(extractSessionId(text), "01abc-thread")
  assert.equal(extractResultText(text), "the actual report")
  const interpreted = interpretOutput("codex", text, "Reading additional input from stdin...\n")
  assert.equal(interpreted.sessionId, "01abc-thread")
  assert.equal(interpreted.result, "the actual report")
})

test("Codex jsonl last agent_message wins over leftover sidecar", () => {
  const text = [
    JSON.stringify({ type: "thread.started", thread_id: "t1" }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "from jsonl" },
    }),
  ].join("\n")
  const interpreted = interpretOutput("codex", text, "", null, "sidecar leftover")
  assert.equal(interpreted.sessionId, "t1")
  assert.equal(interpreted.result, "from jsonl")
})

test("Grok json envelope missing: fall back to stdout, not stderr", () => {
  const interpreted = interpretOutput(
    "grok",
    "the spoken answer\n",
    "Running grok.\n",
    "sess-assigned"
  )
  assert.equal(interpreted.sessionId, "sess-assigned")
  assert.equal(interpreted.result, "the spoken answer")
})

test("Grok json uses text and sessionId, ignores thought", () => {
  const stdout = JSON.stringify(
    {
      text: "the spoken answer",
      thought: "I will say the spoken answer",
      stopReason: "end_turn",
      sessionId: "sess-json",
      requestId: "req-1",
    },
    null,
    2
  )
  const interpreted = interpretOutput("grok", stdout, "", "sess-assigned")
  assert.equal(interpreted.sessionId, "sess-json")
  assert.equal(interpreted.result, "the spoken answer")
})

test("Grok json structuredOutput wins over prose text", () => {
  const stdout = JSON.stringify({
    text: "here is the json",
    sessionId: "sess-schema",
    structuredOutput: { answer: "42" },
  })
  const interpreted = interpretOutput("grok", stdout, "", null)
  assert.equal(interpreted.sessionId, "sess-schema")
  assert.equal(interpreted.result, JSON.stringify({ answer: "42" }))
})

test("Claude json uses result and session_id, not usage", () => {
  const stdout = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "pong",
    session_id: "sess-claude",
    usage: { input_tokens: 9, output_tokens: 1 },
  })
  const interpreted = interpretOutput("claude", stdout, "", "assigned")
  assert.equal(interpreted.sessionId, "sess-claude")
  assert.equal(interpreted.result, "pong")
})

test("Cursor json uses result and chat_id", () => {
  const stdout = JSON.stringify({
    type: "result",
    subtype: "success",
    result: "Added src/foo.ts.",
    chat_id: "chat_abc123",
  })
  const interpreted = interpretOutput("cursor", stdout, "", null)
  assert.equal(interpreted.sessionId, "chat_abc123")
  assert.equal(interpreted.result, "Added src/foo.ts.")
})

test("extract session from grok/codex/cursor shapes", () => {
  assert.equal(
    extractSessionId(JSON.stringify({ session_id: "g-1", result: "hi" })),
    "g-1"
  )
  assert.equal(
    extractSessionId('{"type":"thread.started"}\n{"thread_id":"thread_abc","type":"item"}'),
    "thread_abc"
  )
  assert.equal(
    extractSessionId(JSON.stringify({ session: { sessionId: "nested-7" } })),
    "nested-7"
  )
  assert.equal(
    extractSessionId('chat_id = 01234567-89ab-cdef-0123-456789abcdef trailing'),
    "01234567-89ab-cdef-0123-456789abcdef"
  )
})

test("extra args land before prompt-file", () => {
  const grok = buildInvocation("grok", {
    prompt: "x",
    cwd: process.cwd(),
    extraArgs: ["--sandbox", "workspace"],
  })
  try {
    assert.ok(grok.args.includes("--sandbox"))
    assert.equal(grok.args[grok.args.indexOf("--sandbox") + 1], "workspace")
  } finally {
    tmpCleanup(grok.promptFile)
  }
})

test("long Claude prompts travel on stdin", () => {
  const prompt = "p".repeat(4000)
  const inv = buildInvocation("claude", { prompt, cwd: process.cwd() })
  assert.equal(inv.input, prompt)
  assert.equal(inv.args.includes(prompt), false)
})

test("session dir encoding matches on-disk names", () => {
  if (process.platform !== "win32") return
  assert.equal(encodeClaudeProjectDir("C:\\Users\\example"), "C--Users-example")
  assert.equal(
    encodeCursorProjectDir("D:\\projects\\sample\\work\\app"),
    "D-projects-sample-work-app"
  )
})

test("codex defaults to gpt-6.3-astra at xhigh; explicit flags win", () => {
  const inv = buildInvocation("codex", { prompt: "hi", cwd: process.cwd(), write: true })
  tmpCleanup(inv.lastMessageFile)
  const joined = inv.args.join(" ")
  assert.ok(joined.includes("gpt-6.3-astra"), joined)
  assert.ok(joined.includes('model_reasoning_effort="xhigh"'), joined)
  const own = buildInvocation("codex", {
    prompt: "hi",
    cwd: process.cwd(),
    write: true,
    model: "gpt-6.2-sol",
    effort: "high",
  })
  tmpCleanup(own.lastMessageFile)
  const ownJoined = own.args.join(" ")
  assert.ok(ownJoined.includes("gpt-6.2-sol") && !ownJoined.includes("gpt-6.3-astra"), ownJoined)
  assert.ok(ownJoined.includes('model_reasoning_effort="high"'), ownJoined)
})
