/**
 * Tri-protocol translator (OpenAI Responses, OpenAI Chat Completions, Anthropic Messages)
 * for Gemini Web BG3 with hardened nonce tool-calling, calibrated token estimation,
 * max_output_tokens/stop-sequence enforcement, and graceful non-text fallback.
 */

import crypto from "node:crypto"
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_OUTPUT_TOKENS } from "./constants.mjs"

// ============================================================================
// Calibrated SentencePiece/BPE token estimator
// ============================================================================

const TOKEN_SCAN_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+|[A-Za-z]+|\d+|\s+|[^\sA-Za-z0-9\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g

export function estimateTokens(text) {
  const s = String(text || "")
  if (!s) return 0
  let count = 0
  for (const m of s.matchAll(TOKEN_SCAN_RE)) {
    const seg = m[0]
    const ch = seg.charCodeAt(0)
    if (ch >= 0x3040 && ch <= 0xd7af) {
      // CJK / Hangul / Kana: SentencePiece typically averages ~0.72 tokens/char
      count += Math.max(1, Math.round(seg.length * 0.72))
    } else if ((ch >= 0x41 && ch <= 0x5a) || (ch >= 0x61 && ch <= 0x7a)) {
      count += Math.max(1, Math.ceil(seg.length / 4.2))
    } else if (ch >= 0x30 && ch <= 0x39) {
      count += Math.max(1, Math.ceil(seg.length / 3))
    } else if (/^\s+$/.test(seg)) {
      count += Math.max(0, Math.floor(seg.length / 4))
    } else {
      count += Math.max(1, Math.ceil(seg.length / 2))
    }
  }
  return Math.max(1, count)
}

function outputLimitCheck(limit) {
  // These call sites only append visible text. One more UTF-16 code unit can add
  // at most one token (even when extending a segment), so skip impossible hits.
  let nextLength = limit
  return text => {
    if (!limit || text.length < nextLength) return false
    const remaining = limit - estimateTokens(text)
    if (remaining <= 0) return true
    nextLength = text.length + remaining
    return false
  }
}

// ============================================================================
// Stop sequence & output token limit filters
// ============================================================================

export class StopSequenceFilter {
  constructor(stopSequences = []) {
    this.stops = (Array.isArray(stopSequences) ? stopSequences : []).filter((s) => typeof s === "string" && s.length > 0)
    this.maxLen = this.stops.reduce((m, s) => Math.max(m, s.length), 0)
    this.buf = ""
    this.stopped = false
    this.matchedSequence = null
  }

  push(chunk) {
    if (this.stopped || !chunk) return ""
    if (!this.stops.length) return chunk
    this.buf += chunk

    let bestIdx = -1
    let bestStop = null
    for (const seq of this.stops) {
      const idx = this.buf.indexOf(seq)
      if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
        bestIdx = idx
        bestStop = seq
      }
    }
    if (bestIdx !== -1) {
      const out = this.buf.slice(0, bestIdx)
      this.buf = ""
      this.stopped = true
      this.matchedSequence = bestStop
      return out
    }

    const keep = this.maxLen - 1
    if (keep <= 0) {
      const out = this.buf
      this.buf = ""
      return out
    }
    if (this.buf.length > keep) {
      const out = this.buf.slice(0, this.buf.length - keep)
      this.buf = this.buf.slice(this.buf.length - keep)
      return out
    }
    return ""
  }

  flush() {
    if (this.stopped) return ""
    const out = this.buf
    this.buf = ""
    return out
  }
}

// ============================================================================
// Hardened client-side tool-calling protocol (per-turn nonce + strict allowlist)
// ============================================================================

export function newToolNonce() {
  return crypto.randomBytes(4).toString("hex")
}

export function makeToolTags(nonce) {
  if (!nonce) return ["", ""]
  return [`<agx_call_${nonce}>`, `</agx_call_${nonce}>`]
}

export function normalizeOpenAiTools(tools, legacyFunctions = null, toolChoice = null) {
  let mode = "auto"
  let forcedName = ""
  if (typeof toolChoice === "string") {
    const low = toolChoice.trim().toLowerCase()
    if (low === "none") return { tools: [], mode: "none", forcedName: "" }
    if (low === "required" || low === "any") mode = "required"
  } else if (toolChoice && typeof toolChoice === "object") {
    const t = String(toolChoice.type || "").trim().toLowerCase()
    if (t === "none") return { tools: [], mode: "none", forcedName: "" }
    if (t === "required" || t === "any") mode = "required"
    else if (t === "function") {
      const name = String(toolChoice.function?.name || toolChoice.name || "").trim()
      if (name) {
        mode = "forced"
        forcedName = name
      }
    } else if (toolChoice.name) {
      mode = "forced"
      forcedName = String(toolChoice.name).trim()
    }
  }

  const rawList = [
    ...(Array.isArray(tools) ? tools : []),
    ...(Array.isArray(legacyFunctions) ? legacyFunctions : []),
  ]
  const normalized = []
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue
    const tType = String(item.type || "function").trim().toLowerCase()
    let name = ""
    let description = ""
    let parameters = { type: "object", properties: {} }
    if (tType === "function" && item.function && typeof item.function === "object") {
      name = String(item.function.name || "").trim()
      description = String(item.function.description || "").trim()
      if (item.function.parameters && typeof item.function.parameters === "object") {
        parameters = item.function.parameters
      }
    } else if (tType === "function" || tType === "custom" || item.name) {
      name = String(item.name || "").trim()
      description = String(item.description || "").trim()
      if (item.parameters && typeof item.parameters === "object") {
        parameters = item.parameters
      }
    }
    if (!name) continue
    normalized.push({ name, description, parameters })
  }
  return { tools: normalized, mode, forcedName }
}

export function normalizeAnthropicTools(tools, toolChoice = null) {
  let mode = "auto"
  let forcedName = ""
  if (toolChoice && typeof toolChoice === "object") {
    const t = String(toolChoice.type || "").trim().toLowerCase()
    if (t === "none") return { tools: [], mode: "none", forcedName: "" }
    if (t === "any") mode = "required"
    else if (t === "tool" && toolChoice.name) {
      mode = "forced"
      forcedName = String(toolChoice.name).trim()
    }
  }
  const normalized = []
  for (const item of Array.isArray(tools) ? tools : []) {
    if (!item || typeof item !== "object") continue
    const name = String(item.name || "").trim()
    if (!name) continue
    const description = String(item.description || "").trim()
    const parameters =
      item.input_schema && typeof item.input_schema === "object"
        ? item.input_schema
        : { type: "object", properties: {} }
    normalized.push({ name, description, parameters })
  }
  return { tools: normalized, mode, forcedName }
}

