import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { listNativeSessions } from "../skills/cli-delegate/scripts/lib/sessions.mjs"

function writeRollout(root, day, id, cwd, stamp) {
  const dir = path.join(root, "sessions", ...day.split("/"))
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `rollout-${stamp.replace(/[:.]/g, "-")}-${id}.jsonl`)
  const line = JSON.stringify({
    timestamp: stamp,
    type: "session_meta",
    payload: {
      id,
      cwd,
      timestamp: stamp,
      base_instructions: { text: "pad".repeat(8000) },
    },
  })
  fs.writeFileSync(file, `${line}\n${"x".repeat(20000)}\n`)
  fs.utimesSync(file, new Date(stamp), new Date(stamp))
  return file
}

test("Codex sessions filter workspace and limit results by last activity", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cli-delegate-codex-sessions-"))
  const cwdA = path.join(home, "proj-a")
  const cwdB = path.join(home, "proj-b")
  try {
    writeRollout(home, "2026/04/03", "old-a", cwdA, "2026-04-03T08:00:00.000Z")
    writeRollout(home, "2026/08/21", "new-b", cwdB, "2026-08-21T10:00:00.000Z")
    const newestA = writeRollout(
      home,
      "2026/08/21",
      "new-a",
      cwdA,
      "2026-08-21T15:00:00.000Z"
    )
    const env = { ...process.env, CODEX_HOME: home }
    const rows = listNativeSessions("codex", cwdA, { limit: 1 }, env)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, "new-a")
    assert.equal(rows[0].path, newestA)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("Codex recent list includes an old session resumed today and excludes missing cwd", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-delegate-recent-"))
  try {
    const cwd = path.join(root, "project")
    const old = writeRollout(root, "2026/01/01", "old-resumed", cwd, "2026-01-01T00:00:00.000Z")
    writeRollout(root, "2026/10/01", "new-created", cwd, "2026-10-01T00:00:00.000Z")
    writeRollout(root, "2026/10/13", "unknown-workspace", undefined, "2026-10-13T00:00:00.000Z")
    const activity = new Date("2026-10-12T00:00:00.000Z")
    fs.utimesSync(old, activity, activity)
    const rows = listNativeSessions("codex", cwd, { limit: 1 }, { ...process.env, CODEX_HOME: root })
    assert.equal(rows[0].id, "old-resumed")
    assert.equal(rows[0].updatedAt, activity.toISOString())
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
