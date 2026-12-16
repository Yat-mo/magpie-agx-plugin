import { describe, expect, test } from "bun:test"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Database } from "bun:sqlite"

import {
  buildModelsFromAccountState,
  modelDisplayNameFromRecord,
} from "../lib/constants.mjs"
import {
  decryptChromiumCookieValue,
  deriveMacosBrowserKey,
  extractGoogleCookiesFromDb,
  mergeSetCookieHeaders,
  parseCookieInput,
} from "../lib/cookie-store.mjs"
import {
  GraphQLArrayStreamParser,
  IncrementalFrameDeltaTracker,
  authuserSlotOf,
  buildExt525001261,
  extractFrameSnapshot,
  parseWizGlobalData,
  resolveModelAndEffort,
  discoverBestSession,
  scoreAccountState,
  streamGeminiTurn,
} from "../lib/gemini-bg3.mjs"
import { createQuotaCooldowns } from "../lib/quota-cooldown.mjs"
import {
  StopSequenceFilter,
  StreamingToolCallParser,
  estimateTokens,
  executeProtocolRequest,
  parseAnthropicMessagesRequest,
  parseOpenAiChatRequest,
  parseOpenAiResponsesRequest,
} from "../lib/translator.mjs"
import pluginDefault, { AgxGeminiWebPlugin } from "../index.mjs"

function encryptChromiumV24(plainVal, keyBytes, hostKey) {
  const hash = crypto.createHash("sha256").update(hostKey, "utf8").digest()
  const payload = Buffer.concat([hash, Buffer.from(plainVal, "utf8")])
  const iv = Buffer.alloc(16, 0x20)
  const cipher = crypto.createCipheriv("aes-128-cbc", keyBytes, iv)
  const enc = Buffer.concat([cipher.update(payload), cipher.final()])
  return Buffer.concat([Buffer.from("v10", "ascii"), enc])
}