export function buildToolProtocolDirective(tools, { nonce, mode = "auto", forcedName = "" }) {
  if (!tools.length || !nonce || mode === "none") return ""
  const [openTag, closeTag] = makeToolTags(nonce)
  const lines = [
    "[Client-Side Tool Execution Protocol]",
    "The caller provides external tools running on the user's local machine (NOT inside your own cloud container).",
    "Rules:",
    "1. NEVER simulate these client tools in your own sandbox, and NEVER fabricate tool results.",
    `2. To call a client tool, output raw valid JSON inside exact tags ${openTag} and ${closeTag} (do NOT wrap the tags in markdown fences):`,
    `   ${openTag}{"name":"TOOL_NAME","arguments":{"arg1":"val1"}}${closeTag}`,
    "3. Use ONLY exact tool names from the Available Client Tools list below. You may emit multiple envelopes in one turn if needed. STOP immediately after the last closing tag and wait for [Tool Result].",
    "4. If no tool is needed, reply normally without emitting those tags.",
  ]
  if (mode === "forced" && forcedName) {
    lines.push(`5. MANDATORY FOR THIS TURN: You MUST invoke tool "${forcedName}" using ${openTag}...${closeTag}.`)
  } else if (mode === "required") {
    lines.push(`5. MANDATORY FOR THIS TURN: You MUST invoke at least one available tool using ${openTag}...${closeTag}.`)
  }
  lines.push(`Available Client Tools: ${JSON.stringify(tools)}`)
  return lines.join("\n")
}

// Returns `{ call }` on success, or `{ call: null, reason, name }` describing why the
// envelope was rejected, so callers can surface it to the model instead of dropping it.
function parseSingleToolCallJson(rawInner, allowedNamesSet, idPrefix = "call_") {
  let text = String(rawInner || "").trim()
  if (!text) return { call: null, reason: "empty", name: "" }
  if (text.startsWith("```")) {
    text = text.replace(/^```[a-zA-Z0-9_-]*\s*/, "").replace(/\s*```$/, "").trim()
  }
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    const first = text.indexOf("{")
    const last = text.lastIndexOf("}")
    if (first !== -1 && last > first) {
      try {
        parsed = JSON.parse(text.slice(first, last + 1))
      } catch {}
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { call: null, reason: "invalid_json", name: "" }

  let name = String(parsed.name || parsed.tool || parsed.function || "").trim()
  if (!name) return { call: null, reason: "missing_name", name: "" }

  // Strict allowlist enforcement: case-correct if matched, reject hallucinated tools
  if (allowedNamesSet && allowedNamesSet.size > 0) {
    if (!allowedNamesSet.has(name)) {
      const lower = name.toLowerCase()
      let matched = ""
      for (const candidate of allowedNamesSet) {
        if (candidate.toLowerCase() === lower) {
          matched = candidate
          break
        }
      }
      if (!matched) return { call: null, reason: "unknown_tool", name }
      name = matched
    }
  }

  let rawArgs = parsed.arguments ?? parsed.input ?? parsed.args ?? parsed.parameters ?? {}
  if (typeof rawArgs === "string") {
    try {
      rawArgs = JSON.parse(rawArgs)
    } catch {
      rawArgs = { raw: rawArgs }
    }
  }
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    rawArgs = { value: rawArgs }
  }

  const args = unwrapAutoLinks(rawArgs)
  return {
    call: {
      id: `${idPrefix}${crypto.randomBytes(12).toString("hex")}`,
      name,
      arguments: args,
      argumentsJson: JSON.stringify(args),
    },
    reason: "",
    name: "",
  }
}

// Gemini web renders every bare URL in `markdownResponse` as a markdown link
// (`https://x/` arrives as `[https://x/](https://x/)`) and the model cannot opt out, so a URL
// written as a plain string inside a tool envelope reaches strict client schemas (e.g. `format: url`)
// already linkified. The model then retries blindly and loops. Only the linkifier's own shapes are
// undone, so markdown the model wrote on purpose (a README body with `[label](https://...)`) is
// left as is; a link whose text is the URL itself is treated as the linkifier even inside commands.
const AUTO_LINK_WHOLE_RE = /^\s*\[(https?:\/\/[^\]\s]*)\]\(\s*https?:\/\/[^)\s]+\s*(?:"[^"]*")?\)\s*$/
const AUTO_LINK_IN_URL_RE = /\[([^\][()]*)\]\(\s*https?:\/\/[^)\s]+\s*(?:"[^"]*")?\)/g
const AUTO_LINK_MIRROR_RE = /\[(https?:\/\/[^)\s]+)\]\(\s*\1\s*(?:"[^"]*")?\)/g

export function unwrapAutoLinks(value) {
  if (typeof value === "string") {
    const whole = value.match(AUTO_LINK_WHOLE_RE)
    if (whole) return whole[1]
    if (/^\s*https?:\/\//.test(value)) return value.replace(AUTO_LINK_IN_URL_RE, "$1")
    return value.replace(AUTO_LINK_MIRROR_RE, "$1")
  }
  if (Array.isArray(value)) return value.map(unwrapAutoLinks)
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) value[key] = unwrapAutoLinks(value[key])
    return value
  }
  return value
}

