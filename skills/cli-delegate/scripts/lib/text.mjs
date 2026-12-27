// Slice by Unicode code point. Avoid expanding a whole transcript into an array.
export function head(text, max) {
  if (text.length <= max) return text
  let end = 0
  for (const point of text) {
    if (max-- <= 0) break
    end += point.length
  }
  return text.slice(0, end)
}

export function tail(text, max) {
  if (text.length <= max) return text
  // A code point uses at most two UTF-16 units.
  return Array.from(text.slice(-2 * max)).slice(-max).join("")
}
