// bun scripts/bench-stream.mjs [--paced] [--hit-limit] — offline HTTP body → real streamGeminiTurn → Chat SSE.
// Both versions enforce the same max_tokens. No auth/session lookup, checkout or network.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import * as currentStream from "../lib/gemini-bg3.mjs"
import * as currentTranslator from "../lib/translator.mjs"

const base = "cb6ca31720676f6c3f2be90a4133549fc4978679"
const originalFetch = globalThis.fetch
const line = '詳見 example_42：x = "a[b]"; path\\log = 1234.5。\n'
const hitLimit = process.argv.includes("--hit-limit")
const gap = process.argv.includes("--paced") ? 10 : 0
const warmup = gap ? 1 : 3
const repeats = gap ? 3 : 7

// Pin only the two modules under test; unchanged constants and cookie helpers are shared.
async function baseline(name) {
  const file = `lib/${name}.mjs`
  const root = new URL("../", import.meta.url)
  let source
  try {
    source = execFileSync("git", ["--no-replace-objects", "cat-file", "blob", `${base}:${file}`], {
      cwd: fileURLToPath(root), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: "1" },
    })
  } catch {
    return null // Source-only distribution or shallow clone.
  }
  const code = source.replace(/from "(\.\/[^"\n]+)"/g, (_, path) => `from "${new URL(path, new URL(file, root))}"`)
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }))
  try {
    return await import(url)
  } finally {
    URL.revokeObjectURL(url)
  }
}

function fixture(size, step) {
  const text = line.repeat(Math.ceil(size / line.length)).slice(0, size)
  const chunks = []
  for (let end = step; end <= size; end += step) {
    const response = { modelResponses: [{ markdownResponse: text.slice(0, end) }] }
    const phase = end === size ? "COMPLETED" : "IN_PROGRESS"
    const obj = JSON.stringify({ data: { generate: { phase, turn: { response } } } })
    const bytes = new TextEncoder().encode((chunks.length ? "," : ")]}'\n[") + obj + (end === size ? "]" : ""))
    for (let i = 0; i < bytes.length; i += 4096) {
      chunks.push({ frame: end / step - 1, bytes: bytes.subarray(i, i + 4096) })
    }
  }
  return { text, chunks }
}

async function bench(size, step, variants) {
  const { text, chunks } = fixture(size, step)
  const tokens = currentTranslator.estimateTokens(text)
  const limit = hitLimit ? tokens : 65536
  assert(currentTranslator.estimateTokens(text.slice(0, -step)) < limit && tokens <= limit)
  let reference
  const modes = Object.keys(variants)
  const times = modes.map(() => [])
  const cpu = modes.map(() => [])
  for (let run = 0; run < warmup + repeats; run++) {
    for (let j = 0; j < modes.length; j++) {
      const k = (run + j) % modes.length
      const [{ streamGeminiTurn }, { executeProtocolRequest, parseOpenAiChatRequest }] = variants[modes[k]]
      let calls = 0
      globalThis.fetch = async () => {
        calls++
        let i = 0
        const epoch = performance.now()
        return new Response(new ReadableStream({
          pull(controller) {
            if (i >= chunks.length) return controller.close()
            const { frame, bytes } = chunks[i++]
            // Fixed arrival times: do not add a full sleep after processing each frame.
            if (gap) {
              const left = epoch + frame * gap - performance.now()
              if (left > 0) return Bun.sleep(Math.ceil(left)).then(() => controller.enqueue(bytes))
            }
            controller.enqueue(bytes)
          },
        }))
      }
      const cpuStart = process.cpuUsage()
      const start = performance.now()
      const parsed = parseOpenAiChatRequest({
        model: "gemini-auto", messages: [{ role: "user", content: "bench" }], stream: true,
        stream_options: { include_usage: true }, max_tokens: limit,
      })
      const res = await executeProtocolRequest(parsed, opts => streamGeminiTurn({
        ...opts, state: { graphql_xsrf: "offline" }, cookieStr: "", maxTransientRetries: 0,
      }))
      const sse = await res.text()
      const ms = performance.now() - start
      const used = process.cpuUsage(cpuStart)
      assert.equal(parsed.maxOutputTokens, limit)
      assert.equal(calls, 1)
      assert(sse.endsWith("data: [DONE]\n\n"))
      const events = sse.trim().split("\n\n").slice(0, -1).map(row => {
        const { choices, usage, error } = JSON.parse(row.slice(6))
        assert(!error)
        return { choices, usage }
      })
      const deltas = events.map(e => e.choices[0]?.delta?.content).filter(Boolean)
      assert.equal(deltas.length, size / step)
      assert.equal(deltas.join(""), text)
      assert.equal(events.at(-2).choices[0].finish_reason, hitLimit ? "length" : "stop")
      assert.equal(events.at(-1).usage.completion_tokens, tokens)
      reference ??= events
      assert.deepEqual(events, reference)
      if (run >= warmup) {
        times[k].push(ms)
        cpu[k].push((used.user + used.system) / 1000)
      }
    }
  }
  console.log(`${size} chars/${size / step} frames  ${chunks.reduce((n, c) => n + c.bytes.length, 0)} B  max_tokens=${limit}`)
  for (const [label, samples] of [["wall", times], ["cpu", cpu]]) {
    const medians = samples.map(v => v.sort((a, b) => a - b)[Math.floor(repeats / 2)])
    console.log(`  ${label}`, ...modes.map((key, i) => `${key}=${medians[i].toFixed(2)}ms` +
      (variants.base ? ` (${(medians[0] / medians[i]).toFixed(3)}x)` : "")))
  }
}

try {
  const oldStream = await baseline("gemini-bg3")
  const oldTranslator = await baseline("translator")
  const variants = {}
  if (oldStream && oldTranslator) {
    variants.base = [oldStream, oldTranslator]
    if (!gap) {
      variants.count = [oldStream, currentTranslator]
      variants.parse = [currentStream, oldTranslator]
    }
  } else console.warn(`No local ${base.slice(0, 7)} baseline, measuring current only.`)
  variants.current = [currentStream, currentTranslator]
  console.log(`Bun ${Bun.version}  gap=${gap}ms median n=${repeats} after ${warmup} warmup(s); base=${base.slice(0, 7)}; hit-limit=${hitLimit}`)
  const cases = gap ? [[8192, 32]] : [[1024, 32], [8192, 128], [8192, 32], [16384, 32]]
  for (const [size, step] of cases) await bench(size, step, variants)
} finally {
  globalThis.fetch = originalFetch
}