const DANGLING_OPEN_FENCE_RE = /(?:^|\n)```(?:[a-zA-Z0-9_-]{0,16})?[ \t]*\r?\n?$/
const PARTIAL_TAIL_FENCE_RE = /(?:^|\n)`{1,3}(?:[a-zA-Z0-9_-]{0,16})?[ \t]*\r?\n?$/
const LEADING_CLOSE_FENCE_RE = /^[ \t]*\r?\n?```[ \t]*\r?\n?/

export class StreamingToolCallParser {
  constructor(nonce, allowedToolNames = [], idPrefix = "call_") {
    this.nonce = nonce || ""
    this.allowedNames = new Set(allowedToolNames || [])
    this.idPrefix = idPrefix
    const [openTag, closeTag] = makeToolTags(this.nonce)
    this.openTag = openTag
    this.closeTag = closeTag
    this.buf = ""
    this.inTag = false
    this.eatClosingFence = false
    this.allCalls = []
    // Every envelope whose content failed to parse, for upstream logging. The bounded
    // preview keeps cookie-free fingerprints only, never the full body.
    this.rejectedEnvelopes = []
  }

  // A dropped envelope makes the model stall waiting for a tool result → empty turn.
  // Echo a bounded, prefixed note back as visible text so the failure is observable
  // (and, for unknown tool names, the model learns the name is wrong instead of looping).
  _recordRejectedEnvelope(rejection, inner) {
    const trimmed = String(inner || "").trim()
    const note =
      rejection.reason === "unknown_tool"
        ? `[unparsed tool envelope] Unknown tool "${rejection.name}". Use only: ${[...this.allowedNames].join(", ")}.`
        : `[unparsed tool envelope] ${trimmed.slice(0, 500)}`
    this.rejectedEnvelopes.push({ reason: rejection.reason, name: rejection.name || "", preview: trimmed.slice(0, 120) })
    return note + "\n"
  }

  feed(chunk) {
    if (!chunk) return { visible: "", calls: [] }
    if (!this.openTag) return { visible: chunk, calls: [] }

    this.buf += chunk
    let visible = ""
    const calls = []

    while (true) {
      if (!this.inTag) {
        if (this.eatClosingFence) {
          const m = this.buf.match(LEADING_CLOSE_FENCE_RE)
          if (m) {
            this.buf = this.buf.slice(m[0].length)
            this.eatClosingFence = false
          } else if (this.buf.length > 0 && !/^[ \t\r\n`]*$/.test(this.buf)) {
            this.eatClosingFence = false
          } else if (this.buf.length < 16) {
            break
          } else {
            this.eatClosingFence = false
          }
        }

        const openIdx = this.buf.indexOf(this.openTag)
        if (openIdx !== -1) {
          let before = this.buf.slice(0, openIdx)
          const fenceMatch = before.match(DANGLING_OPEN_FENCE_RE)
          if (fenceMatch) {
            before = before.slice(0, before.length - fenceMatch[0].length)
            this.eatClosingFence = true
          }
          visible += before
          this.buf = this.buf.slice(openIdx + this.openTag.length)
          this.inTag = true
          continue
        }

        // Hold back any suffix that could be the prefix of openTag (plus an immediately
        // preceding markdown opening fence) or a standalone partial fence at the tail.
        let hold = 0
        const maxPrefix = Math.min(this.buf.length, this.openTag.length - 1)
        for (let k = maxPrefix; k >= 1; k--) {
          if (this.openTag.startsWith(this.buf.slice(-k))) {
            hold = k
            const beforePrefix = this.buf.slice(0, this.buf.length - k)
            const fenceBeforePrefix = beforePrefix.match(DANGLING_OPEN_FENCE_RE)
            if (fenceBeforePrefix) {
              hold += fenceBeforePrefix[0].length
            }
            break
          }
        }
        if (hold === 0) {
          const tailFence = this.buf.match(PARTIAL_TAIL_FENCE_RE)
          if (tailFence) {
            hold = tailFence[0].length
          }
        }

        if (this.buf.length > hold) {
          visible += this.buf.slice(0, this.buf.length - hold)
          this.buf = this.buf.slice(this.buf.length - hold)
        }
        break
      } else {
        const closeIdx = this.buf.indexOf(this.closeTag)
        if (closeIdx === -1) break
        const inner = this.buf.slice(0, closeIdx)
        this.buf = this.buf.slice(closeIdx + this.closeTag.length)
        this.inTag = false

        const tc = parseSingleToolCallJson(inner, this.allowedNames, this.idPrefix)
        if (tc.call) {
          calls.push(tc.call)
          this.allCalls.push(tc.call)
        } else if (tc.reason !== "empty" && String(inner).trim()) {
          visible += this._recordRejectedEnvelope(tc, inner)
        }
      }
    }

    return { visible, calls }
  }

  flush() {
    if (!this.openTag) return { visible: "", calls: [] }
    let visible = ""
    const calls = []
    if (this.inTag) {
      const tc = parseSingleToolCallJson(this.buf, this.allowedNames, this.idPrefix)
      if (tc.call) {
        calls.push(tc.call)
        this.allCalls.push(tc.call)
      } else if (tc.reason !== "empty" && String(this.buf).trim()) {
        visible += this._recordRejectedEnvelope(tc, this.buf)
      }
      this.buf = ""
      this.inTag = false
    } else if (this.buf) {
      if (this.eatClosingFence) {
        this.buf = this.buf.replace(LEADING_CLOSE_FENCE_RE, "")
        this.eatClosingFence = false
      }
      visible = this.buf
      this.buf = ""
    }
    return { visible, calls }
  }
}

// ============================================================================
// Content flattening & prompt compilation (OpenAI Chat / Responses / Anthropic)
// ============================================================================

function flattenOpenAiContent(content) {
  if (content == null) return ""
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    const parts = []
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item)
      } else if (item && typeof item === "object") {
        const t = String(item.type || "text").trim().toLowerCase()
        if ((t === "text" || t === "input_text" || t === "output_text") && typeof item.text === "string") {
          parts.push(item.text)
        } else if (t === "refusal" && typeof item.refusal === "string") {
          parts.push(item.refusal)
        } else if (t === "image_url" || t === "input_image" || t === "input_audio" || t === "file") {
          // Graceful degradation instead of crashing threads that previously used a vision model
          parts.push(`[Non-text attachment omitted: ${t}]`)
        }
      }
    }
    return parts.join("\n")
  }
  if (typeof content === "object" && typeof content.text === "string") return content.text
  return String(content)
}

function flattenAnthropicContent(blocks) {
  if (blocks == null) return ""
  if (typeof blocks === "string") return blocks
  if (!Array.isArray(blocks)) return String(blocks)
  const parts = []
  for (const b of blocks) {
    if (typeof b === "string") {
      parts.push(b)
    } else if (b && typeof b === "object") {
      const t = String(b.type || "text").trim().toLowerCase()
      if (t === "text" && typeof b.text === "string") {
        parts.push(b.text)
      } else if (t === "document" && b.source?.type === "text" && typeof b.source.data === "string") {
        parts.push(b.source.data)
      } else if (t === "image" || t === "document") {
        parts.push(`[Non-text attachment omitted: ${t}]`)
      }
    }
  }
  return parts.join("\n")
}

function parseMaxOutputTokens(rawVal) {
  const n = Number(rawVal)
  if (!Number.isFinite(n) || n <= 0) return null
  return Math.min(Math.floor(n), DEFAULT_MAX_OUTPUT_TOKENS)
}

