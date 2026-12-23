/**
 * Gemini Web BG3 GraphQL client (zero subprocesses, native fetch streaming + Set-Cookie capture).
 */

import crypto from "node:crypto"
import {
  AUTH_EXPIRED_CODES,
  DEFAULT_BL,
  DEFAULT_CAPABILITIES_IDS,
  DEFAULT_GQL_SIGNATURE,
  DEFAULT_RPC_PREFIX,
  DEFAULT_STREAM_TIMEOUT_MS,
  DEFAULT_USER_AGENT,
  EFFORT_SPECS,
  EFFORT_SUFFIXES,
  FEATURE_MODE_MAP,
  GEMINI_ORIGIN,
  MODE_CATEGORY_ENUM_TO_INT,
  MODE_CATEGORY_INT_TO_ENUM,
  MODE_CATEGORY_SPECS,
  RATE_LIMIT_CODES,
  TERMINAL_PHASES,
  XSRF_ERROR_TYPE_URL,
  modelDisplayNameFromRecord,
  slugifyDisplayName,
} from "./constants.mjs"
import { mergeSetCookieHeaders } from "./cookie-store.mjs"

export class AgxUpstreamError extends Error {
  constructor(message, { status = 502, code = "upstream_error", signIn = "" } = {}) {
    super(message)
    this.name = "AgxUpstreamError"
    this.status = status
    this.code = code
    this.signIn = signIn
  }
}

// ============================================================================
// Protobuf encoding for x-goog-ext-525001261-bin
// ============================================================================

export function encodeVarint(value) {
  let v = BigInt(value)
  if (v < 0n) v = 0n
  const out = []
  while (true) {
    const byte = Number(v & 0x7fn)
    v >>= 7n
    out.push(v > 0n ? byte | 0x80 : byte)
    if (v === 0n) return Buffer.from(out)
  }
}

export function pv(fieldNum, value) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)])
}

export function pb(fieldNum, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf])
}

export function ps(fieldNum, text) {
  return pb(fieldNum, Buffer.from(String(text || ""), "utf8"))
}

export function pp(fieldNum, values) {
  return pb(fieldNum, Buffer.concat(values.map((v) => encodeVarint(v))))
}

export function detectLocalTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  } catch {
    return "UTC"
  }
}

export function buildExt525001261({
  bl = DEFAULT_BL,
  locale = "en-US",
  timezone = "",
  modeCategoryNum = 1,
  thinkingLevelNum = 0,
  modeId = "",
  routingVariantId = "",
  capabilitiesIds = DEFAULT_CAPABILITIES_IDS,
} = {}) {
  const parts = [pv(1, 1)]
  if (modeId) parts.push(ps(5, modeId))
  parts.push(ps(7, locale || "en-US"))
  parts.push(pp(9, capabilitiesIds))
  if (modeCategoryNum > 0) parts.push(pv(15, modeCategoryNum))
  if (thinkingLevelNum > 0) parts.push(pv(16, thinkingLevelNum))
  parts.push(ps(17, crypto.randomUUID()))
  parts.push(pb(18, ps(1, bl || DEFAULT_BL)))
  if (routingVariantId) parts.push(ps(26, routingVariantId))
  parts.push(ps(28, timezone || detectLocalTimezone()))
  return Buffer.concat(parts).toString("base64")
}

// ============================================================================
// URL & JSON / XSSI parsing helpers
// ============================================================================

export function normalizeRpcPrefix(rawPrefix) {
  const p = String(rawPrefix || DEFAULT_RPC_PREFIX).trim()
  if (!p) return DEFAULT_RPC_PREFIX
  const withLead = p.startsWith("/") ? p : `/${p}`
  return withLead.replace(/\/+$/, "") || DEFAULT_RPC_PREFIX
}

export function buildAgentPageUrl(authuser = "0", pagePath = "/agent", origin = GEMINI_ORIGIN) {
  const base = origin.replace(/\/+$/, "")
  const cleanPath = pagePath.startsWith("/") ? pagePath : `/${pagePath}`
  const au = String(authuser || "0").trim()
  if (au && au !== "0" && /^\d+$/.test(au)) {
    return `${base}/u/${au}${cleanPath}`
  }
  return `${base}${cleanPath}`
}

export function buildRpcEndpoints(rpcPrefix = DEFAULT_RPC_PREFIX, origin = GEMINI_ORIGIN) {
  const base = origin.replace(/\/+$/, "")
  const prefix = normalizeRpcPrefix(rpcPrefix)
  return {
    xsrfUrl: `${base}${prefix}/graphql/xsrfToken`,
    gqlSubUrl: `${base}${prefix}/graphql/schemas/GEMINI_WEB_GRAPHQL/executeSubscription`,
    batchexecuteUrl: `${base}${prefix}/data/batchexecute`,
  }
}

export function stripXssiPrefix(text) {
  const cleaned = String(text || "").trimStart()
  if (cleaned.startsWith(")]}'")) {
    const nl = cleaned.indexOf("\n")
    return nl === -1 ? "" : cleaned.slice(nl + 1)
  }
  return cleaned
}

/**
 * Extracts `window.WIZ_global_data = { ... }` from Gemini HTML using brace-balanced scanning.
 */
export function parseWizGlobalData(html) {
  const text = String(html || "")
  const m = text.match(/window\.WIZ_global_data\s*=\s*/)
  if (!m || m.index == null) {
    throw new AgxUpstreamError(
      "無法從 Gemini 頁面擷取 window.WIZ_global_data（可能 Cookie 已失效或被導向登入／風控頁）。",
      { status: 401, code: "auth_expired", signIn: "expired" },
    )
  }
  const start = text.indexOf("{", m.index + m[0].length)
  if (start === -1) {
    throw new AgxUpstreamError("window.WIZ_global_data 格式無效。", { status: 502 })
  }
  let depth = 0
  let inString = false
  let escaped = false
  let end = -1
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === "{") depth++
    else if (ch === "}") {
      depth--
      if (depth === 0) {
        end = i + 1
        break
      }
    }
  }
  if (end === -1) {
    throw new AgxUpstreamError("window.WIZ_global_data JSON 不完整。", { status: 502 })
  }
  const parsed = JSON.parse(text.slice(start, end))
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AgxUpstreamError("window.WIZ_global_data 非合法物件。", { status: 502 })
  }
  return parsed
}

function getSetCookiesFromResponse(res) {
  if (!res?.headers) return []
  if (typeof res.headers.getSetCookie === "function") {
    return res.headers.getSetCookie()
  }
  const single = res.headers.get("set-cookie")
  return single ? [single] : []
}

