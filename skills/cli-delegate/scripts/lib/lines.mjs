/** Newline-delimited JSON on a child pipe. One object per line. */

export function writeJsonLine(stream, value) {
  if (!stream || stream.destroyed || stream.writableEnded) {
    throw new Error("stdin closed")
  }
  stream.write(`${JSON.stringify(value)}\n`)
}

export function readJsonLines(stream, onMessage) {
  let buf = ""
  stream.setEncoding("utf8")
  stream.on("data", (chunk) => {
    buf += chunk
    let index
    while ((index = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, index).replace(/\r$/, "")
      buf = buf.slice(index + 1)
      if (!line.trim()) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      try {
        onMessage(message)
      } catch {
        // a bad event must not kill the read loop
      }
    }
  })
}