function compileMessagesPlan({
  messages,
  tools,
  toolMode,
  forcedTool,
  responseFormat,
  effort,
  includeThoughts,
  stopSequences,
  maxOutputTokens,
  stream,
  includeUsage,
  idPrefix,
}) {
  const nonce = tools.length ? newToolNonce() : ""
  const sysParts = []
  const turns = []

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue
    const role = String(msg.role || "user").trim().toLowerCase()
    const text = flattenOpenAiContent(msg.content)

    // Both `system` and `developer` (injected by Magpie redact) merge cleanly into System Instruction
    if (role === "system" || role === "developer") {
      if (text.trim()) sysParts.push(text.trim())
      continue
    }

    if (role === "assistant") {
      const segs = []
      if (text.trim()) segs.push(text)
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (!tc || typeof tc !== "object") continue
          const cid = String(tc.id || "")
          const fname = String(tc.function?.name || tc.name || "")
          const fargs = String(tc.function?.arguments || tc.arguments || "{}")
          segs.push(`[Assistant Tool Call id=${cid} name=${fname}]\n${fargs}`)
        }
      } else if (msg.function_call && typeof msg.function_call === "object") {
        segs.push(`[Assistant Tool Call name=${msg.function_call.name || ""}]\n${msg.function_call.arguments || "{}"}`)
      }
      if (segs.length) turns.push(["Model", segs.join("\n")])
      continue
    }

    if (role === "tool" || role === "function") {
      const cid = String(msg.tool_call_id || "")
      const tname = String(msg.name || "")
      let header = "[Tool Result"
      if (tname) header += ` name=${tname}`
      if (cid) header += ` id=${cid}`
      if (msg.is_error) header += " error=true"
      header += "]"
      turns.push(["Tool", `${header}\n${text}`])
      continue
    }

    if (text) turns.push(["User", text])
  }

  if (responseFormat && typeof responseFormat === "object") {
    const ftype = String(responseFormat.type || "").trim().toLowerCase()
    if (ftype === "json_object") {
      sysParts.push("Respond strictly with valid raw JSON (no markdown code fences or prose).")
    } else if (ftype === "json_schema") {
      const schema = responseFormat.json_schema?.schema || responseFormat.schema
      if (schema && typeof schema === "object") {
        sysParts.push(
          `Respond strictly with valid raw JSON matching this schema (no markdown fences): ${JSON.stringify(schema)}`,
        )
      } else {
        sysParts.push("Respond strictly with valid raw JSON (no markdown fences).")
      }
    }
  }

  // Provide concise length hint when caller asks for a small explicit max_output_tokens
  if (maxOutputTokens && maxOutputTokens <= 2048) {
    sysParts.push(`[Output Budget] Keep your final answer concise and within approximately ${maxOutputTokens} tokens.`)
  }

  const toolDir = buildToolProtocolDirective(tools, { nonce, mode: toolMode, forcedName: forcedTool })
  if (toolDir) sysParts.push(toolDir)

  if (!turns.length && !sysParts.length) {
    throw Object.assign(new Error("Request messages contain no usable text."), { status: 400, code: "invalid_request_error" })
  }

  const fullSys = sysParts.join("\n\n")
  let prompt = ""
  if (turns.length === 1 && turns[0][0] === "User" && !fullSys) {
    prompt = turns[0][1]
  } else {
    const blocks = []
    if (fullSys) blocks.push(`[System Instruction]\n${fullSys}`)
    if (turns.length === 1 && turns[0][0] === "User") {
      blocks.push(turns[0][1])
    } else {
      for (const [label, contentTxt] of turns) {
        blocks.push(`[${label}]\n${contentTxt}`)
      }
    }
    prompt = blocks.join("\n\n")
  }

  return {
    prompt,
    effort: effort || "",
    includeThoughts: Boolean(includeThoughts),
    stopSequences: stopSequences || [],
    maxOutputTokens,
    tools,
    toolNonce: nonce,
    allowedToolNames: tools.map((t) => t.name),
    stream: Boolean(stream),
    includeUsage: Boolean(includeUsage),
    idPrefix: idPrefix || "call_",
  }
}

export function parseOpenAiChatRequest(body, { streamThoughtsDefault = true } = {}) {
  if (!Array.isArray(body?.messages) || !body.messages.length) {
    throw Object.assign(new Error("Field 'messages' is required and must be a non-empty array."), {
      status: 400,
      code: "invalid_request_error",
    })
  }
  const { tools, mode: toolMode, forcedName: forcedTool } = normalizeOpenAiTools(
    body.tools,
    body.functions,
    "tool_choice" in body ? body.tool_choice : body.function_call,
  )

  let includeThoughts = streamThoughtsDefault
  if (body.include_reasoning === false || body.enable_thinking === false) includeThoughts = false

  let effort = String(body.reasoning_effort || body.reasoning?.effort || "").trim().toLowerCase()
  if (body.thinking && typeof body.thinking === "object") {
    const tt = String(body.thinking.type || "").toLowerCase()
    if (tt === "disabled") {
      includeThoughts = false
      if (!effort) effort = "low"
    } else if (!effort && typeof body.thinking.budget_tokens === "number") {
      const b = body.thinking.budget_tokens
      effort = b <= 2048 ? "low" : b <= 8192 ? "medium" : b <= 24576 ? "high" : "max"
    }
  }

  const stops =
    typeof body.stop === "string"
      ? [body.stop]
      : Array.isArray(body.stop)
        ? body.stop.filter((s) => typeof s === "string" && s)
        : []

  const maxOutputTokens = parseMaxOutputTokens(body.max_completion_tokens ?? body.max_tokens)

  return {
    protocol: "chat",
    model: String(body.model || ""),
    ...compileMessagesPlan({
      messages: body.messages,
      tools,
      toolMode,
      forcedTool,
      responseFormat: body.response_format,
      effort,
      includeThoughts,
      stopSequences: stops,
      maxOutputTokens,
      stream: Boolean(body.stream),
      includeUsage: Boolean(body.stream_options?.include_usage),
      idPrefix: "call_",
    }),
  }
}

export function parseOpenAiResponsesRequest(body, { streamThoughtsDefault = true } = {}) {
  const messages = []
  if (typeof body?.instructions === "string" && body.instructions.trim()) {
    messages.push({ role: "system", content: body.instructions.trim() })
  }

  const rawInput = body?.input
  if (typeof rawInput === "string") {
    messages.push({ role: "user", content: rawInput })
  } else if (Array.isArray(rawInput)) {
    for (const item of rawInput) {
      if (typeof item === "string") {
        messages.push({ role: "user", content: item })
        continue
      }
      if (!item || typeof item !== "object") continue
      const itype = String(item.type || "").trim().toLowerCase()
      if (itype === "function_call") {
        messages.push({
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: String(item.call_id || item.id || ""),
              type: "function",
              function: {
                name: String(item.name || ""),
                arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments || {}),
              },
            },
          ],
        })
      } else if (itype === "function_call_output") {
        const outTxt = typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "")
        messages.push({
          role: "tool",
          tool_call_id: String(item.call_id || ""),
          content: outTxt,
        })
      } else if (itype === "reasoning") {
        continue
      } else {
        const role = String(item.role || "user").trim().toLowerCase()
        messages.push({ role, content: item.content ?? "" })
      }
    }
  } else {
    throw Object.assign(new Error("Field 'input' is required in /v1/responses request."), {
      status: 400,
      code: "invalid_request_error",
    })
  }

  const { tools, mode: toolMode, forcedName: forcedTool } = normalizeOpenAiTools(body.tools, null, body.tool_choice)
  const effort = String(body.reasoning?.effort || body.reasoning_effort || "").trim().toLowerCase()
  const includeThoughts = streamThoughtsDefault && body.reasoning?.summary !== "none"
  const maxOutputTokens = parseMaxOutputTokens(body.max_output_tokens)

  let responseFormat = null
  if (body.text?.format && typeof body.text.format === "object") {
    const ft = String(body.text.format.type || "").toLowerCase()
    if (ft === "json_object") responseFormat = { type: "json_object" }
    else if (ft === "json_schema") responseFormat = { type: "json_schema", json_schema: body.text.format }
  }

  return {
    protocol: "responses",
    model: String(body.model || ""),
    ...compileMessagesPlan({
      messages,
      tools,
      toolMode,
      forcedTool,
      responseFormat,
      effort,
      includeThoughts,
      stopSequences: [],
      maxOutputTokens,
      stream: Boolean(body.stream),
      includeUsage: true,
      idPrefix: "call_",
    }),
  }
}