async function fetchFollowingGoogleRedirects(startUrl, { cookieStr, signal, timeoutMs = 30_000 }) {
  let currentUrl = startUrl
  let currentCookie = cookieStr
  let cookieChanged = false
  const allowedHosts = new Set(["gemini.google.com"])

  for (let hop = 0; hop < 6; hop++) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new Error("Request timeout")), timeoutMs)
    const onParentAbort = () => ac.abort(signal?.reason || new Error("Aborted"))
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer)
        throw signal.reason || new DOMException("Aborted", "AbortError")
      }
      signal.addEventListener("abort", onParentAbort, { once: true })
    }
    let res
    try {
      res = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent": DEFAULT_USER_AGENT,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          ...(currentCookie ? { Cookie: currentCookie } : {}),
        },
        signal: ac.signal,
      })
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener("abort", onParentAbort)
    }

    const merged = mergeSetCookieHeaders(currentCookie, getSetCookiesFromResponse(res))
    if (merged.changed) {
      currentCookie = merged.cookieStr
      cookieChanged = true
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location")
      if (!loc) break
      const nextUrl = new URL(loc, currentUrl)
      if (!allowedHosts.has(nextUrl.hostname.toLowerCase())) {
        throw new AgxUpstreamError(
          `請求 ${startUrl} 被導向 ${nextUrl.hostname}（Google 登入態已失效或觸發驗證，請重新匯入 Dia Cookie）。`,
          { status: 401, code: "auth_expired", signIn: "expired" },
        )
      }
      currentUrl = nextUrl.href
      continue
    }

    const body = await res.text()
    return { status: res.status, finalUrl: currentUrl, body, cookieStr: currentCookie, cookieChanged }
  }

  throw new AgxUpstreamError("Gemini 頁面重新導向次數過多。", { status: 502 })
}

export async function fetchGraphqlXsrf(cookieStr, rpcPrefix = DEFAULT_RPC_PREFIX, { signal, timeoutMs = 20_000 } = {}) {
  const { xsrfUrl } = buildRpcEndpoints(rpcPrefix)
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error("XSRF timeout")), timeoutMs)
  const onAbort = () => ac.abort(signal?.reason || new Error("Aborted"))
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer)
      throw signal.reason || new DOMException("Aborted", "AbortError")
    }
    signal.addEventListener("abort", onAbort, { once: true })
  }
  try {
    const res = await fetch(xsrfUrl, {
      method: "GET",
      headers: {
        "User-Agent": DEFAULT_USER_AGENT,
        Accept: "text/plain",
        ...(cookieStr ? { Cookie: cookieStr } : {}),
      },
      signal: ac.signal,
    })
    const merged = mergeSetCookieHeaders(cookieStr, getSetCookiesFromResponse(res))
    const text = (await res.text()).replace(/^[\r\n ]+|[\r\n ]+$/g, "")
    const valid = res.status === 200 && Boolean(text) && !text.startsWith("<") && !/[\r\n]/.test(text) && text.length <= 512
    return {
      status: res.status,
      token: valid ? text : "",
      cookieStr: merged.cookieStr,
      cookieChanged: merged.changed,
    }
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener("abort", onAbort)
  }
}

export async function fetchAvailableModels({
  cookieStr,
  bl = DEFAULT_BL,
  fSid = "",
  snlm0e = "",
  rpcPrefix = DEFAULT_RPC_PREFIX,
  sourcePath = "/agent",
  signal,
  timeoutMs = 20_000,
} = {}) {
  const { batchexecuteUrl } = buildRpcEndpoints(rpcPrefix)
  const cleanSp = sourcePath === "/app" ? "/app" : "/agent"
  const reqid = String((Date.now() % 900000) + 100000)
  const qs = new URLSearchParams({
    rpcids: "otAQ7b",
    "source-path": cleanSp,
    bl: bl || DEFAULT_BL,
    hl: "en-US",
    _reqid: reqid,
    rt: "c",
  })
  if (fSid) qs.set("f.sid", fSid)

  const fReq = JSON.stringify([[["otAQ7b", "[]", null, "generic"]]])
  const form = new URLSearchParams({ "f.req": fReq })
  if (snlm0e) form.set("at", snlm0e)

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error("otAQ7b timeout")), timeoutMs)
  const onAbort = () => ac.abort(signal?.reason || new Error("Aborted"))
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer)
      throw signal.reason || new DOMException("Aborted", "AbortError")
    }
    signal.addEventListener("abort", onAbort, { once: true })
  }
  let res
  let bodyText
  try {
    res = await fetch(`${batchexecuteUrl}?${qs.toString()}`, {
      method: "POST",
      headers: {
        "User-Agent": DEFAULT_USER_AGENT,
        Origin: GEMINI_ORIGIN,
        Referer: `${GEMINI_ORIGIN}${cleanSp}`,
        "X-Same-Domain": "1",
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        ...(cookieStr ? { Cookie: cookieStr } : {}),
      },
      body: form.toString(),
      signal: ac.signal,
    })
    bodyText = await res.text()
  } catch {
    return { models: [], cookieStr, cookieChanged: false }
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener("abort", onAbort)
  }

  const merged = mergeSetCookieHeaders(cookieStr, getSetCookiesFromResponse(res))
  const models = []
  for (const line of stripXssiPrefix(bodyText).split(/\r?\n/)) {
    const s = line.trim()
    if (!s.startsWith("[")) continue
    let row
    try {
      row = JSON.parse(s)
    } catch {
      continue
    }
    if (!Array.isArray(row)) continue
    for (const entry of row) {
      if (!Array.isArray(entry) || entry.length < 3) continue
      if (entry[0] !== "wrb.fr" || entry[1] !== "otAQ7b" || !entry[2]) continue
      let data
      try {
        data = JSON.parse(entry[2])
      } catch {
        continue
      }
      if (!Array.isArray(data) || !Array.isArray(data[15])) continue
      for (const item of data[15]) {
        if (!Array.isArray(item) || item.length < 3) continue
        const mid = String(item[0] || "").trim()
        if (!mid) continue
        const catNum = typeof item[17] === "number" ? item[17] : -1
        models.push({
          id: mid,
          title: String(item[1] || "").trim(),
          description: String(item[2] || "").trim(),
          mode_category: MODE_CATEGORY_INT_TO_ENUM[catNum] || "",
        })
      }
    }
  }

  return { models, cookieStr: merged.cookieStr, cookieChanged: merged.changed }
}

