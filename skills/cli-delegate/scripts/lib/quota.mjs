import fs from "node:fs"
import { codexRollouts } from "./sessions.mjs"

function windowInfo(value) {
  if (!Number.isFinite(value?.used_percent)) return null
  const reset = Number.isFinite(value.resets_at) ? new Date(value.resets_at * 1000) : null
  return {
    usedPercent: value.used_percent,
    windowMinutes: Number.isFinite(value.window_minutes) ? value.window_minutes : null,
    resetsAt: Number.isFinite(reset?.getTime()) ? reset.toISOString() : null,
  }
}

// Walk backwards to the last usable sample. Skip unrelated lines before
// decoding, and never retain a multi-megabyte message across block boundaries.
function lastSample(file) {
  let fd
  try {
    fd = fs.openSync(file, "r")
    let end = fs.fstatSync(fd).size
    let suffix = Buffer.alloc(0)
    while (end > 0) {
      const size = Math.min(end, 65536)
      end -= size
      const block = Buffer.alloc(size)
      if (fs.readSync(fd, block, 0, size, end) !== size) break
      const bytes = Buffer.concat([block, suffix])
      let right = bytes.length
      while (right > 0) {
        const left = bytes.lastIndexOf(10, right - 1) + 1
        if (!left && end) break
        const line = bytes.subarray(left, right)
        right = left - 1
        if (!line.includes('"rate_limits"')) continue
        let entry
        try {
          entry = JSON.parse(line.toString("utf8"))
        } catch {
          continue
        }
        if (entry?.type !== "event_msg" || entry.payload?.type !== "token_count") continue
        const limits = entry.payload.rate_limits
        const primary = windowInfo(limits?.primary)
        const secondary = windowInfo(limits?.secondary)
        const time = Date.parse(entry.timestamp)
        if ((primary || secondary) && Number.isFinite(time)) {
          return { at: new Date(time).toISOString(), primary, secondary }
        }
      }
      suffix = bytes.subarray(0, Math.min(right, 262144))
    }
  } catch {
    // Inaccessible or rotated. Never include a path or file content in the output.
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
  return null
}

export function quota(accounts) {
  return [[null, undefined], ...Object.entries(accounts)].map(([account, folder]) => {
    let newest = { at: null, primary: null, secondary: null }
    for (const { full } of codexRollouts(folder, { regularOnly: true }).slice(0, 10)) {
      const sample = lastSample(full)
      if (sample && (!newest.at || sample.at > newest.at)) newest = sample
    }
    return { account, ...newest }
  })
}