export function parseAnthropicMessagesRequest(body, { streamThoughtsDefault = true } = {}) {
  if (!Array.isArray(body?.messages) || !body.messages.length) {
    throw Object.assign(new Error("Field 'messages' is required and must be a non-empty array."), {
      status: 400,
      code: "invalid_request_error",
    })
  }

  const messages = []
  if (body.system) {
    const sysText = flattenAnthropicContent(body.system)
    if (sysText.trim()) messages.push({ role: "system", content: sysText.trim() })
  }

  for (const m of body.messages) {
    if (!m || typeof m !== "object") continue
    const role = String(m.role || "user").trim().toLowerCase()
    if (typeof m.content === "string") {
      messages.push({ role, content: m.content })
      continue
    }
    if (!Array.isArray(m.content)) continue

    const textParts = []
    const assistantCalls = []
    for (const blk of m.content) {
      if (!blk || typeof blk !== "object") continue
      const bt = String(blk.type || "text").toLowerCase()
      if (bt === "thinking" || bt === "redacted_thinking") continue
      if (bt === "text" && typeof blk.text === "string") {
        textParts.push(blk.text)
      } else if (bt === "tool_use") {
        assistantCalls.push({
          id: String(blk.id || ""),
          type: "function",
          function: { name: String(blk.name || ""), arguments: JSON.stringify(blk.input || {}) },
        })
      } else if (bt === "tool_result") {
        messages.push({
          role: "tool",
          tool_call_id: String(blk.tool_use_id || ""),
          is_error: Boolean(blk.is_error),
          content: flattenAnthropicContent(blk.content),
        })
      } else if (bt === "document" && blk.source?.type === "text" && typeof blk.source.data === "string") {
        textParts.push(blk.source.data)
      } else if (bt === "image" || bt === "document") {
        textParts.push(`[Non-text attachment omitted: ${bt}]`)
      }
    }
    if (textParts.length || assistantCalls.length) {
      messages.push({
        role,
        content: textParts.join("\n"),
        ...(assistantCalls.length ? { tool_calls: assistantCalls } : {}),
      })
    }
  }

  const { tools, mode: toolMode, forcedName: forcedTool } = normalizeAnthropicTools(body.tools, body.tool_choice)
  let includeThoughts = false
  let effort = String(body.output_config?.effort || "").trim().toLowerCase()
  if (body.thinking && typeof body.thinking === "object") {
    const tt = String(body.thinking.type || "").toLowerCase()
    if (tt === "enabled" || tt === "adaptive") {
      includeThoughts = streamThoughtsDefault
      if (!effort && typeof body.thinking.budget_tokens === "number") {
        const b = body.thinking.budget_tokens
        effort = b <= 2048 ? "low" : b <= 8192 ? "medium" : b <= 24576 ? "high" : "max"
      }
    }
  }

  const stops = Array.isArray(body.stop_sequences) ? body.stop_sequences.filter((s) => typeof s === "string" && s) : []
  const maxOutputTokens = parseMaxOutputTokens(body.max_tokens)

  return {
    protocol: "anthropic",
    model: String(body.model || ""),
    ...compileMessagesPlan({
      messages,
      tools,
      toolMode,
      forcedTool,
      responseFormat: null,
      effort,
      includeThoughts,
      stopSequences: stops,
      maxOutputTokens,
      stream: Boolean(body.stream),
      includeUsage: true,
      idPrefix: "toolu_",
    }),
  }
}

// ============================================================================
// Response builders (Models, Errors, Non-stream JSON, Streaming SSE)
// ============================================================================

export function buildModelsListResponse(models) {
  const created = 1767225600
  return {
    object: "list",
    data: models.map((m) => ({
      id: m.id,
      object: "model",
      type: "model",
      created,
      owned_by: "agx",
      display_name: m.name,
      context_window: m.context || DEFAULT_CONTEXT_WINDOW,
      max_input_tokens: m.context || DEFAULT_CONTEXT_WINDOW,
      max_output_tokens: m.output || DEFAULT_MAX_OUTPUT_TOKENS,
    })),
    has_more: false,
  }
}

export function buildProtocolErrorResponse(protocol, err) {
  const status = Number(err?.status) || 502
  const message = String(err?.message || err || "Upstream error")
  const code = String(err?.code || (status === 401 ? "authentication_error" : status === 429 ? "rate_limit_error" : "api_error"))
  const headers = { "content-type": "application/json; charset=utf-8" }
  if (err?.signIn === "expired") {
    headers["x-magpie-sign-in"] = "expired"
  }

  if (protocol === "anthropic") {
    const typeMap = {
      400: "invalid_request_error",
      401: "authentication_error",
      403: "permission_error",
      404: "not_found_error",
      429: "rate_limit_error",
      504: "overloaded_error",
    }
    return new Response(
      JSON.stringify({ type: "error", error: { type: typeMap[status] || "api_error", message } }),
      { status, headers },
    )
  }

  return new Response(
    JSON.stringify({ error: { message, type: code, code } }),
    { status, headers },
  )
}

function createSseStream(runner) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      const sendRaw = (str) => {
        try {
          controller.enqueue(encoder.encode(str))
        } catch {}
      }
      const sendEvent = (eventName, obj) => {
        const data = JSON.stringify(obj)
        sendRaw(eventName ? `event: ${eventName}\ndata: ${data}\n\n` : `data: ${data}\n\n`)
      }
      try {
        await runner({ sendEvent, sendRaw })
      } finally {
        try {
          controller.close()
        } catch {}
      }
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  })
}

/**
 * Executes a parsed protocol request against `runTurn(opts)` and returns a Web `Response`.
 */
