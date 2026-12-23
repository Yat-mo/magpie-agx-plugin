import { expect, test } from "bun:test"
import { GraphQLArrayStreamParser } from "../lib/gemini-bg3.mjs"
import { estimateTokens, executeProtocolRequest } from "../lib/translator.mjs"

for (const [protocol, stream, marker] of [
  ["chat", false, '"finish_reason":"length"'],
  ["chat", true, '"finish_reason":"length"'],
  ["responses", true, "response.incomplete"],
  ["anthropic", true, '"stop_reason":"max_tokens"'],
]) {
  test(`${protocol} stream=${stream}: abort at the first exact token threshold`, async () => {
    for (const limit of [0, 2, 5, 8, 65536]) {
      const deltas = ["a", "bcd", "e", "  ", "123", "456", "中文", "🙂", "!", "x1y2"]
      let prefix = ""
      const expected = deltas.findIndex((delta) => {
        prefix += delta
        return limit > 0 && estimateTokens(prefix) >= limit
      })
      let abortedAt = -1
      const parsed = { protocol, stream, prompt: "test", maxOutputTokens: limit }
      const response = await executeProtocolRequest(parsed, async ({ onDelta, signal }) => {
        for (const [i, textDelta] of deltas.entries()) {
          onDelta({ textDelta })
          if (signal.aborted) {
            abortedAt = i
            throw signal.reason
          }
        }
        return { responseId: "test" }
      })
      const body = await response.text()
      expect(abortedAt).toBe(expected)
      expect(body.includes(marker)).toBe(expected !== -1)
    }
  })
}

test("GraphQL frames survive every split, including escapes and surrogate pairs", () => {
  const frames = [{ nested: [{ text: '中🙂\\"}]{}' }] }, {}, { ok: true }]
  const wire = ")]}'\n" + JSON.stringify(frames)
  for (let i = 0; i <= wire.length; i++) {
    const parser = new GraphQLArrayStreamParser()
    expect([...parser.push(wire.slice(0, i)), ...parser.push(wire.slice(i))]).toEqual(frames)
    expect(parser.push('{"ignored":true}')).toEqual([])
    expect(parser.parseFailures).toBe(0)
    expect(parser.discardedTailChars).toBe(0)
  }
})

test("GraphQL counts malformed frames separately from a truncated multi-chunk tail", () => {
  const parser = new GraphQLArrayStreamParser()
  const tail = '{"text":"' + "🙂".repeat(8192)
  expect(parser.push('[{bad},{"ok":1},' + tail)).toEqual([{ ok: 1 }])
  expect(parser.discardedTailChars).toBe(tail.length)
  expect(parser.push("more")).toEqual([])
  expect(parser.discardedTailChars).toBe(tail.length + 4)
  expect(parser.push('"}]')).toEqual([{ text: "🙂".repeat(8192) + "more" }])
  expect(parser.discardedTailChars).toBe(0)
  expect(parser.parseFailures).toBe(1)
})