export async function syncSession(cookieStr, { authuser = "0", signal } = {}) {
  if (!cookieStr) {
    throw new AgxUpstreamError("尚未登入 Gemini 網頁版，請先從 Dia (Personal) 匯入或貼上 Cookie。", {
      status: 401,
      code: "not_signed_in",
      signIn: "expired",
    })
  }

  let currentCookie = cookieStr
  let anyCookieChanged = false
  let wiz = null
  let html = ""
  let chosenPath = "/agent"
  let agentSupported = true

  const candidatePaths = ["/agent", "/app"]
  let lastErr = null
  for (let i = 0; i < candidatePaths.length; i++) {
    const cand = candidatePaths[i]
    const pageUrl = buildAgentPageUrl(authuser, cand)
    try {
      const pageRes = await fetchFollowingGoogleRedirects(pageUrl, { cookieStr: currentCookie, signal })
      if (pageRes.cookieChanged) {
        currentCookie = pageRes.cookieStr
        anyCookieChanged = true
      }
      if (pageRes.status !== 200) {
        if (i + 1 < candidatePaths.length && (pageRes.status === 403 || pageRes.status === 404)) {
          continue
        }
        throw new AgxUpstreamError(`請求 ${pageUrl} 返回 HTTP ${pageRes.status}`, {
          status: pageRes.status === 401 || pageRes.status === 403 ? 401 : 502,
          signIn: pageRes.status === 401 || pageRes.status === 403 ? "expired" : "",
        })
      }
      wiz = parseWizGlobalData(pageRes.body)
      html = pageRes.body
      chosenPath = cand
      const effPath = new URL(pageRes.finalUrl).pathname.toLowerCase()
      agentSupported = !(cand === "/app" || (cand === "/agent" && effPath.endsWith("/app")))
      break
    } catch (err) {
      lastErr = err
      if (err?.signIn === "expired" && i + 1 < candidatePaths.length && /WIZ_global_data/.test(err.message)) {
        continue
      }
      if (i + 1 < candidatePaths.length && !(err?.signIn === "expired")) {
        continue
      }
      throw err
    }
  }

  if (!wiz) throw lastErr || new AgxUpstreamError("無法同步 Gemini 會話。", { status: 502 })

  const rpcPrefix = normalizeRpcPrefix(wiz.eptZe || wiz.Im6cmf || DEFAULT_RPC_PREFIX)
  const xsrfRes = await fetchGraphqlXsrf(currentCookie, rpcPrefix, { signal })
  if (xsrfRes.cookieChanged) {
    currentCookie = xsrfRes.cookieStr
    anyCookieChanged = true
  }

  const snlm0e = String(wiz.SNlM0e || "")
  const email = String(wiz.oPEP7c || "")
  const gaiaId = String(wiz.S06Grb || "")
  const resolvedAuthuser = String(wiz.QrtxK || "").trim() || String(authuser || "0")
  const loggedIn = Boolean(snlm0e || xsrfRes.token || email || gaiaId)
  if (!loggedIn) {
    throw new AgxUpstreamError("Gemini 網頁判定目前 Cookie 未登入或已過期，請重新從 Dia 匯入。", {
      status: 401,
      code: "auth_expired",
      signIn: "expired",
    })
  }

  const bl = String(wiz.cfb2h || DEFAULT_BL)
  const fSid = String(wiz.FdrFJe || "")
  const langMatch = html.match(/<html[^>]*\blang=["']([A-Za-z0-9_-]{2,16})["']/i)
  const accountLocale = String(wiz.TuX5cc || langMatch?.[1] || "en-US").trim()
  const sigMatch = html.match(/graphqlSubscriptionChatTransportSubscription["']\s*[,:]\s*["']([A-Za-z0-9+/=_-]{24,80})["']/)
  const gqlSubSignature = sigMatch?.[1] || DEFAULT_GQL_SIGNATURE

  try {
    const tsdtv = typeof wiz.TSDtV === "string" ? JSON.parse(wiz.TSDtV) : wiz.TSDtV
    const f45829880 = tsdtv?.flags?.["45829880"]
    if (String(f45829880 ?? "").toLowerCase() === "false" || String(f45829880 ?? "") === "0") {
      agentSupported = false
    }
  } catch {}
  const effPagePath = agentSupported ? chosenPath : "/app"

  const modelsRes = await fetchAvailableModels({
    cookieStr: currentCookie,
    bl,
    fSid,
    snlm0e,
    rpcPrefix,
    sourcePath: effPagePath,
    signal,
  })
  if (modelsRes.cookieChanged) {
    currentCookie = modelsRes.cookieStr
    anyCookieChanged = true
  }

  const state = {
    synced_at: new Date().toISOString(),
    logged_in: true,
    email,
    gaia_id: gaiaId,
    bl,
    f_sid: fSid,
    snlm0e,
    authuser: resolvedAuthuser,
    page_path: effPagePath,
    agent_supported: agentSupported,
    account_locale: accountLocale,
    rpc_prefix: rpcPrefix,
    graphql_xsrf: xsrfRes.token,
    gql_sub_signature: gqlSubSignature,
    available_models: modelsRes.models,
  }

  return { state, cookieStr: currentCookie, cookieChanged: anyCookieChanged }
}

export function scoreAccountState(state) {
  if (!state || !state.logged_in) return -1
  const avail = Array.isArray(state.available_models) ? state.available_models : []
  const cats = new Set(avail.map((m) => String(m?.mode_category || "")))
  let tier = 50
  if (cats.has("MODE_CATEGORY_ULTRA")) tier = 400
  else if (cats.has("MODE_CATEGORY_PRO") || cats.has("MODE_CATEGORY_THINKING")) tier = 300
  else if (
    cats.has("MODE_CATEGORY_FAST") ||
    cats.has("MODE_CATEGORY_FLASH_PLUS") ||
    cats.has("MODE_CATEGORY_FAST_DYNAMIC_THINKING")
  ) {
    tier = 200
  } else if (avail.length > 0) {
    tier = 100
  }
  return tier + avail.length * 2 + (state.agent_supported ? 10 : 0)
}

function summarizeDiscoveredSlot(state) {
  const avail = Array.isArray(state?.available_models) ? state.available_models : []
  return {
    authuser: String(state?.authuser || "0"),
    email: String(state?.email || ""),
    agent_supported: Boolean(state?.agent_supported),
    model_count: avail.length,
    categories: avail.map((m) => String(m?.mode_category || "")).filter(Boolean),
  }
}

/**
 * Probes Google multi-login `authuser` slots (`0..maxSlots-1`) to automatically lock onto
 * the highest-tier Gemini Web account (Ultra > Pro > Fast > Free), stopping immediately on
 * the first out-of-range bounce or once an Ultra `/agent` slot is found.
 */
// The slot a session will actually talk to lives in rpc_prefix (page `eptZe`);
// `authuser` (`QrtxK`) is only a label and can disagree with it, so cooldowns
// and skip checks key on the prefix first.
export function authuserSlotOf(state) {
  const m = String(state?.rpc_prefix || "").match(/^\/u\/(\d+)\//)
  return m ? m[1] : String(state?.authuser ?? "").trim()
}

export async function discoverBestSession(
  cookieStr,
  {
    preferredAuthuser = "",
    preferredEmail = "",
    preferredGaiaId = "",
    // Slots (strings) never to select — still synced so the /u/N range walk keeps
    // its redirect-based end detection; used to step around quota-cooled accounts.
    skipAuthusers = [],
    maxSlots = 16,
    signal,
    syncFn = syncSession,
  } = {},
) {
  const skip = new Set([...skipAuthusers].map((s) => String(s ?? "").trim()).filter(Boolean))
  const explicitSlot = String(preferredAuthuser ?? "").trim()
  if (explicitSlot && /^\d+$/.test(explicitSlot) && !skip.has(explicitSlot)) {
    const direct = await syncFn(cookieStr, { authuser: explicitSlot, signal })
    return {
      ...direct,
      state: { ...direct.state, authuser_auto_checked: true },
      discoveredAccounts: [summarizeDiscoveredSlot(direct.state)],
    }
  }

  let currentCookie = cookieStr
  let anyCookieChanged = false
  const first = await syncFn(currentCookie, { authuser: "0", signal })
  if (first.cookieChanged) {
    currentCookie = first.cookieStr
    anyCookieChanged = true
  }

  let best = skip.has(authuserSlotOf(first.state)) ? null : first
  let bestScore = best ? scoreAccountState(best.state) : -Infinity
  const discoveredAccounts = [summarizeDiscoveredSlot(first.state)]
  const seenIdentity = new Set()
  if (first.state.gaia_id) seenIdentity.add(`g:${first.state.gaia_id}`)
  if (first.state.email) seenIdentity.add(`e:${first.state.email.toLowerCase()}`)

  const matchesPreferred = (st) =>
    Boolean(
      (preferredGaiaId && st?.gaia_id && st.gaia_id === preferredGaiaId) ||
        (preferredEmail && st?.email && st.email.toLowerCase() === preferredEmail.toLowerCase()),
    )

  const isTopTier = (st) => scoreAccountState(st) >= 410

  if (!(best && isTopTier(best.state) && (!preferredGaiaId && !preferredEmail ? true : matchesPreferred(best.state)))) {
    for (let idx = 1; idx < maxSlots; idx++) {
      const slot = String(idx)
      let res
      try {
        res = await syncFn(currentCookie, { authuser: slot, signal })
      } catch (err) {
        if (signal?.aborted) throw err
        break
      }
      if (res.cookieChanged) {
        currentCookie = res.cookieStr
        anyCookieChanged = true
      }

      // Google redirects out-of-range /u/N back to slot 0 (or an already-seen identity).
      if (String(res.state.authuser) !== slot) break
      const gKey = res.state.gaia_id ? `g:${res.state.gaia_id}` : ""
      const eKey = res.state.email ? `e:${res.state.email.toLowerCase()}` : ""
      if ((gKey && seenIdentity.has(gKey)) || (eKey && seenIdentity.has(eKey))) break
      if (gKey) seenIdentity.add(gKey)
      if (eKey) seenIdentity.add(eKey)

      discoveredAccounts.push(summarizeDiscoveredSlot(res.state))
      const sc = scoreAccountState(res.state)
      const prefMatch = matchesPreferred(res.state)
      const skipped = skip.has(authuserSlotOf(res.state)) || skip.has(slot)
      if (!skipped && (sc > bestScore || (prefMatch && sc >= bestScore))) {
        best = res
        bestScore = sc
      }
      if (best && isTopTier(best.state) && (!preferredGaiaId && !preferredEmail ? true : matchesPreferred(best.state))) {
        break
      }
    }
  }

  if (!best) {
    throw new AgxUpstreamError(
      `Gemini 網頁所有已登入帳號（${[...skip].map((s) => `/u/${s}`).join(", ") || "無"}）均在配額冷靜期，請稍後再試。`,
      { status: 429, code: "rate_limit_exceeded" },
    )
  }

  return {
    state: { ...best.state, authuser_auto_checked: true },
    cookieStr: currentCookie,
    cookieChanged: anyCookieChanged,
    discoveredAccounts,
  }
}

// ============================================================================
// Model & effort resolution
// ============================================================================

export function stripProviderPrefix(rawModel) {
  let s = String(rawModel || "").trim()
  for (const prefix of ["agx/", "gemini-web/", "google/", "models/"]) {
    if (s.toLowerCase().startsWith(prefix)) {
      s = s.slice(prefix.length).trim()
    }
  }
  return s
}

export function resolveModelAndEffort(
  rawModel,
  rawEffort,
  state,
  { defaultMaxEffort = false, forceMaxEffort = false } = {},
) {
  let cleaned = stripProviderPrefix(rawModel)
  let suffixEffort = ""
  const low = cleaned.toLowerCase()
  for (const [suffix, eff] of EFFORT_SUFFIXES) {
    if (low.endsWith(suffix) && cleaned.length > suffix.length) {
      suffixEffort = eff
      cleaned = cleaned.slice(0, -suffix.length)
      break
    }
  }

  const avail = Array.isArray(state?.available_models) ? state.available_models : []
  const cleanedLow = cleaned.toLowerCase()

  let modeCatEnum = "MODE_CATEGORY_AUTO"
  let modeId = ""

  // 1. Direct 16-hex modeId
  if (/^[0-9a-f]{16}$/i.test(cleaned)) {
    modeId = cleaned
    const hit = avail.find((r) => String(r?.id || "").toLowerCase() === cleanedLow)
    modeCatEnum = hit?.mode_category || "MODE_CATEGORY_UNSPECIFIED"
  } else {
    // 2. Match live account models by slugified display name, title, or description tokens
    let hit = avail.find(
      (r) =>
        slugifyDisplayName(modelDisplayNameFromRecord(r), r?.mode_category) === cleanedLow ||
        slugifyDisplayName(r?.title, r?.mode_category) === cleanedLow,
    )
    if (!hit) {
      hit = avail.find((r) => {
        const display = modelDisplayNameFromRecord(r).toLowerCase()
        const t = String(r?.title || "").toLowerCase()
        if (!display && !t) return false
        const bare = cleanedLow.replace(/^gemini-/, "").replace(/-/g, " ")
        return (
          display === bare ||
          t === bare ||
          display.includes(bare) ||
          t.includes(bare) ||
          bare.split(" ").every((tok) => tok && (display.includes(tok) || t.includes(tok)))
        )
      })
    }
    if (hit) {
      modeId = String(hit.id || "")
      modeCatEnum = String(hit.mode_category || "") || "MODE_CATEGORY_AUTO"
    } else if (MODE_CATEGORY_SPECS[cleanedLow]) {
      modeCatEnum = MODE_CATEGORY_SPECS[cleanedLow][0]
      const catHit = avail.find((r) => r?.mode_category === modeCatEnum)
      if (catHit) modeId = String(catHit.id || "")
    } else if (cleanedLow.includes("carbon") || cleanedLow.includes("ultra")) {
      modeCatEnum = "MODE_CATEGORY_ULTRA"
      const catHit = avail.find((r) => r?.mode_category === modeCatEnum) || avail.find((r) => r?.mode_category === "MODE_CATEGORY_PRO")
      if (catHit) {
        modeId = String(catHit.id || "")
        modeCatEnum = String(catHit.mode_category || modeCatEnum)
      }
    } else if (cleanedLow.includes("neon") || cleanedLow.includes("pro") || cleanedLow.includes("thinking")) {
      modeCatEnum = "MODE_CATEGORY_PRO"
      const catHit = avail.find((r) => r?.mode_category === "MODE_CATEGORY_PRO" || r?.mode_category === "MODE_CATEGORY_THINKING")
      if (catHit) {
        modeId = String(catHit.id || "")
        modeCatEnum = String(catHit.mode_category || modeCatEnum)
      }
    } else if (cleanedLow.includes("hydrogen") || cleanedLow.includes("flash") || cleanedLow.includes("fast")) {
      modeCatEnum = "MODE_CATEGORY_FAST"
      const catHit = avail.find((r) => r?.mode_category === "MODE_CATEGORY_FAST" || r?.mode_category === "MODE_CATEGORY_FLASH_PLUS")
      if (catHit) {
        modeId = String(catHit.id || "")
        modeCatEnum = String(catHit.mode_category || modeCatEnum)
      }
    } else if (avail.length > 0) {
      // Auto-pick best tier on the account
      const priority = ["MODE_CATEGORY_ULTRA", "MODE_CATEGORY_PRO", "MODE_CATEGORY_THINKING", "MODE_CATEGORY_AUTO", "MODE_CATEGORY_FAST"]
      for (const cat of priority) {
        const catHit = avail.find((r) => r?.mode_category === cat)
        if (catHit) {
          modeId = String(catHit.id || "")
          modeCatEnum = cat
          break
        }
      }
    }
  }

  const modeCatNum = MODE_CATEGORY_ENUM_TO_INT[modeCatEnum] ?? 4

  let effKey = forceMaxEffort
    ? "max"
    : String(rawEffort || suffixEffort || "").trim().toLowerCase().replace(/[\s_]+/g, "-")
  if (!effKey) {
    if (defaultMaxEffort) {
      effKey = "max"
    } else if (modeCatEnum === "MODE_CATEGORY_ULTRA" || modeCatEnum === "MODE_CATEGORY_PRO") {
      effKey = "high"
    } else {
      effKey = "auto"
    }
  }
  const [thinkingEnum, thinkingNum] = EFFORT_SPECS[effKey] || EFFORT_SPECS.auto

  return {
    canonicalModel: stripProviderPrefix(rawModel) || "gemini-auto",
    modeCatEnum,
    modeCatNum,
    modeId,
    effort: effKey,
    thinkingEnum,
    thinkingNum,
  }
}

// ============================================================================
// GraphQL streaming JSON array parser & snapshot delta tracker
// ============================================================================

export class GraphQLArrayStreamParser {
  constructor() {
    this.started = false
    this.done = false
    this.prefix = ""
    this.itemParts = []
    this.itemLength = 0
    this.depth = 0
    this.inString = false
    this.escaped = false
    // Frames whose JSON.parse failed were silently dropped before; count them so
    // an empty turn can be told apart from "Gemini really returned nothing".
    this.parseFailures = 0
  }

  /** Characters of an item that never reached depth 0 (truncated tail = dropped frame). */
  get discardedTailChars() {
    return this.itemLength
  }

  push(chunk) {
    if (!chunk || this.done) return []
    let data = chunk
    if (!this.started) {
      this.prefix += data
      const stripped = stripXssiPrefix(this.prefix)
      const idxArr = stripped.indexOf("[")
      const idxObj = stripped.indexOf("{")
      if (idxArr === -1 && idxObj === -1) return []
      if (idxArr !== -1 && (idxObj === -1 || idxArr < idxObj)) {
        data = stripped.slice(idxArr + 1)
      } else {
        data = stripped.slice(idxObj)
      }
      this.prefix = ""
      this.started = true
    }

    const emitted = []
    let itemStart = 0
    for (let i = 0; i < data.length; i++) {
      if (this.done) break
      const ch = data[i]
      if (this.depth > 0) {
        if (this.inString) {
          if (this.escaped) this.escaped = false
          else if (ch === "\\") this.escaped = true
          else if (ch === '"') this.inString = false
          continue
        }
        if (ch === '"') {
          this.inString = true
          continue
        }
        if (ch === "{" || ch === "[") {
          this.depth++
          continue
        }
        if (ch === "}" || ch === "]") {
          this.depth--
          if (this.depth === 0) {
            const last = data.slice(itemStart, i + 1)
            const raw = this.itemLength ? this.itemParts.join("") + last : last
            this.itemParts.length = 0
            this.itemLength = 0
            try {
              const parsed = JSON.parse(raw)
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                emitted.push(parsed)
              }
            } catch {
              this.parseFailures++
            }
          }
        }
        continue
      }

      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === ",") continue
      if (ch === "]") {
        this.done = true
        break
      }
      if (ch === "{") {
        itemStart = i
        this.depth = 1
        this.inString = false
        this.escaped = false
      }
    }
    if (this.depth > 0) {
      this.itemParts.push(data.slice(itemStart))
      this.itemLength += data.length - itemStart
    }
    return emitted
  }
}

const AST_SKIP_KEYS = new Set([
  "__typename",
  "id",
  "sourceItemId",
  "conversationId",
  "requestId",
  "responseId",
  "clientTurnId",
  "draftId",
  "resumeToken",
  "language",
  "mimeType",
  "url",
  "uri",
  "href",
])

function extractAstText(node, parts, topLevel = false) {
  if (!node) return
  if (Array.isArray(node)) {
    for (const item of node) {
      const before = parts.length
      extractAstText(item, parts, false)
      if (topLevel && parts.length > before && parts[parts.length - 1] && !parts[parts.length - 1].endsWith("\n")) {
        parts.push("\n")
      }
    }
    return
  }
  if (typeof node === "object") {
    for (const key of ["markdownResponse", "markdown", "displayText", "code"]) {
      if (typeof node[key] === "string" && node[key]) {
        parts.push(node[key])
        return
      }
    }
    if (typeof node.text === "string" && node.text) {
      parts.push(node.text)
      return
    }
    if (node.text && typeof node.text === "object") {
      extractAstText(node.text, parts, false)
      return
    }
    for (const [k, v] of Object.entries(node)) {
      if (AST_SKIP_KEYS.has(k)) continue
      if (v && typeof v === "object") extractAstText(v, parts, false)
    }
  }
}

const THOUGHT_HEADER_KEYS = ["thoughtHeader", "thoughtToolHeader", "toolThoughtHeader", "header", "title"]
const THOUGHT_BODY_KEYS = [
  "thoughtBody",
  "thoughtSnippet",
  "markdownResponse",
  "markdown",
  "summary",
  "modelThoughtSummary",
  "displayText",
  "text",
]
const THOUGHT_SKIP_KEYS = new Set([
  "__typename",
  "id",
  "statusUpdateResponses",
  "toolIconUrl",
  ...THOUGHT_HEADER_KEYS,
  ...THOUGHT_BODY_KEYS,
])

function extractThoughtTexts(node, out) {
  if (!node) return
  if (typeof node === "string") {
    const s = node.trim()
    if (s && !out.includes(s)) out.push(s)
    return
  }
  if (Array.isArray(node)) {
    for (const item of node) extractThoughtTexts(item, out)
    return
  }
  if (typeof node === "object") {
    for (const hk of THOUGHT_HEADER_KEYS) {
      if (typeof node[hk] === "string") {
        const hs = node[hk].trim()
        if (hs && !out.includes(hs)) out.push(hs)
      }
    }
    for (const bk of THOUGHT_BODY_KEYS) {
      const bv = node[bk]
      if (typeof bv === "string") {
        const bs = bv.trim()
        if (bs && !out.includes(bs)) out.push(bs)
      } else if (bv && typeof bv === "object") {
        extractThoughtTexts(bv, out)
      }
    }
    for (const [k, v] of Object.entries(node)) {
      if (THOUGHT_SKIP_KEYS.has(k)) continue
      if (v && typeof v === "object") extractThoughtTexts(v, out)
    }
  }
}

export function extractFrameSnapshot(item) {
  const snap = {
    phase: "",
    errors: [],
    conversationId: "",
    requestId: "",
    responseId: "",
    text: "",
    thoughts: [],
  }
  if (!item || typeof item !== "object") return snap

  if (Array.isArray(item.errors)) {
    for (const err of item.errors) {
      if (err && typeof err === "object") snap.errors.push(err)
      else if (typeof err === "string" && err.trim()) snap.errors.push({ message: err.trim() })
    }
  }
  if (item.error && typeof item.error === "object") snap.errors.push(item.error)
  else if (typeof item.error === "string" && item.error.trim()) snap.errors.push({ message: item.error.trim() })

  const gen = item?.data?.generate
  if (!gen || typeof gen !== "object") return snap

  if (typeof gen.phase === "string" && gen.phase) snap.phase = gen.phase
  if (gen.error && typeof gen.error === "object") snap.errors.push(gen.error)
  if (typeof gen.conversationId === "string" && gen.conversationId) snap.conversationId = gen.conversationId
  if (typeof gen.requestId === "string" && gen.requestId) snap.requestId = gen.requestId

  const turn = gen.turn
  if (!turn || typeof turn !== "object") return snap

  const cti = turn.currentTurnIdentifiers
  if (cti && typeof cti === "object") {
    if (typeof cti.conversationId === "string" && cti.conversationId) snap.conversationId = cti.conversationId
    if (typeof cti.requestId === "string" && cti.requestId) snap.requestId = cti.requestId
    if (typeof cti.responseId === "string" && cti.responseId) snap.responseId = cti.responseId
  }

  const resp = turn.response && typeof turn.response === "object" ? turn.response : turn
  if (typeof resp.selectedResponseId === "string" && resp.selectedResponseId) {
    snap.responseId = resp.selectedResponseId
  }

  let chosen = null
  if (Array.isArray(resp.modelResponses) && resp.modelResponses.length) {
    if (resp.selectedResponseId) {
      chosen = resp.modelResponses.find((m) => m && m.responseId === resp.selectedResponseId) || null
    }
    if (!chosen) chosen = resp.modelResponses.find((m) => m && typeof m === "object") || null
  }

  if (chosen) {
    if (!snap.responseId && typeof chosen.responseId === "string") snap.responseId = chosen.responseId
    if (typeof chosen.markdownResponse === "string" && chosen.markdownResponse.trim()) {
      snap.text = chosen.markdownResponse
    } else if (chosen.textResponse && typeof chosen.textResponse.text === "string" && chosen.textResponse.text.trim()) {
      snap.text = chosen.textResponse.text
    } else if (typeof chosen.textResponse === "string" && chosen.textResponse.trim()) {
      snap.text = chosen.textResponse
    }
    for (const tk of ["thinkingState", "thoughtSteps", "thoughtBlocks", "thoughts", "structuredThought", "structuredThoughtSteps"]) {
      if (chosen[tk]) extractThoughtTexts(chosen[tk], snap.thoughts)
    }
  }

  for (const tk of ["thinkingState", "thoughtSteps", "thoughtBlocks"]) {
    if (resp[tk]) extractThoughtTexts(resp[tk], snap.thoughts)
  }

  if (!snap.text && Array.isArray(resp?.selectedParsedResponse?.constrainedChildren)) {
    const astParts = []
    extractAstText(resp.selectedParsedResponse.constrainedChildren, astParts, true)
    const joined = astParts.join("").trim()
    if (joined) snap.text = joined
  }

  if (Array.isArray(resp.statusUpdateResponses)) {
    for (const su of resp.statusUpdateResponses) {
      const remy = su?.remyProcessingState
      if (remy && typeof remy === "object") {
        if (remy.remyModelThoughtSummary) extractThoughtTexts(remy.remyModelThoughtSummary, snap.thoughts)
        if (typeof remy.modelThoughtSummary === "string") extractThoughtTexts(remy.modelThoughtSummary, snap.thoughts)
      }
    }
  }

  return snap
}

export class IncrementalFrameDeltaTracker {
  constructor() {
    this.emittedText = ""
    this.thoughtSlots = []
    this.emittedThought = ""
  }

  static diffRevisedText(prev, curr) {
    if (!curr) return ""
    if (!prev) return curr
    if (curr.startsWith(prev)) return curr.slice(prev.length)

    const searchStart = Math.max(0, prev.length - 48)
    for (const win of [24, 16, 10, 6, 4]) {
      if (prev.length >= win) {
        const anchor = prev.slice(-win)
        if (anchor.trim()) {
          const pos = curr.indexOf(anchor, searchStart)
          if (pos !== -1) return curr.slice(pos + win)
        }
      }
    }
    if (curr.length > prev.length) return curr.slice(prev.length)
    return ""
  }

  nextDeltas(snap) {
    const thoughtParts = []
    const rawThoughts = Array.isArray(snap?.thoughts) ? snap.thoughts.filter(Boolean).map(String) : []
    if (rawThoughts.length) {
      if (!this.thoughtSlots.length) {
        this.thoughtSlots = [...rawThoughts]
        const joined = rawThoughts.join("\n")
        thoughtParts.push(joined)
        this.emittedThought = joined
      } else if (rawThoughts.length >= this.thoughtSlots.length) {
        const lastIdx = this.thoughtSlots.length - 1
        for (let i = 0; i < rawThoughts.length; i++) {
          const item = rawThoughts[i]
          if (i < lastIdx) {
            this.thoughtSlots[i] = item
          } else if (i === lastIdx) {
            const prev = this.thoughtSlots[i]
            if (item !== prev) {
              const d = IncrementalFrameDeltaTracker.diffRevisedText(prev, item)
              if (d) {
                thoughtParts.push(d)
                this.emittedThought += d
              }
              this.thoughtSlots[i] = item
            }
          } else if (!this.thoughtSlots.includes(item)) {
            const sep = this.emittedThought && !this.emittedThought.endsWith("\n") ? "\n" : ""
            thoughtParts.push(sep + item)
            this.emittedThought += sep + item
            this.thoughtSlots.push(item)
          }
        }
      } else {
        for (const item of rawThoughts) {
          if (this.thoughtSlots.includes(item)) continue
          const prevLast = this.thoughtSlots[this.thoughtSlots.length - 1]
          if (item.startsWith(prevLast)) {
            const sub = item.slice(prevLast.length)
            if (sub) {
              thoughtParts.push(sub)
              this.emittedThought += sub
            }
            this.thoughtSlots[this.thoughtSlots.length - 1] = item
          } else {
            const sep = this.emittedThought && !this.emittedThought.endsWith("\n") ? "\n" : ""
            thoughtParts.push(sep + item)
            this.emittedThought += sep + item
            this.thoughtSlots.push(item)
          }
        }
      }
    }

    let textDelta = ""
    const text = String(snap?.text || "")
    if (text && text !== this.emittedText) {
      textDelta = IncrementalFrameDeltaTracker.diffRevisedText(this.emittedText, text)
      if (textDelta) {
        this.emittedText = text
      }
    }

    return { thoughtDelta: thoughtParts.join(""), textDelta }
  }
}

export function extractErrorCode(err) {
  if (!err || typeof err !== "object") return "UNKNOWN"
  const candidates = [
    err.code,
    err.status,
    err.extensions?.code,
    err.extensions?.status?.code,
  ]
  const details = [
    ...(Array.isArray(err.details) ? err.details : []),
    ...(Array.isArray(err.extensions?.status?.details) ? err.extensions.status.details : []),
  ]
  for (const d of details) {
    if (d?.metadata?.bard_error_code != null) candidates.unshift(d.metadata.bard_error_code)
  }
  for (const c of candidates) {
    if (typeof c === "number" && Number.isFinite(c)) return String(Math.trunc(c))
    if (typeof c === "string" && c.trim()) return c.trim()
  }
  return "UNKNOWN"
}

function isXsrf400(httpStatus, bodyText, errors) {
  if (httpStatus === 400 && /XsrfException|XSRF token|XsrfData/i.test(bodyText || "")) return true
  for (const err of errors || []) {
    const raw = JSON.stringify(err || {})
    if (raw.includes(XSRF_ERROR_TYPE_URL) || /XsrfException|XSRF token/i.test(raw)) return true
  }
  return false
}

export function classifyUpstreamFailure(httpStatus, errors, finalPhase) {
  const codes = (errors || []).map(extractErrorCode)
  const msg = (errors || [])
    .map((e) => e?.message || e?.error || "")
    .filter(Boolean)
    .join("; ")

  if (httpStatus === 401 || httpStatus === 403 || codes.some((c) => AUTH_EXPIRED_CODES.has(c))) {
    return new AgxUpstreamError(
      `Gemini 網頁登入態已失效（HTTP ${httpStatus}, code=${codes[0] || "AUTH"}）。${msg || "請重新匯入 Dia Cookie。"}`,
      { status: 401, code: "auth_expired", signIn: "expired" },
    )
  }
  if (httpStatus === 429 || codes.some((c) => RATE_LIMIT_CODES.has(c))) {
    return new AgxUpstreamError(
      `Gemini 網頁配額觸發限流（code=${codes[0] || "429"}）。${msg || "請稍後重試或切換其他模型。"}`,
      { status: 429, code: "rate_limit_exceeded" },
    )
  }
  if (httpStatus !== 200 || (errors && errors.length > 0 && finalPhase !== "COMPLETED") || finalPhase === "FAILED") {
    return new AgxUpstreamError(
      `Gemini 網頁上游錯誤（HTTP ${httpStatus}, phase=${finalPhase || "unknown"}, code=${codes[0] || "UNKNOWN"}）${msg ? `: ${msg}` : ""}`,
      { status: 502, code: "upstream_error" },
    )
  }
  return null
}

// ============================================================================
// Streaming turn execution
// ============================================================================

const TRANSIENT_HTTP_STATUSES = new Set([500, 502, 503, 504])

function isTransientHttpStatus(status) {
  return TRANSIENT_HTTP_STATUSES.has(Number(status))
}

function isTransientFetchError(err, parentSignal) {
  if (!err || parentSignal?.aborted) return false
  if (err instanceof AgxUpstreamError) {
    return err.code === "timeout" || isTransientHttpStatus(err.status)
  }
  if (err.name === "AbortError") return false
  return true
}

function sleepWithAbort(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException("Aborted", "AbortError"))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason || new DOMException("Aborted", "AbortError"))
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    if (signal) signal.addEventListener("abort", onAbort, { once: true })
  })
}