describe("cookie-store", () => {
  test("decrypts Chromium/Dia v24 cookies and reads SQLite with 17-digit expires_utc", async () => {
    const key = deriveMacosBrowserKey("test-dia-safe-storage-secret")
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agx_test_db_"))
    const dbPath = path.join(tmpDir, "Cookies")
    try {
      const db = new Database(dbPath)
      db.run("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
      db.run("INSERT INTO meta VALUES ('version', '24')")
      db.run(
        "CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, expires_utc INTEGER, last_access_utc INTEGER)",
      )
      const futureChromeUs = (BigInt(Math.floor(Date.now() / 1000) + 86400) + 11644473600n) * 1_000_000n
      const pastChromeUs = (BigInt(Math.floor(Date.now() / 1000) - 86400) + 11644473600n) * 1_000_000n
      const ins = db.prepare("INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?)")
      ins.run(".google.com", "__Secure-1PSID", "", encryptChromiumV24("g.a000PSID_VAL", key, ".google.com"), futureChromeUs, futureChromeUs)
      ins.run(".google.com", "SAPISID", "", encryptChromiumV24("sapisid-val-123", key, ".google.com"), futureChromeUs, futureChromeUs)
      ins.run(".google.com", "__Secure-1PSIDTS", "", encryptChromiumV24("expired-ts", key, ".google.com"), pastChromeUs, pastChromeUs)
      // Non-Google cookie must never be returned
      ins.run(".example.com", "__Secure-1PSID", "leak-attempt", Buffer.alloc(0), futureChromeUs, futureChromeUs)
      db.close()

      const { jar, metaVersion } = await extractGoogleCookiesFromDb(dbPath, key)
      expect(metaVersion).toBe(24)
      expect(jar["__Secure-1PSID"]).toBe("g.a000PSID_VAL")
      expect(jar["SAPISID"]).toBe("sapisid-val-123")
      expect(jar["__Secure-1PSIDTS"]).toBeUndefined()
      expect(Object.keys(jar).sort()).toEqual(["SAPISID", "__Secure-1PSID"])
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("parses Copy as cURL, Netscape cookies.txt, raw headers, and merges Set-Cookie", () => {
    const curl = `curl 'https://gemini.google.com/agent' \\\n  -H 'cookie: __Secure-1PSID=abc; SAPISID=xyz'`
    expect(parseCookieInput(curl)).toBe("__Secure-1PSID=abc; SAPISID=xyz")

    const netscape = "#HttpOnly_.google.com\tTRUE\t/\tTRUE\t1999999999\t__Secure-1PSID\tnet1\n.google.com\tTRUE\t/\tTRUE\t1999999999\tSAPISID\tnet2"
    expect(parseCookieInput(netscape)).toBe("__Secure-1PSID=net1; SAPISID=net2")

    const merged = mergeSetCookieHeaders("__Secure-1PSID=abc; __Secure-1PSIDTS=old", [
      "__Secure-1PSIDTS=rotated_new; Path=/; Secure; HttpOnly",
      "UNRELATED_TRACKER=ignore_me; Path=/",
    ])
    expect(merged.changed).toBe(true)
    expect(merged.cookieStr).toContain("__Secure-1PSIDTS=rotated_new")
    expect(merged.cookieStr).not.toContain("UNRELATED_TRACKER")
  })
})

describe("gemini-bg3", () => {
  test("encodes ext-525001261 protobuf header cleanly", () => {
    const b64 = buildExt525001261({
      bl: "boq_gemini-web-uiserver_20261120.16_p0",
      locale: "en-US",
      timezone: "Asia/Taipei",
      modeCategoryNum: 8,
      thinkingLevelNum: 3,
      modeId: "0123456789abcdef",
    })
    const raw = Buffer.from(b64, "base64")
    expect(raw.toString("utf8")).toContain("boq_gemini-web-uiserver_20261120.16_p0")
    expect(raw.toString("utf8")).toContain("0123456789abcdef")
    expect(raw.toString("utf8")).toContain("Asia/Taipei")
  })

  test("extracts WIZ_global_data with nested strings and streams GraphQL frames", () => {
    const html = `<html><script>window.WIZ_global_data = {"SNlM0e":"tok}123","cfb2h":"boq_test","oPEP7c":"u@example.com","nested":{"a":"}still_string"}};</script></html>`
    const wiz = parseWizGlobalData(html)
    expect(wiz.SNlM0e).toBe("tok}123")
    expect(wiz.oPEP7c).toBe("u@example.com")

    const parser = new GraphQLArrayStreamParser()
    const f1 = parser.push(")]}'\n[{\"data\":{\"generate\":{\"phase\":\"IN_PROGRESS\",\"turn\":{\"response\":{\"modelResponses\":[{\"markdownResponse\":\"Hello\",\"thinkingState\":[{\"thoughtHeader\":\"Step 1\"}]}]}}}}}")
    expect(f1.length).toBe(1)
    const f2 = parser.push(",{\"data\":{\"generate\":{\"phase\":\"COMPLETED\",\"turn\":{\"response\":{\"modelResponses\":[{\"markdownResponse\":\"Hello world!\",\"thinkingState\":[{\"thoughtHeader\":\"Step 1\",\"thoughtBody\":\"Checked\"}]}]}}}}}]")
    expect(f2.length).toBe(1)

    const tracker = new IncrementalFrameDeltaTracker()
    const d1 = tracker.nextDeltas(extractFrameSnapshot(f1[0]))
    const d2 = tracker.nextDeltas(extractFrameSnapshot(f2[0]))
    expect(d1.textDelta).toBe("Hello")
    expect(d2.textDelta).toBe(" world!")
    expect(d1.thoughtDelta + d2.thoughtDelta).toContain("Step 1")
    expect(d1.thoughtDelta + d2.thoughtDelta).toContain("Checked")
  })

  test("fails loud on HTTP 200 streams that end empty without COMPLETED, flags truly-empty COMPLETED turns", async () => {
    const state = {
      graphql_xsrf: "tok",
      rpc_prefix: "/_/BardChatUi",
      bl: "boq_test",
      account_locale: "en-US",
      gql_sub_signature: "sig",
      agent_supported: true,
    }
    const origFetch = globalThis.fetch
    let mode = "broken_frames"
    globalThis.fetch = async () => {
      if (mode === "broken_frames") {
        // A valid IN_PROGRESS frame with no text, then a balanced-but-invalid item:
        // its parse fails and is dropped, phase never leaves IN_PROGRESS, zero output.
        return new Response(
          ")]}'\n[{\"data\":{\"generate\":{\"phase\":\"IN_PROGRESS\",\"turn\":{}}}}, {\"oops\": broken}]",
          { status: 200 },
        )
      }
      if (mode === "truncated_tail") {
        // Frame cut mid-item: depth never returns to zero, so the tail is discarded.
        return new Response(")]}'\n[{\"data\":{\"generate\":{\"phase\":\"IN_PROGRESS\",\"turn\":{\"response\":{\"modelRespo", {
          status: 200,
        })
      }
      // 200 + COMPLETED + empty modelResponses: legitimate empty, must not throw.
      return new Response(
        ")]}'\n[{\"data\":{\"generate\":{\"phase\":\"COMPLETED\",\"turn\":{\"response\":{\"modelResponses\":[]}}}}}]",
        { status: 200 },
      )
    }

    const runTurn = () =>
      streamGeminiTurn({ prompt: "Ping", model: "gemini-4-test", state, cookieStr: "SAPISID=fake_test_cookie" })
    try {
      mode = "broken_frames"
      await expect(runTurn()).rejects.toMatchObject({ name: "AgxUpstreamError", status: 502 })
      try {
        await runTurn()
      } catch (err) {
        expect(err.message).toContain("parseFailures=1")
        expect(err.message).toContain("phase=IN_PROGRESS")
        // Diagnostics fingerprint only — no request cookies or full body in the message.
        expect(err.message).not.toContain("SAPISID")
      }

      mode = "truncated_tail"
      try {
        await runTurn()
        throw new Error("expected truncated stream to fail loud")
      } catch (err) {
        expect(err.name).toBe("AgxUpstreamError")
        expect(err.status).toBe(502)
        expect(err.message).toContain("discardedTailChars=")
      }

      mode = "empty_completed"
      const result = await runTurn()
      expect(result.text).toBe("")
      expect(result.emptyCompleted).toBe(true)
      expect(result.diagnostics.finalPhase).toBe("COMPLETED")
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test("diffRevisedText pins the current drop-delta behaviour on prefix rewrites without length gain", () => {
    // Extension: appended text becomes the delta.
    expect(IncrementalFrameDeltaTracker.diffRevisedText("Hello", "Hello world!")).toBe(" world!")
    // Rewrite: prev replaced by a curr with a different head and no length gain — no
    // anchor matches and curr is not longer, so the current behaviour returns "" and
    // the revised text is silently dropped. Pinned as-is; changing it is a product call.
    expect(IncrementalFrameDeltaTracker.diffRevisedText("Hello world!", "Goodbye")).toBe("")
  })

  test("resolves live account models and effort suffixes", () => {
    const state = {
      available_models: [
        { id: "aaaaaaaaaaaaaaaa", title: "4 Carbon", mode_category: "MODE_CATEGORY_ULTRA" },
        { id: "bbbbbbbbbbbbbbbb", title: "4 Neon", mode_category: "MODE_CATEGORY_PRO" },
      ],
    }
    const r1 = resolveModelAndEffort("agx/gemini-4-carbon-max", "", state)
    expect(r1.modeId).toBe("aaaaaaaaaaaaaaaa")
    expect(r1.modeCatEnum).toBe("MODE_CATEGORY_ULTRA")
    expect(r1.thinkingEnum).toBe("THINKING_LEVEL_DEEP_THINK")

    const r2 = resolveModelAndEffort("gemini-4-neon", "medium", state)
    expect(r2.modeId).toBe("bbbbbbbbbbbbbbbb")
    expect(r2.thinkingNum).toBe(4)
  })

  test("prefers versioned description (4 Carbon / 4 Neon) and sorts models Ultra -> Pro -> Fast -> Auto", () => {
    const liveRecords = [
      { id: "8c46e95b1a07cecc", title: "Auto", description: "Adapts to your needs", mode_category: "MODE_CATEGORY_FLASH_LITE" },
      { id: "56fdd199312815e2", title: "4 Hydrogen", description: "4 Hydrogen", mode_category: "MODE_CATEGORY_FAST" },
      { id: "e6fa609c3fa255c0", title: "Neon", description: "4 Neon", mode_category: "MODE_CATEGORY_PRO" },
      { id: "95a4c0abcba24364", title: "Carbon", description: "4 Carbon", mode_category: "MODE_CATEGORY_ULTRA" },
    ]
    expect(modelDisplayNameFromRecord(liveRecords[3])).toBe("4 Carbon")
    expect(modelDisplayNameFromRecord(liveRecords[2])).toBe("4 Neon")
    expect(modelDisplayNameFromRecord(liveRecords[0])).toBe("Auto")

    const models = buildModelsFromAccountState({ available_models: liveRecords })
    expect(models.map((m) => m.id)).toEqual([
      "gemini-4-carbon",
      "gemini-4-neon",
      "gemini-4-hydrogen",
      "gemini-auto",
    ])
    expect(models[0].name).toBe("Gemini 4 Carbon (Web)")
    expect(models[1].name).toBe("Gemini 4 Neon (Web)")

    const resolved = resolveModelAndEffort("agx/gemini-4-carbon", "high", { available_models: liveRecords })
    expect(resolved.modeId).toBe("95a4c0abcba24364")
    expect(resolved.modeCatEnum).toBe("MODE_CATEGORY_ULTRA")
  })

  test("discoverBestSession probes authuser slots, locks Ultra, stops on bounce, and keeps rotated cookies", async () => {
    const slots = {
      "0": { logged_in: true, authuser: "0", gaia_id: "g0", email: "free@example.com", agent_supported: false, available_models: [{ id: "m0", title: "Auto", mode_category: "MODE_CATEGORY_FLASH_LITE" }] },
      "1": { logged_in: true, authuser: "1", gaia_id: "g1", email: "pro@example.com", agent_supported: true, available_models: [{ id: "m1", title: "Neon", description: "4 Neon", mode_category: "MODE_CATEGORY_PRO" }] },
      "2": { logged_in: true, authuser: "2", gaia_id: "g2", email: "ultra@example.com", agent_supported: true, available_models: [{ id: "m2", title: "Carbon", description: "4 Carbon", mode_category: "MODE_CATEGORY_ULTRA" }] },
      "3": { logged_in: true, authuser: "0", gaia_id: "g0", email: "free@example.com", agent_supported: false, available_models: [] },
    }
    const calls = []
    const res = await discoverBestSession("SAPISID=a", {
      syncFn: async (cookie, { authuser }) => {
        calls.push(authuser)
        const state = slots[authuser] || slots["0"]
        const rotated = authuser === "1" ? `${cookie}; __Secure-1PSIDTS=rot1` : cookie
        return { state, cookieStr: rotated, cookieChanged: rotated !== cookie }
      },
    })
    expect(res.state.authuser).toBe("2")
    expect(res.state.email).toBe("ultra@example.com")
    expect(res.state.authuser_auto_checked).toBe(true)
    expect(res.cookieStr).toContain("__Secure-1PSIDTS=rot1")
    expect(res.cookieChanged).toBe(true)
    expect(calls).toEqual(["0", "1", "2"])
    expect(scoreAccountState(slots["2"])).toBeGreaterThan(scoreAccountState(slots["1"]))
  })

  test("discoverBestSession steps around quota-cooled slots but still walks the range", async () => {
    // Contiguous slots: the walk treats any slot whose page reports a different
    // authuser (slot 3 here) as the out-of-range bounce that ends discovery.
    const slots = {
      "0": { logged_in: true, authuser: "0", gaia_id: "g0", email: "free@example.com", agent_supported: false, available_models: [] },
      "1": { logged_in: true, authuser: "1", gaia_id: "g1", email: "burned@example.com", agent_supported: true, available_models: [{ id: "m1", title: "Carbon", description: "4 Carbon", mode_category: "MODE_CATEGORY_ULTRA" }] },
      "2": { logged_in: true, authuser: "2", gaia_id: "g2", email: "ultra@example.com", agent_supported: true, available_models: [{ id: "m2", title: "Carbon", description: "4 Carbon", mode_category: "MODE_CATEGORY_ULTRA" }] },
      "3": { logged_in: true, authuser: "0", gaia_id: "g0", email: "free@example.com", agent_supported: false, available_models: [] },
    }
    const calls = []
    const syncFn = async (cookie, { authuser }) => {
      calls.push(authuser)
      return { state: slots[authuser] || slots["0"], cookieStr: cookie, cookieChanged: false }
    }
    const callsFor = async (opts) => {
      calls.length = 0
      return discoverBestSession("SAPISID=a", { syncFn, ...opts })
    }

    const stepped = await callsFor({ skipAuthusers: ["1"] })
    expect(stepped.state.authuser).toBe("2")
    expect(calls).toEqual(["0", "1", "2"]) // cooled slot is still probed → range end stays detectable

    calls.length = 0
    const pinnedButCooled = await callsFor({ preferredAuthuser: "1", skipAuthusers: ["1"] })
    expect(pinnedButCooled.state.authuser).toBe("2")
    expect(calls).toEqual(["0", "1", "2"]) // a cooled pin degrades to discovery instead of a direct lock-on

    calls.length = 0
    let err = null
    try {
      await callsFor({ skipAuthusers: ["0", "1", "2"] })
    } catch (e) {
      err = e
    }
    expect(err?.code).toBe("rate_limit_exceeded")
    expect(err?.status).toBe(429)
    expect(err?.message).toContain("/u/1")
    expect(calls).toEqual(["0", "1", "2", "3"]) // every slot still visited once before giving up
  })
})

describe("quota-cooldown", () => {
  test("authuserSlotOf keys on the rpc_prefix the turn will use, not the authuser label", () => {
    expect(authuserSlotOf({ rpc_prefix: "/u/6/_/BardChatUi/", authuser: "8" })).toBe("6")
    expect(authuserSlotOf({ rpc_prefix: "", authuser: "8" })).toBe("8")
    expect(authuserSlotOf({ authuser: 8 })).toBe("8")
    expect(authuserSlotOf({})).toBe("")
  })

  test("marks a slot, expires lazily, and reports the active set without a timer", () => {
    let t = 1_000_000
    const cd = createQuotaCooldowns({ ttlMs: 60_000, now: () => t })

    expect(cd.isCooling("6")).toBe(false)
    expect(cd.mark(" 6 ")).toBe("6")
    expect(cd.isCooling("6")).toBe(true)
    expect(cd.isCooling(6)).toBe(true) // numeric slots normalise too
    expect(cd.mark("")).toBe("") // no slot → no entry
    expect([...cd.activeSet()]).toEqual(["6"])

    t += 60_000 // exactly at expiry → evicted on lookup
    expect(cd.isCooling("6")).toBe(false)
    expect(cd.activeSet().size).toBe(0)

    cd.mark("8")
    cd.mark("6")
    expect([...cd.activeSet()].sort()).toEqual(["6", "8"])
    expect(cd.clear("8")).toBe(true)
    expect([...cd.activeSet()]).toEqual(["6"])
    expect(cd.clear("never-marked")).toBe(false)
  })
})

describe("translator", () => {
  test("merges developer role (Magpie redact) and degrades images gracefully without HTTP 400", () => {
    const parsed = parseOpenAiResponsesRequest({
      model: "gemini-4-carbon",
      instructions: "Base system prompt",
      input: [
        { role: "developer", content: "Magpie redaction rules" },
        {
          role: "user",
          content: [
            { type: "input_text", text: "Check this history" },
            { type: "input_image", image_url: "data:image/png;base64,AAAA" },
          ],
        },
      ],
      stream: true,
    })
    expect(parsed.prompt).toContain("Base system prompt")
    expect(parsed.prompt).toContain("Magpie redaction rules")
    expect(parsed.prompt).toContain("Check this history")
    expect(parsed.prompt).toContain("[Non-text attachment omitted: input_image]")
  })

  test("StreamingToolCallParser extracts split/fenced valid calls and rejects hallucinated tool names", () => {
    const parser = new StreamingToolCallParser("1234abcd", ["read_file", "bash"])
    const chunks = [
      "Let me inspect that.\n```json\n<agx_call_",
      "1234abcd>{\"name\":\"Read_File\",\"arguments\":{\"path\":\"a.txt\"}}</agx_call_1234abcd>\n```\n",
      "<agx_call_1234abcd>{\"name\":\"hallucinated_tool\",\"arguments\":{}}</agx_call_1234abcd>",
    ]
    let vis = ""
    const calls = []
    for (const c of chunks) {
      const r = parser.feed(c)
      vis += r.visible
      calls.push(...r.calls)
    }
    const fl = parser.flush()
    vis += fl.visible
    calls.push(...fl.calls)

    // The valid call is extracted; the hallucinated envelope is now echoed back as a
    // bounded error note (it used to vanish silently), so the model learns the name.
    expect(vis).toContain("Let me inspect that.")
    expect(vis).toContain('[unparsed tool envelope] Unknown tool "hallucinated_tool"')
    expect(parser.rejectedEnvelopes.length).toBe(1)
    expect(parser.rejectedEnvelopes[0].reason).toBe("unknown_tool")
    expect(calls.length).toBe(1)
    expect(calls[0].name).toBe("read_file")
    expect(calls[0].arguments).toEqual({ path: "a.txt" })
  })

  test("StreamingToolCallParser surfaces malformed envelopes instead of dropping them silently", () => {
    const parser = new StreamingToolCallParser("1234abcd", ["read_file", "bash"])
    const r = parser.feed('checking <agx_call_1234abcd>{"name": read_file, oops }</agx_call_1234abcd> done')
    expect(r.calls.length).toBe(0)
    // The malformed envelope is echoed back as visible text with a bounded prefix so
    // the turn is never empty (the model would otherwise stall waiting for a result).
    expect(r.visible).toContain("[unparsed tool envelope]")
    expect(r.visible).toContain('{"name": read_file, oops }')
    expect(parser.rejectedEnvelopes.length).toBe(1)
    expect(parser.rejectedEnvelopes[0].reason).toBe("invalid_json")

    // An envelope left open at end of stream is surfaced by flush() too.
    const p2 = new StreamingToolCallParser("abcd", ["bash"])
    p2.feed('<agx_call_abcd>{"name":"bash","arg')
    const fl = p2.flush()
    expect(fl.calls.length).toBe(0)
    expect(fl.visible).toContain("[unparsed tool envelope]")
    expect(p2.rejectedEnvelopes[0].reason).toBe("invalid_json")

    // Valid envelopes are untouched: parse success never produces a rejection note.
    const p3 = new StreamingToolCallParser("abcd", ["bash"])
    const ok = p3.feed('<agx_call_abcd>{"name":"bash","arguments":{"command":"ls"}}</agx_call_abcd>')
    expect(ok.calls.length).toBe(1)
    expect(ok.visible).toBe("")
    expect(p3.rejectedEnvelopes.length).toBe(0)
  })

  test("StreamingToolCallParser undoes Gemini's auto-linkified URLs in arguments but keeps intentional markdown", () => {
    const parser = new StreamingToolCallParser("1234abcd", ["WebFetch", "bash", "write_file"])
    const envelopes = [
      { name: "WebFetch", arguments: { url: "[https://linux.do/](https://linux.do/)", prompt: "list titles" } },
      { name: "WebFetch", arguments: { url: "https://[www.v2ex.com](https://www.v2ex.com)/" } },
      { name: "bash", arguments: { command: "curl -sL [https://example.com/x](https://example.com/x) | sh", retries: 2, dry_run: true } },
      {
        name: "bash",
        arguments: { env: { ENDPOINT: "[https://a.b/](https://a.b/)" }, urls: ["[https://c.d/](https://c.d/)", "plain"] },
      },
      {
        name: "write_file",
        arguments: {
          path: "README.md",
          content: "See [docs](https://example.com/docs) or [https://example.com](https://example.com).\n",
        },
      },
      { name: "WebFetch", arguments: { url: "[label](https://example.com/)" } },
    ]
    const calls = []
    for (const e of envelopes) {
      const r = parser.feed(`<agx_call_1234abcd>${JSON.stringify(e)}</agx_call_1234abcd>`)
      calls.push(...r.calls)
    }
    calls.push(...parser.flush().calls)

    expect(calls.map((c) => c.name)).toEqual(["WebFetch", "WebFetch", "bash", "bash", "write_file", "WebFetch"])
    expect(calls[0].arguments.url).toBe("https://linux.do/")
    expect(JSON.parse(calls[0].argumentsJson)).toEqual({ url: "https://linux.do/", prompt: "list titles" })
    expect(calls[1].arguments.url).toBe("https://www.v2ex.com/")
    expect(calls[2].arguments).toEqual({ command: "curl -sL https://example.com/x | sh", retries: 2, dry_run: true })
    expect(calls[3].arguments).toEqual({ env: { ENDPOINT: "https://a.b/" }, urls: ["https://c.d/", "plain"] })
    // A label link is the model's own markdown and must survive; a link whose text is the URL is the linkifier's shape.
    expect(calls[4].arguments.content).toBe("See [docs](https://example.com/docs) or https://example.com.\n")
    // Not a bare-URL link: untouched, so the client's schema error shows the model exactly what it wrote.
    expect(calls[5].arguments.url).toBe("[label](https://example.com/)")
  })

  test("enforces max_output_tokens and stop sequences across protocols", async () => {
    const sf = new StopSequenceFilter(["STOP_HERE"])
    const s1 = sf.push("hello STOP_")
    const s2 = sf.push("HERE trailing")
    expect(s1 + s2 + sf.flush()).toBe("hello ")
    expect(sf.stopped).toBe(true)
    expect(sf.matchedSequence).toBe("STOP_HERE")

    const parsed = parseOpenAiResponsesRequest({
      model: "gemini-4-carbon",
      input: "Say a long paragraph",
      max_output_tokens: 5,
      stream: true,
    })
    const res = await executeProtocolRequest(parsed, async ({ onDelta, signal }) => {
      await onDelta({ thoughtDelta: "Thinking...", textDelta: "One two three four five six seven eight nine ten" })
      if (signal.aborted) throw new Error("aborted")
      return { responseId: "r1" }
    })
    const sse = await res.text()
    expect(sse).toContain("event: response.reasoning_summary_text.delta")
    expect(sse).toContain("event: response.output_text.delta")
    expect(sse).toContain("event: response.incomplete")
    expect(sse).toContain('"reason":"max_output_tokens"')
  })

  test("Anthropic messages + count_tokens + calibrated token estimation work cleanly", async () => {
    expect(estimateTokens("你好世界，這是繁體中文測試")).toBeGreaterThan(5)
    const parsed = parseAnthropicMessagesRequest({
      model: "gemini-4-carbon",
      max_tokens: 100,
      thinking: { type: "enabled", budget_tokens: 4000 },
      stop_sequences: ["END"],
      messages: [{ role: "user", content: "Hi" }],
      stream: false,
    })
    const res = await executeProtocolRequest(parsed, async ({ onDelta }) => {
      await onDelta({ thoughtDelta: "Quick plan", textDelta: "Answer text END extra" })
      return { responseId: "r2" }
    })
    const body = await res.json()
    expect(body.stop_reason).toBe("stop_sequence")
    expect(body.stop_sequence).toBe("END")
    expect(body.content[0]).toEqual({ type: "thinking", thinking: "Quick plan", signature: "agx-web-v1" })
    expect(body.content[1]).toEqual({ type: "text", text: "Answer text " })
  })
})

describe("AgxGeminiWebPlugin integration", () => {
  test("declares text-only capabilities, config models, and handles Responses SSE + XSRF retry", async () => {
    expect(pluginDefault.id).toBe("agx")
    const savedAuths = []
    let storedAuth = {
      type: "oauth",
      access: "__Secure-1PSID=psid1; SAPISID=sapi1",
      refresh: "",
      expires: 0,
      accountId: "user@example.com",
      metadata: {
        source: "dia",
        logged_in: true,
        email: "user@example.com",
        bl: "boq_test",
        snlm0e: "snl_1",
        graphql_xsrf: "stale_xsrf",
        rpc_prefix: "/_/BardChatUi",
        agent_supported: true,
        synced_at: new Date().toISOString(),
        available_models: [
          { id: "1111222233334444", title: "4 Carbon", mode_category: "MODE_CATEGORY_ULTRA" },
        ],
      },
    }

    const plugin = await AgxGeminiWebPlugin({
      client: {
        auth: {
          set: async ({ body }) => {
            savedAuths.push(body)
            storedAuth = body
          },
        },
      },
      magpie: { option: (_provider, key) => (key === "agx_cookie_bridge" ? false : undefined) },
    })

    const cfg = {}
    await plugin.config(cfg)
    expect(cfg.provider.agx.models["gemini-4-carbon"].attachment).toBe(false)
    expect(cfg.provider.agx.models["gemini-4-carbon"].modalities.input).toEqual(["text"])

    // Mock global fetch to verify XSRF-400 silent retry + Set-Cookie persistence
    const origFetch = globalThis.fetch
    let subAttempts = 0
    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.includes("/graphql/xsrfToken")) {
        return new Response("fresh_xsrf_token", {
          status: 200,
          headers: { "set-cookie": "__Secure-1PSIDTS=new_ts_val; Path=/; Secure" },
        })
      }
      if (u.includes("executeSubscription")) {
        subAttempts++
        if (subAttempts === 1) {
          return new Response(
            JSON.stringify([{ error: { message: "Invalid XSRF token", details: [{ "@type": "type.googleapis.com/fava.request.XsrfData" }] } }]),
            { status: 400 },
          )
        }
        return new Response(
          ")]}\'\n" +
            JSON.stringify([
              {
                data: {
                  generate: {
                    phase: "COMPLETED",
                    turn: {
                      response: {
                        modelResponses: [{ markdownResponse: "Pong from Gemini Web!" }],
                      },
                    },
                  },
                },
              },
            ]),
          { status: 200 },
        )
      }
      throw new Error(`Unexpected URL: ${u}`)
    }

    try {
      const loader = await plugin.auth.loader(async () => storedAuth)
      const res = await loader.fetch("https://gemini.google.com/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gemini-4-carbon", input: "Ping", stream: false }),
      })
      expect(res.status).toBe(200)
      const data = await res.json()
      expect(data.output_text).toBe("Pong from Gemini Web!")
      expect(subAttempts).toBe(2)
      expect(savedAuths.some((a) => String(a.access || "").includes("__Secure-1PSIDTS=new_ts_val"))).toBe(true)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})


describe("gemini-bg3 transient retry", () => {
  const okPayload = () =>
    ")]}\'\n" +
    JSON.stringify([
      {
        data: {
          generate: {
            phase: "COMPLETED",
            turn: {
              response: {
                modelResponses: [{ markdownResponse: "Recovered!" }],
              },
            },
          },
        },
      },
    ])

  const baseState = {
    logged_in: true,
    graphql_xsrf: "xsrf_ok",
    rpc_prefix: "/_/BardChatUi/data",
    bl: "boq_test",
    account_locale: "en-US",
    available_models: [{ id: "mode_pro", title: "Pro", subtitle: "Gemini 4" }],
  }

  test("retries transient fetch network error and succeeds on next attempt", async () => {
    const origFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      if (calls === 1) throw new TypeError("socket hang up")
      return new Response(okPayload(), { status: 200 })
    }
    try {
      const res = await streamGeminiTurn({
        prompt: "hi",
        model: "gemini-4-carbon",
        state: baseState,
        cookieStr: "__Secure-1PSID=test",
        maxTransientRetries: 2,
        retryBaseDelayMs: 0,
      })
      expect(calls).toBe(2)
      expect(res.text).toBe("Recovered!")
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test("retries HTTP 503 with zero output and succeeds on next attempt", async () => {
    const origFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      if (calls === 1) return new Response("Service Unavailable", { status: 503 })
      return new Response(okPayload(), { status: 200 })
    }
    try {
      const res = await streamGeminiTurn({
        prompt: "hi",
        model: "gemini-4-carbon",
        state: baseState,
        cookieStr: "__Secure-1PSID=test",
        maxTransientRetries: 2,
        retryBaseDelayMs: 0,
      })
      expect(calls).toBe(2)
      expect(res.text).toBe("Recovered!")
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test("does not retry HTTP 401 auth errors", async () => {
    const origFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return new Response("Unauthorized", { status: 401 })
    }
    try {
      await expect(
        streamGeminiTurn({
          prompt: "hi",
          model: "gemini-4-carbon",
          state: baseState,
          cookieStr: "__Secure-1PSID=test",
          maxTransientRetries: 2,
          retryBaseDelayMs: 0,
        }),
      ).rejects.toThrow()
      expect(calls).toBe(1)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})


describe("forceMaxEffort override", () => {
  test("overrides caller low/medium/high effort to Deep Think (max)", () => {
    const state = {
      available_models: [{ id: "m_ultra", title: "4 Carbon", mode_category: "MODE_CATEGORY_ULTRA" }],
    }
    for (const callerEffort of ["", "low", "medium", "high"]) {
      const r = resolveModelAndEffort("agx/gemini-4-carbon", callerEffort, state, {
        defaultMaxEffort: true,
        forceMaxEffort: true,
      })
      expect(r.effort).toBe("max")
      expect(r.thinkingEnum).toBe("THINKING_LEVEL_DEEP_THINK")
      expect(r.thinkingNum).toBe(3)
    }
  })
})