export async function executeProtocolRequest(parsed, runTurn, { signal } = {}) {
  const canonicalModel = parsed.model || "gemini-auto"
  const createdTs = Math.floor(Date.now() / 1000)
  const promptTokens = estimateTokens(parsed.prompt)
  const reachedOutputLimit = outputLimitCheck(parsed.maxOutputTokens)

  // Non-streaming path
  if (!parsed.stream) {
    const ac = new AbortController()
    const onParent = () => ac.abort(signal?.reason || new DOMException("Aborted", "AbortError"))
    if (signal) {
      if (signal.aborted) throw signal.reason || new DOMException("Aborted", "AbortError")
      signal.addEventListener("abort", onParent, { once: true })
    }

    const stopFilter = new StopSequenceFilter(parsed.stopSequences)
    const tcParser = new StreamingToolCallParser(parsed.toolNonce, parsed.allowedToolNames, parsed.idPrefix)
    let answerText = ""
    let thoughtText = ""
    let hitMaxTokens = false

    try {
      const res = await runTurn({
        prompt: parsed.prompt,
        model: parsed.model,
        effort: parsed.effort,
        signal: ac.signal,
        onDelta: ({ thoughtDelta, textDelta }) => {
          if (thoughtDelta) thoughtText += thoughtDelta
          if (textDelta) {
            const f = stopFilter.push(textDelta)
            if (f) {
              const { visible } = tcParser.feed(f)
              if (visible) answerText += visible
            }
            if (stopFilter.stopped) {
              ac.abort(new Error("stop_sequence"))
              return
            }
            if (reachedOutputLimit(answerText)) {
              hitMaxTokens = true
              ac.abort(new Error("max_output_tokens"))
            }
          }
        },
      }).catch((err) => {
        if (stopFilter.stopped || hitMaxTokens) return { responseId: "" }
        throw err
      })

      const tail = stopFilter.flush()
      if (tail) {
        const { visible } = tcParser.feed(tail)
        if (visible) answerText += visible
      }
      const fl = tcParser.flush()
      if (fl.visible) answerText += fl.visible

      const calls = tcParser.allCalls
      const tTok = parsed.includeThoughts && thoughtText ? estimateTokens(thoughtText) : 0
      const cTok = estimateTokens(answerText) + calls.reduce((s, c) => s + estimateTokens(c.argumentsJson), 0)

      if (parsed.protocol === "chat") {
        const msg = {
          role: "assistant",
          content: answerText || !calls.length ? answerText : null,
          ...(parsed.includeThoughts && thoughtText ? { reasoning_content: thoughtText } : {}),
          ...(calls.length
            ? {
                tool_calls: calls.map((c) => ({
                  id: c.id,
                  type: "function",
                  function: { name: c.name, arguments: c.argumentsJson },
                })),
              }
            : {}),
        }
        const finishReason = calls.length ? "tool_calls" : hitMaxTokens ? "length" : "stop"
        return Response.json({
          id: `chatcmpl-${res?.responseId || crypto.randomBytes(12).toString("hex")}`,
          object: "chat.completion",
          created: createdTs,
          model: canonicalModel,
          choices: [{ index: 0, message: msg, finish_reason: finishReason }],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: cTok + tTok,
            total_tokens: promptTokens + cTok + tTok,
            completion_tokens_details: { reasoning_tokens: tTok },
          },
        })
      }

      if (parsed.protocol === "anthropic") {
        const content = []
        if (parsed.includeThoughts && thoughtText) {
          content.push({ type: "thinking", thinking: thoughtText, signature: "agx-web-v1" })
        }
        if (answerText || !calls.length) {
          content.push({ type: "text", text: answerText })
        }
        for (const c of calls) {
          content.push({ type: "tool_use", id: c.id, name: c.name, input: c.arguments })
        }
        const stopReason = calls.length
          ? "tool_use"
          : stopFilter.stopped
            ? "stop_sequence"
            : hitMaxTokens
              ? "max_tokens"
              : "end_turn"
        return Response.json({
          id: `msg_${crypto.randomBytes(12).toString("hex")}`,
          type: "message",
          role: "assistant",
          model: canonicalModel,
          content,
          stop_reason: stopReason,
          stop_sequence: stopFilter.matchedSequence,
          usage: { input_tokens: promptTokens, output_tokens: cTok + tTok },
        })
      }

      // OpenAI Responses non-stream
      const output = []
      if (parsed.includeThoughts && thoughtText) {
        output.push({
          id: `rs_${crypto.randomBytes(10).toString("hex")}`,
          type: "reasoning",
          summary: [{ type: "summary_text", text: thoughtText }],
        })
      }
      if (answerText || !calls.length) {
        output.push({
          id: `msg_${crypto.randomBytes(10).toString("hex")}`,
          type: "message",
          status: hitMaxTokens ? "incomplete" : "completed",
          role: "assistant",
          content: [{ type: "output_text", text: answerText, annotations: [] }],
        })
      }
      for (const c of calls) {
        output.push({
          id: `fc_${crypto.randomBytes(10).toString("hex")}`,
          type: "function_call",
          status: "completed",
          call_id: c.id,
          name: c.name,
          arguments: c.argumentsJson,
        })
      }
      return Response.json({
        id: `resp_${crypto.randomBytes(12).toString("hex")}`,
        object: "response",
        created_at: createdTs,
        status: hitMaxTokens ? "incomplete" : "completed",
        ...(hitMaxTokens ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
        model: canonicalModel,
        output,
        output_text: answerText,
        usage: {
          input_tokens: promptTokens,
          output_tokens: cTok + tTok,
          total_tokens: promptTokens + cTok + tTok,
          output_tokens_details: { reasoning_tokens: tTok },
        },
      })
    } finally {
      if (signal) signal.removeEventListener("abort", onParent)
    }
  }

  // Streaming SSE paths
  if (parsed.protocol === "responses") {
    return createSseStream(async ({ sendEvent }) => {
      const ac = new AbortController()
      const onParent = () => ac.abort(signal?.reason || new DOMException("Aborted", "AbortError"))
      if (signal) {
        if (signal.aborted) return
        signal.addEventListener("abort", onParent, { once: true })
      }

      const respId = `resp_${crypto.randomBytes(12).toString("hex")}`
      let seq = 0
      let outIdx = 0
      let rsOpen = false
      let rsId = ""
      let rsIdx = -1
      let rsBuf = ""
      let msgOpen = false
      let msgId = ""
      let msgIdx = -1
      let msgBuf = ""
      let totalThought = ""
      let totalAnswer = ""
      let hitMaxTokens = false
      const streamedItems = []

      const emit = (type, payload) => sendEvent(type, { type, sequence_number: seq++, ...payload })

      const baseResp = { id: respId, object: "response", created_at: createdTs, status: "in_progress", model: canonicalModel, output: [] }
      emit("response.created", { response: baseResp })
      emit("response.in_progress", { response: baseResp })

      const closeReasoning = () => {
        if (!rsOpen) return
        const doneItem = { id: rsId, type: "reasoning", summary: [{ type: "summary_text", text: rsBuf }] }
        emit("response.reasoning_summary_text.done", { item_id: rsId, output_index: rsIdx, summary_index: 0, text: rsBuf })
        emit("response.reasoning_summary_part.done", { item_id: rsId, output_index: rsIdx, summary_index: 0, part: { type: "summary_text", text: rsBuf } })
        emit("response.output_item.done", { output_index: rsIdx, item: doneItem })
        streamedItems.push(doneItem)
        rsBuf = ""
        rsOpen = false
      }

      const closeMessage = () => {
        if (!msgOpen) return
        const doneItem = {
          id: msgId,
          type: "message",
          status: hitMaxTokens ? "incomplete" : "completed",
          role: "assistant",
          content: [{ type: "output_text", text: msgBuf, annotations: [] }],
        }
        emit("response.output_text.done", { item_id: msgId, output_index: msgIdx, content_index: 0, text: msgBuf })
        emit("response.content_part.done", { item_id: msgId, output_index: msgIdx, content_index: 0, part: { type: "output_text", text: msgBuf, annotations: [] } })
        emit("response.output_item.done", { output_index: msgIdx, item: doneItem })
        streamedItems.push(doneItem)
        msgBuf = ""
        msgOpen = false
      }

      const emitThought = (delta) => {
        totalThought += delta
        if (!parsed.includeThoughts) return
        closeMessage()
        if (!rsOpen) {
          rsId = `rs_${crypto.randomBytes(10).toString("hex")}`
          rsIdx = outIdx++
          rsOpen = true
          rsBuf = ""
          emit("response.output_item.added", { output_index: rsIdx, item: { id: rsId, type: "reasoning", summary: [] } })
          emit("response.reasoning_summary_part.added", { item_id: rsId, output_index: rsIdx, summary_index: 0, part: { type: "summary_text", text: "" } })
        }
        rsBuf += delta
        emit("response.reasoning_summary_text.delta", { item_id: rsId, output_index: rsIdx, summary_index: 0, delta })
      }

      const emitText = (delta) => {
        closeReasoning()
        totalAnswer += delta
        if (!msgOpen) {
          msgId = `msg_${crypto.randomBytes(10).toString("hex")}`
          msgIdx = outIdx++
          msgOpen = true
          msgBuf = ""
          emit("response.output_item.added", { output_index: msgIdx, item: { id: msgId, type: "message", status: "in_progress", role: "assistant", content: [] } })
          emit("response.content_part.added", { item_id: msgId, output_index: msgIdx, content_index: 0, part: { type: "output_text", text: "", annotations: [] } })
        }
        msgBuf += delta
        emit("response.output_text.delta", { item_id: msgId, output_index: msgIdx, content_index: 0, delta })
      }

      const emitCalls = (calls) => {
        closeReasoning()
        closeMessage()
        for (const c of calls) {
          const fid = `fc_${crypto.randomBytes(10).toString("hex")}`
          const idx = outIdx++
          const doneFc = { id: fid, type: "function_call", status: "completed", call_id: c.id, name: c.name, arguments: c.argumentsJson }
          emit("response.output_item.added", { output_index: idx, item: { id: fid, type: "function_call", status: "in_progress", call_id: c.id, name: c.name, arguments: "" } })
          emit("response.function_call_arguments.delta", { item_id: fid, output_index: idx, delta: c.argumentsJson })
          emit("response.function_call_arguments.done", { item_id: fid, output_index: idx, arguments: c.argumentsJson })
          emit("response.output_item.done", { output_index: idx, item: doneFc })
          streamedItems.push(doneFc)
        }
      }

      const stopFilter = new StopSequenceFilter(parsed.stopSequences)
      const tcParser = new StreamingToolCallParser(parsed.toolNonce, parsed.allowedToolNames, parsed.idPrefix)

      try {
        await runTurn({
          prompt: parsed.prompt,
          model: parsed.model,
          effort: parsed.effort,
          signal: ac.signal,
          onDelta: ({ thoughtDelta, textDelta }) => {
            if (thoughtDelta) emitThought(thoughtDelta)
            if (textDelta) {
              const f = stopFilter.push(textDelta)
              if (f) {
                const { visible, calls } = tcParser.feed(f)
                if (visible) emitText(visible)
                if (calls.length) emitCalls(calls)
              }
              if (stopFilter.stopped) {
                ac.abort(new Error("stop_sequence"))
                return
              }
              if (reachedOutputLimit(totalAnswer)) {
                hitMaxTokens = true
                ac.abort(new Error("max_output_tokens"))
              }
            }
          },
        }).catch((err) => {
          if (stopFilter.stopped || hitMaxTokens) return
          throw err
        })

        const tail = stopFilter.flush()
        if (tail) {
          const { visible, calls } = tcParser.feed(tail)
          if (visible) emitText(visible)
          if (calls.length) emitCalls(calls)
        }
        const fl = tcParser.flush()
        if (fl.visible) emitText(fl.visible)
        if (fl.calls.length) emitCalls(fl.calls)

        if (!streamedItems.length && !msgOpen && !tcParser.allCalls.length) emitText("")
        closeReasoning()
        closeMessage()

        const tTok = parsed.includeThoughts && totalThought ? estimateTokens(totalThought) : 0
        const cTok = estimateTokens(totalAnswer) + tcParser.allCalls.reduce((s, c) => s + estimateTokens(c.argumentsJson), 0)
        const finalResp = {
          id: respId,
          object: "response",
          created_at: createdTs,
          status: hitMaxTokens ? "incomplete" : "completed",
          ...(hitMaxTokens ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
          model: canonicalModel,
          output: streamedItems,
          output_text: totalAnswer,
          usage: {
            input_tokens: promptTokens,
            output_tokens: cTok + tTok,
            total_tokens: promptTokens + cTok + tTok,
            output_tokens_details: { reasoning_tokens: tTok },
          },
        }
        emit(hitMaxTokens ? "response.incomplete" : "response.completed", { response: finalResp })
      } catch (err) {
        closeReasoning()
        closeMessage()
        emit("response.failed", {
          response: {
            id: respId,
            object: "response",
            created_at: createdTs,
            status: "failed",
            model: canonicalModel,
            output: streamedItems,
            error: { code: err?.code || "upstream_error", message: String(err?.message || err) },
          },
        })
      } finally {
        if (signal) signal.removeEventListener("abort", onParent)
      }
    })
  }

  if (parsed.protocol === "chat") {
    return createSseStream(async ({ sendEvent, sendRaw }) => {
      const ac = new AbortController()
      const onParent = () => ac.abort(signal?.reason || new DOMException("Aborted", "AbortError"))
      if (signal) {
        if (signal.aborted) return
        signal.addEventListener("abort", onParent, { once: true })
      }

      const chatId = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`
      let roleSent = false
      let tcIndex = 0
      let totalThought = ""
      let totalAnswer = ""
      let hitMaxTokens = false

      const sendChunk = (delta, finishReason = null, usage = null) => {
        const obj = {
          id: chatId,
          object: "chat.completion.chunk",
          created: createdTs,
          model: canonicalModel,
          choices: delta !== null ? [{ index: 0, delta, finish_reason: finishReason }] : [],
          ...(usage ? { usage } : {}),
        }
        sendEvent("", obj)
      }
      const ensureRole = () => {
        if (!roleSent) {
          sendChunk({ role: "assistant", content: "" })
          roleSent = true
        }
      }

      const stopFilter = new StopSequenceFilter(parsed.stopSequences)
      const tcParser = new StreamingToolCallParser(parsed.toolNonce, parsed.allowedToolNames, parsed.idPrefix)

      try {
        await runTurn({
          prompt: parsed.prompt,
          model: parsed.model,
          effort: parsed.effort,
          signal: ac.signal,
          onDelta: ({ thoughtDelta, textDelta }) => {
            if (thoughtDelta) {
              totalThought += thoughtDelta
              if (parsed.includeThoughts) {
                ensureRole()
                sendChunk({ reasoning_content: thoughtDelta })
              }
            }
            if (textDelta) {
              const f = stopFilter.push(textDelta)
              if (f) {
                const { visible, calls } = tcParser.feed(f)
                if (visible) {
                  ensureRole()
                  totalAnswer += visible
                  sendChunk({ content: visible })
                }
                for (const c of calls) {
                  ensureRole()
                  sendChunk({
                    tool_calls: [{ index: tcIndex++, id: c.id, type: "function", function: { name: c.name, arguments: c.argumentsJson } }],
                  })
                }
              }
              if (stopFilter.stopped) {
                ac.abort(new Error("stop_sequence"))
                return
              }
              if (reachedOutputLimit(totalAnswer)) {
                hitMaxTokens = true
                ac.abort(new Error("max_output_tokens"))
              }
            }
          },
        }).catch((err) => {
          if (stopFilter.stopped || hitMaxTokens) return
          throw err
        })

        const tail = stopFilter.flush()
        if (tail) {
          const { visible, calls } = tcParser.feed(tail)
          if (visible) {
            ensureRole()
            totalAnswer += visible
            sendChunk({ content: visible })
          }
          for (const c of calls) {
            ensureRole()
            sendChunk({ tool_calls: [{ index: tcIndex++, id: c.id, type: "function", function: { name: c.name, arguments: c.argumentsJson } }] })
          }
        }
        const fl = tcParser.flush()
        if (fl.visible) {
          ensureRole()
          totalAnswer += fl.visible
          sendChunk({ content: fl.visible })
        }
        for (const c of fl.calls) {
          ensureRole()
          sendChunk({ tool_calls: [{ index: tcIndex++, id: c.id, type: "function", function: { name: c.name, arguments: c.argumentsJson } }] })
        }

        ensureRole()
        const finishReason = tcParser.allCalls.length ? "tool_calls" : hitMaxTokens ? "length" : "stop"
        sendChunk({}, finishReason)
        if (parsed.includeUsage) {
          const tTok = parsed.includeThoughts && totalThought ? estimateTokens(totalThought) : 0
          const cTok = estimateTokens(totalAnswer) + tcParser.allCalls.reduce((s, c) => s + estimateTokens(c.argumentsJson), 0)
          sendChunk(null, null, {
            prompt_tokens: promptTokens,
            completion_tokens: cTok + tTok,
            total_tokens: promptTokens + cTok + tTok,
            completion_tokens_details: { reasoning_tokens: tTok },
          })
        }
        sendRaw("data: [DONE]\n\n")
      } catch (err) {
        sendEvent("", { error: { message: String(err?.message || err), type: err?.code || "upstream_error" } })
        sendRaw("data: [DONE]\n\n")
      } finally {
        if (signal) signal.removeEventListener("abort", onParent)
      }
    })
  }

  // Anthropic Messages streaming SSE
  return createSseStream(async ({ sendEvent }) => {
    const ac = new AbortController()
    const onParent = () => ac.abort(signal?.reason || new DOMException("Aborted", "AbortError"))
    if (signal) {
      if (signal.aborted) return
      signal.addEventListener("abort", onParent, { once: true })
    }

    const msgId = `msg_${crypto.randomBytes(12).toString("hex")}`
    let blockIdx = 0
    let activeBlock = null // "thinking" | "text" | null
    let totalThought = ""
    let totalAnswer = ""
    let hitMaxTokens = false

    sendEvent("message_start", {
      type: "message_start",
      message: {
        id: msgId,
        type: "message",
        role: "assistant",
        content: [],
        model: canonicalModel,
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: promptTokens, output_tokens: 0 },
      },
    })
    sendEvent("ping", { type: "ping" })

    const closeBlock = () => {
      if (!activeBlock) return
      if (activeBlock === "thinking") {
        sendEvent("content_block_delta", {
          type: "content_block_delta",
          index: blockIdx - 1,
          delta: { type: "signature_delta", signature: "agx-web-v1" },
        })
      }
      sendEvent("content_block_stop", { type: "content_block_stop", index: blockIdx - 1 })
      activeBlock = null
    }

    const emitThought = (delta) => {
      totalThought += delta
      if (!parsed.includeThoughts) return
      if (activeBlock !== "thinking") {
        closeBlock()
        sendEvent("content_block_start", { type: "content_block_start", index: blockIdx++, content_block: { type: "thinking", thinking: "" } })
        activeBlock = "thinking"
      }
      sendEvent("content_block_delta", { type: "content_block_delta", index: blockIdx - 1, delta: { type: "thinking_delta", thinking: delta } })
    }

    const emitText = (delta) => {
      totalAnswer += delta
      if (activeBlock !== "text") {
        closeBlock()
        sendEvent("content_block_start", { type: "content_block_start", index: blockIdx++, content_block: { type: "text", text: "" } })
        activeBlock = "text"
      }
      sendEvent("content_block_delta", { type: "content_block_delta", index: blockIdx - 1, delta: { type: "text_delta", text: delta } })
    }

    const emitCalls = (calls) => {
      closeBlock()
      for (const c of calls) {
        const idx = blockIdx++
        sendEvent("content_block_start", { type: "content_block_start", index: idx, content_block: { type: "tool_use", id: c.id, name: c.name, input: {} } })
        sendEvent("content_block_delta", { type: "content_block_delta", index: idx, delta: { type: "input_json_delta", partial_json: c.argumentsJson } })
        sendEvent("content_block_stop", { type: "content_block_stop", index: idx })
      }
    }

    const stopFilter = new StopSequenceFilter(parsed.stopSequences)
    const tcParser = new StreamingToolCallParser(parsed.toolNonce, parsed.allowedToolNames, parsed.idPrefix)

    try {
      await runTurn({
        prompt: parsed.prompt,
        model: parsed.model,
        effort: parsed.effort,
        signal: ac.signal,
        onDelta: ({ thoughtDelta, textDelta }) => {
          if (thoughtDelta) emitThought(thoughtDelta)
          if (textDelta) {
            const f = stopFilter.push(textDelta)
            if (f) {
              const { visible, calls } = tcParser.feed(f)
              if (visible) emitText(visible)
              if (calls.length) emitCalls(calls)
            }
            if (stopFilter.stopped) {
              ac.abort(new Error("stop_sequence"))
              return
            }
            if (reachedOutputLimit(totalAnswer)) {
              hitMaxTokens = true
              ac.abort(new Error("max_output_tokens"))
            }
          }
        },
      }).catch((err) => {
        if (stopFilter.stopped || hitMaxTokens) return
        throw err
      })

      const tail = stopFilter.flush()
      if (tail) {
        const { visible, calls } = tcParser.feed(tail)
        if (visible) emitText(visible)
        if (calls.length) emitCalls(calls)
      }
      const fl = tcParser.flush()
      if (fl.visible) emitText(fl.visible)
      if (fl.calls.length) emitCalls(fl.calls)

      closeBlock()
      const tTok = parsed.includeThoughts && totalThought ? estimateTokens(totalThought) : 0
      const cTok = estimateTokens(totalAnswer) + tcParser.allCalls.reduce((s, c) => s + estimateTokens(c.argumentsJson), 0)
      const stopReason = tcParser.allCalls.length
        ? "tool_use"
        : stopFilter.stopped
          ? "stop_sequence"
          : hitMaxTokens
            ? "max_tokens"
            : "end_turn"
      sendEvent("message_delta", {
        type: "message_delta",
        delta: { stop_reason: stopReason, stop_sequence: stopFilter.matchedSequence },
        usage: { output_tokens: cTok + tTok },
      })
      sendEvent("message_stop", { type: "message_stop" })
    } catch (err) {
      closeBlock()
      sendEvent("error", { type: "error", error: { type: "api_error", message: String(err?.message || err) } })
    } finally {
      if (signal) signal.removeEventListener("abort", onParent)
    }
  })
}