export async function streamGeminiTurn({
  prompt,
  model,
  effort = "",
  state,
  cookieStr,
  agentMode = true,
  defaultMaxEffort = false,
  forceMaxEffort = false,
  timeoutMs = DEFAULT_STREAM_TIMEOUT_MS,
  signal,
  onDelta,
  onSessionUpdate,
  maxTransientRetries = 2,
  retryBaseDelayMs = 600,
} = {}) {
  const resolved = resolveModelAndEffort(model, effort, state, { defaultMaxEffort, forceMaxEffort })
  const rpcPrefix = normalizeRpcPrefix(state?.rpc_prefix || DEFAULT_RPC_PREFIX)
  const bl = String(state?.bl || DEFAULT_BL)
  const locale = String(state?.account_locale || "en-US")
  const gqlSig = String(state?.gql_sub_signature || DEFAULT_GQL_SIGNATURE)
  const useAgent = agentMode && state?.agent_supported !== false
  const featureEnum = useAgent ? FEATURE_MODE_MAP.remy : FEATURE_MODE_MAP.chat

  let currentCookie = cookieStr
  let xsrf = String(state?.graphql_xsrf || "")
  if (!xsrf) {
    const r = await fetchGraphqlXsrf(currentCookie, rpcPrefix, { signal })
    if (r.cookieChanged) currentCookie = r.cookieStr
    xsrf = r.token
    if (xsrf || r.cookieChanged) {
      await onSessionUpdate?.({ cookieStr: currentCookie, graphql_xsrf: xsrf })
    }
  }

  const runOnce = async (xsrfToken) => {
    const turnId = crypto.randomUUID()
    const reqObj = {
      query: { text: prompt, isZeroStatePrompt: false },
      enableTokenStreaming: true,
      disableQuiz: false,
      clientCapabilities: ["AST", "MULTI_MODE_PICKER"],
      isAgentChat: Boolean(featureEnum),
      clientTurnId: turnId,
      identifiers: { conversationId: "" },
    }
    if (featureEnum) reqObj.userSelectedFeatureMode = featureEnum
    if (resolved.modeId) reqObj.requestedModeId = resolved.modeId
    if (resolved.modeCatEnum && resolved.modeCatEnum !== "MODE_CATEGORY_UNSPECIFIED") {
      reqObj.requestedModeCategory = resolved.modeCatEnum
    }
    if (resolved.thinkingEnum && resolved.thinkingEnum !== "THINKING_LEVEL_UNSPECIFIED") {
      reqObj.requestedThinkingLevel = resolved.thinkingEnum
    }

    const body = JSON.stringify({
      querySignature: gqlSig,
      variables: {
        input: { request: reqObj, clientTurnId: turnId },
        turnConnections: [],
        sidebarConnections: [],
        isAgentDirectMessage: false,
      },
    })

    const extHeader = buildExt525001261({
      bl,
      locale,
      modeCategoryNum: resolved.modeCatNum,
      thinkingLevelNum: resolved.thinkingNum,
      modeId: resolved.modeId,
    })
    const { gqlSubUrl } = buildRpcEndpoints(rpcPrefix)

    const ac = new AbortController()
    let idleTimer = setTimeout(() => ac.abort(new AgxUpstreamError("Gemini 網頁回應逾時。", { status: 504, code: "timeout" })), timeoutMs)
    const resetIdle = () => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => ac.abort(new AgxUpstreamError("Gemini 網頁回應逾時。", { status: 504, code: "timeout" })), timeoutMs)
    }
    const onParentAbort = () => ac.abort(signal?.reason || new DOMException("Aborted", "AbortError"))
    if (signal) {
      if (signal.aborted) {
        clearTimeout(idleTimer)
        throw signal.reason || new DOMException("Aborted", "AbortError")
      }
      signal.addEventListener("abort", onParentAbort, { once: true })
    }

    try {
      const res = await fetch(gqlSubUrl, {
        method: "POST",
        headers: {
          "User-Agent": DEFAULT_USER_AGENT,
          Origin: GEMINI_ORIGIN,
          Referer: `${GEMINI_ORIGIN}/`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-Framework-XSRF-Token": xsrfToken,
          "x-goog-ext-525001261-bin": extHeader,
          ...(currentCookie ? { Cookie: currentCookie } : {}),
        },
        body,
        signal: ac.signal,
      })

      const merged = mergeSetCookieHeaders(currentCookie, getSetCookiesFromResponse(res))
      if (merged.changed) {
        currentCookie = merged.cookieStr
        await onSessionUpdate?.({ cookieStr: currentCookie })
      }

      const parser = new GraphQLArrayStreamParser()
      const tracker = new IncrementalFrameDeltaTracker()
      const decoder = new TextDecoder("utf-8")
      let rawPrefix = ""
      let finalPhase = ""
      let bestText = ""
      let responseId = ""
      let emittedAnyOutput = false
      const allErrors = []
      const thoughtList = []

      const processItems = async (items) => {
        for (const item of items) {
          const snap = extractFrameSnapshot(item)
          if (snap.phase) finalPhase = snap.phase
          if (snap.responseId) responseId = snap.responseId
          if (snap.errors.length) allErrors.push(...snap.errors)
          if (snap.text && (snap.text.length >= bestText.length || TERMINAL_PHASES.has(snap.phase))) {
            bestText = snap.text
          }
          for (const t of snap.thoughts) {
            if (!thoughtList.includes(t)) thoughtList.push(t)
          }

          // Withhold XSRF-400 error frames from downstream callbacks so retry stays invisible
          if (snap.errors.length && isXsrf400(res.status, "", snap.errors)) continue

          const { thoughtDelta, textDelta } = tracker.nextDeltas(snap)
          if (thoughtDelta || textDelta) {
            emittedAnyOutput = true
            await onDelta?.({ thoughtDelta, textDelta, snap })
          }
        }
      }

      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader()
        try {
          while (true) {
            const { value, done } = await reader.read()
            if (done) break
            resetIdle()
            const textChunk = decoder.decode(value, { stream: true })
            if (rawPrefix.length < 4096) rawPrefix += textChunk.slice(0, 4096 - rawPrefix.length)
            const items = parser.push(textChunk)
            if (items.length) await processItems(items)
          }
          const tail = decoder.decode()
          if (tail) {
            const items = parser.push(tail)
            if (items.length) await processItems(items)
          }
        } finally {
          reader.releaseLock()
        }
      } else {
        const text = await res.text()
        rawPrefix = text.slice(0, 4096)
        const items = parser.push(text)
        if (items.length) await processItems(items)
      }

      // Emit any remaining text from bestText if the final frame had text not yet emitted
      if (bestText && bestText !== tracker.emittedText) {
        const { textDelta } = tracker.nextDeltas({ text: bestText, thoughts: [] })
        if (textDelta) {
          emittedAnyOutput = true
          await onDelta?.({ thoughtDelta: "", textDelta, snap: { text: bestText, phase: finalPhase } })
        }
      }

      return {
        httpStatus: res.status,
        rawPrefix,
        finalPhase,
        responseId,
        text: bestText,
        thoughts: thoughtList.join("\n"),
        errors: allErrors,
        emittedAnyOutput,
        resolved,
        parseFailures: parser.parseFailures,
        discardedTailChars: parser.discardedTailChars,
      }
    } finally {
      clearTimeout(idleTimer)
      if (signal) signal.removeEventListener("abort", onParentAbort)
    }
  }

  const runWithTransientRetry = async (xsrfToken) => {
    const retries = Math.max(0, Number(maxTransientRetries) || 0)
    let attempt = 0
    while (true) {
      try {
        const res = await runOnce(xsrfToken)
        if (
          !res.emittedAnyOutput &&
          isTransientHttpStatus(res.httpStatus) &&
          attempt < retries &&
          !signal?.aborted
        ) {
          attempt += 1
          await sleepWithAbort(retryBaseDelayMs * 2 ** (attempt - 1), signal)
          continue
        }
        return res
      } catch (err) {
        if (isTransientFetchError(err, signal) && attempt < retries) {
          attempt += 1
          await sleepWithAbort(retryBaseDelayMs * 2 ** (attempt - 1), signal)
          continue
        }
        throw err
      }
    }
  }

  let result = await runWithTransientRetry(xsrf)

  // Single-shot silent XSRF refresh + retry if Google rejected stale XSRF token
  if (!result.emittedAnyOutput && isXsrf400(result.httpStatus, result.rawPrefix, result.errors) && currentCookie) {
    const refreshed = await fetchGraphqlXsrf(currentCookie, rpcPrefix, { signal })
    if (refreshed.cookieChanged) currentCookie = refreshed.cookieStr
    if (refreshed.token && refreshed.token !== xsrf) {
      xsrf = refreshed.token
      await onSessionUpdate?.({ cookieStr: currentCookie, graphql_xsrf: xsrf })
      result = await runWithTransientRetry(xsrf)
    }
  }

  // Diagnostics fingerprint for an empty turn. Only the first 300 chars of the raw
  // body head are kept (never the full body, never request cookies/tokens) so the
  // error message itself can tell "Gemini returned nothing" from "frames died".
  const diagnostics = {
    httpStatus: result.httpStatus,
    finalPhase: result.finalPhase || "unknown",
    parseFailures: result.parseFailures || 0,
    discardedTailChars: result.discardedTailChars || 0,
    rawPrefixHead: String(result.rawPrefix || "").slice(0, 300),
  }
  result.diagnostics = diagnostics
  const hasUpstreamError = Array.isArray(result.errors) && result.errors.length > 0
  if (!result.text && !hasUpstreamError && result.httpStatus === 200) {
    if (result.finalPhase !== "COMPLETED") {
      // HTTP 200 with zero output and a non-terminal phase used to sail through as a
      // successful empty stop; fail loud so the turn is never silently dropped.
      throw new AgxUpstreamError(
        `Gemini 網頁回傳 HTTP 200 但零輸出（phase=${diagnostics.finalPhase}, parseFailures=${diagnostics.parseFailures}, discardedTailChars=${diagnostics.discardedTailChars}, rawPrefixHead=${JSON.stringify(diagnostics.rawPrefixHead)}）。上游可能提前斷流或串流幀解析失敗，請重試；若持續出現請重新匯入 Dia Cookie。`,
        { status: 502, code: "empty_upstream_response" },
      )
    }
    // A truly empty COMPLETED turn (e.g. modelResponses: []) may be legitimate; keep it
    // but flag it so the caller can log it.
    result.emptyCompleted = true
  }

  const err = classifyUpstreamFailure(result.httpStatus, result.errors, result.finalPhase)
  if (err) throw err

  return result
}
