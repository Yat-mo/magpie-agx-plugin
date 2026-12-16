/**
 * AGX · Gemini Web — Native Magpie Provider Plugin.
 *
 * Bridges your Gemini Web Agent quota pool (`gemini.google.com/agent`) directly into
 * Magpie & Alma via OpenAI Responses, OpenAI Chat Completions, and Anthropic Messages.
 */

import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MODELS,
  ICON_DATA_URI,
  NPM_ANTHROPIC,
  NPM_CHAT,
  NPM_RESPONSES,
  PROVIDER_ID,
  PROVIDER_NAME,
  VIRTUAL_BASE_URL,
  buildModelsFromAccountState,
  inferPlanFromModels,
} from "./lib/constants.mjs"
import {
  extractAuthuserFromRaw,
  extractBrowserGoogleSession,
  hasCoreGoogleCookies,
  parseCookieInput,
} from "./lib/cookie-store.mjs"
import {
  AGX_COOKIE_BRIDGE_ENABLED_KEY,
  AGX_COOKIE_BRIDGE_PATH_KEY,
  resolveAgxCookiePath,
  writeAgxCookieFile,
} from "./lib/agx-cookie-bridge.mjs"
import {
  AgxUpstreamError,
  authuserSlotOf,
  discoverBestSession,
  scoreAccountState,
  streamGeminiTurn,
  syncSession,
} from "./lib/gemini-bg3.mjs"
import { createQuotaCooldowns } from "./lib/quota-cooldown.mjs"
import {
  buildModelsListResponse,
  buildProtocolErrorResponse,
  estimateTokens,
  executeProtocolRequest,
  parseAnthropicMessagesRequest,
  parseOpenAiChatRequest,
  parseOpenAiResponsesRequest,
} from "./lib/translator.mjs"

const FELL_BACK = Symbol.for("magpie.fellBack")
const FELL_BACK_WHY = Symbol.for("magpie.fellBackWhy")

const SYNC_FRESH_TTL_MS = 5 * 60 * 1000
const DIA_REFRESH_COOLDOWN_MS = 30 * 1000

function getBoolOption(magpie, key, fallback) {
  try {
    const val = magpie?.option?.(PROVIDER_ID, key)
    if (typeof val === "boolean") return val
  } catch {}
  return fallback
}

function getStringOption(magpie, key) {
  try {
    const val = magpie?.option?.(PROVIDER_ID, key)
    if (typeof val === "string") return val
  } catch {}
  return undefined
}

function toConfigModel(m) {
  const variants = Object.fromEntries((m.efforts || ["low", "medium", "high", "xhigh", "max"]).map((e) => [e, {}]))
  return {
    id: m.id,
    name: m.name,
    reasoning: true,
    attachment: false,
    tool_call: true,
    temperature: false,
    limit: {
      context: m.context || DEFAULT_CONTEXT_WINDOW,
      output: m.output || DEFAULT_MAX_OUTPUT_TOKENS,
    },
    modalities: {
      input: ["text"],
      output: ["text"],
    },
    variants,
    provider: {
      npm: NPM_RESPONSES,
      api: VIRTUAL_BASE_URL,
    },
    also: [NPM_CHAT, NPM_ANTHROPIC],
  }
}

function toRuntimeModel(m) {
  const variants = Object.fromEntries((m.efforts || ["low", "medium", "high", "xhigh", "max"]).map((e) => [e, {}]))
  return {
    id: m.id,
    providerID: PROVIDER_ID,
    name: m.name,
    api: {
      id: m.id,
      url: VIRTUAL_BASE_URL,
      npm: NPM_RESPONSES,
    },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: {
      context: m.context || DEFAULT_CONTEXT_WINDOW,
      output: m.output || DEFAULT_MAX_OUTPUT_TOKENS,
    },
    capabilities: {
      temperature: false,
      reasoning: true,
      attachment: false,
      toolcall: true,
      input: { text: true, image: false, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    variants,
    also: [NPM_CHAT, NPM_ANTHROPIC],
  }
}

function extractRawCookieFromAuth(stored) {
  if (!stored || typeof stored !== "object") return { cookieStr: "", authuser: "0", meta: {} }
  const meta = stored.metadata && typeof stored.metadata === "object" ? stored.metadata : {}
  const raw = stored.type === "oauth" ? String(stored.access || "") : String(stored.key || "")
  const parsed = parseCookieInput(raw)
  const authuser = String(meta.authuser || extractAuthuserFromRaw(raw) || "0")
  return { cookieStr: parsed, authuser, meta }
}

function hasUsableState(meta) {
  return Boolean(meta && meta.logged_in && (meta.snlm0e || meta.graphql_xsrf || meta.bl))
}

function isStateFresh(meta) {
  if (!hasUsableState(meta) || !meta.synced_at) return false
  const t = Date.parse(meta.synced_at)
  return Number.isFinite(t) && Date.now() - t < SYNC_FRESH_TTL_MS
}

export async function AgxGeminiWebPlugin({ client, magpie } = {}, pluginOptions = {}) {
  const defaultBrowser = String(pluginOptions?.browser || "dia").trim().toLowerCase()
  const defaultProfile = String(pluginOptions?.profile || "Default").trim() || "Default"
  const pinnedAuthuserRaw = String(pluginOptions?.authuser ?? "").trim()
  const pinnedAuthuser = /^\d+$/.test(pinnedAuthuserRaw) ? pinnedAuthuserRaw : ""
  // In-memory cache of the latest synced state per account to avoid redundant HTML fetches
  const sessionCache = new Map()
  let lastDiaRefreshAt = 0
  // authuser → cooling until. Filled when Gemini Web answers code=8 for that
  // /u/N slot; consulted by resolveSession/tryRefreshFromDia so a burned-out
  // account stops being selected without unpinning it in config.
  const quotaCooldowns = createQuotaCooldowns()
  const quotaRotationLog = (from, to) =>
    magpie?.log?.(
      `[agx] quota code=8 on /u/${from}; cooling ${Math.round(quotaCooldowns.ttlMs / 60000)} min, rotated to /u/${to}`,
    )

  // Export the live session to the Python agx CLI's cookie file so its MCP task
  // runtime (agx_task_start …) can reuse this plugin's login. Never throws into
  // the chat path and never logs cookie values.
  function bridgeCookieToAgx(cookieStr) {
    try {
      if (!getBoolOption(magpie, AGX_COOKIE_BRIDGE_ENABLED_KEY, true)) return
      const target = resolveAgxCookiePath(getStringOption(magpie, AGX_COOKIE_BRIDGE_PATH_KEY))
      const result = writeAgxCookieFile(cookieStr, target)
      if (result.status === "written") {
        magpie?.log?.(`[agx] cookie bridged to ${result.path}`)
      }
      return result
    } catch (err) {
      magpie?.log?.(`[agx] cookie bridge failed: ${err?.message || String(err)}`)
      return undefined
    }
  }

  async function persistAuth(oldAuth, { cookieStr, state, sourceOverride, browserOverride, profileOverride } = {}) {
    if (!client?.auth?.set || !oldAuth) return
    bridgeCookieToAgx(cookieStr)
    const prevMeta = oldAuth.metadata && typeof oldAuth.metadata === "object" ? oldAuth.metadata : {}
    const nextMeta = {
      ...prevMeta,
      ...(state && typeof state === "object" ? state : {}),
      ...(sourceOverride ? { source: sourceOverride } : {}),
      ...(browserOverride ? { browser: browserOverride } : {}),
      ...(profileOverride ? { profile: profileOverride } : {}),
    }
    try {
      if (oldAuth.type === "oauth") {
        await client.auth.set({
          path: { id: PROVIDER_ID },
          body: {
            type: "oauth",
            access: cookieStr || oldAuth.access || "",
            refresh: "",
            expires: 0,
            accountId: nextMeta.email || oldAuth.accountId || "dia-personal",
            metadata: nextMeta,
          },
        })
      } else {
        await client.auth.set({
          path: { id: PROVIDER_ID },
          body: {
            type: "api",
            key: cookieStr || oldAuth.key || "",
            metadata: nextMeta,
          },
        })
      }
    } catch {}
  }

  async function resolveSession(stored, { forceSync = false, signal } = {}) {
    const { cookieStr, authuser, meta } = extractRawCookieFromAuth(stored)
    if (!cookieStr || !hasCoreGoogleCookies(cookieStr)) return null

    const skip = quotaCooldowns.activeSet()
    const needsAutoUpgrade =
      !pinnedAuthuser &&
      !meta.authuser_auto_checked &&
      authuser === "0" &&
      scoreAccountState(meta) < 300
    // The account we would otherwise lock onto is quota-cooled → rediscover
    // around it instead of returning the same exhausted slot.
    const preferredAuthuser = pinnedAuthuser || authuser
    const preferredBlocked = Boolean(preferredAuthuser) && skip.has(String(preferredAuthuser))

    const cacheKey = stored.accountId || meta.email || "default"
    const cached = sessionCache.get(cacheKey)

    if (
      !forceSync &&
      !needsAutoUpgrade &&
      cached &&
      cached.cookieStr === cookieStr &&
      isStateFresh(cached.state) &&
      !quotaCooldowns.isCooling(authuserSlotOf(cached.state))
    ) {
      return { cookieStr: cached.cookieStr, state: cached.state, meta: { ...meta, ...cached.state } }
    }
    if (!forceSync && !needsAutoUpgrade && hasUsableState(meta) && !quotaCooldowns.isCooling(authuserSlotOf(meta))) {
      sessionCache.set(cacheKey, { cookieStr, state: meta })
      return { cookieStr, state: meta, meta }
    }

    const synced = needsAutoUpgrade || preferredBlocked
      ? await discoverBestSession(cookieStr, { signal, skipAuthusers: skip })
      : await syncSession(cookieStr, { authuser: preferredAuthuser, signal })
    const nextState = { ...synced.state, authuser_auto_checked: true }
    const nextMeta = { ...meta, ...nextState }
    sessionCache.set(cacheKey, { cookieStr: synced.cookieStr, state: nextState })
    if (nextState.email && nextState.email !== cacheKey) {
      sessionCache.set(nextState.email, { cookieStr: synced.cookieStr, state: nextState })
    }
    await persistAuth(stored, { cookieStr: synced.cookieStr, state: nextState })
    return { cookieStr: synced.cookieStr, state: nextState, meta: nextMeta }
  }

  async function tryRefreshFromDia(stored, { force = false, signal } = {}) {
    const meta = stored?.metadata && typeof stored.metadata === "object" ? stored.metadata : {}
    if (!force && meta.source !== "dia" && stored?.type !== "oauth") return null
    const now = Date.now()
    if (!force && now - lastDiaRefreshAt < DIA_REFRESH_COOLDOWN_MS) return null
    lastDiaRefreshAt = now

    const browser = String(meta.browser || defaultBrowser || "dia")
    const profile = String(meta.profile || defaultProfile || "Default")
    const extracted = await extractBrowserGoogleSession({ browser, profile })

    const skip = quotaCooldowns.activeSet()
    const pinnedBlocked = Boolean(pinnedAuthuser) && skip.has(String(pinnedAuthuser))
    let synced
    if (pinnedAuthuser && !pinnedBlocked) {
      synced = await discoverBestSession(extracted.cookieStr, { preferredAuthuser: pinnedAuthuser, signal })
    } else if (meta.authuser && meta.authuser_auto_checked && !skip.has(String(meta.authuser))) {
      const direct = await syncSession(extracted.cookieStr, { authuser: String(meta.authuser), signal })
      const sameAccount =
        (meta.gaia_id && direct.state.gaia_id === meta.gaia_id) ||
        (meta.email && direct.state.email && direct.state.email.toLowerCase() === String(meta.email).toLowerCase())
      if (sameAccount && String(direct.state.authuser) === String(meta.authuser)) {
        synced = { ...direct, state: { ...direct.state, authuser_auto_checked: true } }
      } else {
        synced = await discoverBestSession(extracted.cookieStr, {
          preferredGaiaId: meta.gaia_id || "",
          preferredEmail: meta.email || "",
          signal,
          skipAuthusers: skip,
        })
      }
    } else {
      synced = await discoverBestSession(extracted.cookieStr, { signal, skipAuthusers: skip })
    }

    const cacheKey = synced.state.email || stored?.accountId || "default"
    sessionCache.set(cacheKey, { cookieStr: synced.cookieStr, state: synced.state })
    if (stored) {
      await persistAuth(stored, {
        cookieStr: synced.cookieStr,
        state: synced.state,
        sourceOverride: "dia",
        browserOverride: extracted.browser,
        profileOverride: extracted.profileId,
      })
    }
    return {
      cookieStr: synced.cookieStr,
      state: synced.state,
      browser: extracted.browser,
      profileId: extracted.profileId,
      displayName: extracted.displayName,
    }
  }

  async function importDiaPersonalSignIn({ signal } = {}) {
    return {
      url: "",
      instructions: `正在從本機 ${defaultBrowser.toUpperCase()} (${defaultProfile === "Default" ? "Personal" : defaultProfile}) 讀取 .google.com 登入態並自動尋找最高等級帳號… 若系統彈出 macOS 鑰匙串視窗請點「允許」。`,
      method: "auto",
      async callback() {
        try {
          const extracted = await extractBrowserGoogleSession({ browser: defaultBrowser, profile: defaultProfile })
          const synced = await discoverBestSession(extracted.cookieStr, {
            preferredAuthuser: pinnedAuthuser,
            signal,
          })
          const acctId = synced.state.email || `${extracted.browser}-${extracted.displayName.toLowerCase()}`
          sessionCache.set(acctId, { cookieStr: synced.cookieStr, state: synced.state })
          bridgeCookieToAgx(synced.cookieStr)
          return {
            type: "success",
            provider: PROVIDER_ID,
            access: synced.cookieStr,
            refresh: "",
            expires: 0,
            accountId: acctId,
            metadata: {
              ...synced.state,
              source: "dia",
              browser: extracted.browser,
              profile: extracted.profileId,
              profile_display: extracted.displayName,
            },
          }
        } catch (err) {
          return { type: "failed", error: err?.message || String(err) }
        }
      },
    }
  }

  return {
    auth: {
      provider: PROVIDER_ID,
      icon: ICON_DATA_URI,
      keepAlive: false,
      importFrom: "Gemini cookie.txt or Copy as cURL text file",
      importFroms: {
        en: "Gemini cookie.txt or Copy as cURL text file",
        zh: "Gemini cookie.txt 或 Copy as cURL 文本文件",
        "zh-TW": "Gemini cookie.txt 或 Copy as cURL 純文字檔",
      },

      options: [
        {
          key: "auto_refresh_dia",
          placement: "top",
          default: true,
          label: "Auto-refresh from Dia (Personal) on expiry",
          labels: {
            en: "Auto-refresh from Dia (Personal) on expiry",
            zh: "过期时自动从 Dia (Personal) 重新读取 Cookie",
            "zh-TW": "過期時自動從 Dia (Personal) 重新讀取 Cookie",
          },
          description: "When Gemini Web returns 1061/401, re-reads Dia Personal cookies once (triggers macOS Keychain prompt unless allowed). Normal requests never touch Keychain.",
          descriptions: {
            zh: "仅在 Gemini 网页返回 1061/401 过期时从 Dia Personal 重读一次 Cookie（可能弹出钥匙串授权框）；平时对话不触发钥匙串。",
            "zh-TW": "僅在 Gemini 網頁回傳 1061/401 過期時從 Dia Personal 重讀一次 Cookie（可能彈出鑰匙串授權框）；平時對話不觸發鑰匙串。",
          },
        },
        {
          key: "stream_thoughts",
          placement: "top",
          default: true,
          label: "Stream Gemini thinking process",
          labels: {
            en: "Stream Gemini thinking process",
            zh: "流式输出思考过程",
            "zh-TW": "串流輸出思考過程",
          },
          description: "Forwards Gemini Web's thinking summary as reasoning_summary_text / reasoning_content.",
          descriptions: {
            zh: "将 Gemini 网页版思考摘要实时转为 reasoning_summary_text / reasoning_content。",
            "zh-TW": "將 Gemini 網頁版思考摘要即時轉為 reasoning_summary_text / reasoning_content。",
          },
        },
        {
          key: "default_max_effort",
          placement: "top",
          default: false,
          label: "Default Max reasoning effort (Deep Think)",
          labels: {
            en: "Default Max reasoning effort (Deep Think)",
            zh: "默认最高深度思考 (Deep Think / max)",
            "zh-TW": "預設最高深度思考 (Deep Think / max)",
          },
          description: "Uses Deep Think (max) whenever the caller does not explicitly pass reasoning.effort.",
          descriptions: {
            zh: "调用方未显式指定思考强度时，默认按 Deep Think (max) 发起请求。",
            "zh-TW": "呼叫方未明確指定思考強度時，預設以 Deep Think (max) 發送請求。",
          },
        },
        {
          key: "force_max_effort",
          placement: "top",
          default: false,
          label: "Force Max reasoning effort (override caller)",
          labels: {
            en: "Force Max reasoning effort (override caller)",
            zh: "强制最高深度思考 (Deep Think / max，覆盖客户端设定)",
            "zh-TW": "強制最高深度思考 (Deep Think / max，覆蓋客戶端設定)",
          },
          description: "Always uses Deep Think (max) even when Alma or another caller sends medium/high reasoning.effort.",
          descriptions: {
            zh: "无论调用方传入什么 reasoning.effort（如 medium/high），一律强制使用 Deep Think (max)。",
            "zh-TW": "不論呼叫方傳入什麼 reasoning.effort（如 medium/high），一律強制使用 Deep Think (max)。",
          },
        },
        {
          key: "agent_mode",
          default: true,
          label: "Use Gemini Web Agent mode (/agent)",
          labels: {
            en: "Use Gemini Web Agent mode (/agent)",
            zh: "启用 Gemini Web Agent 通道 (/agent)",
            "zh-TW": "啟用 Gemini Web Agent 通道 (/agent)",
          },
          description: "Uses FEATURE_MODE_REMY (/agent) when supported by your Google account; turn off to force standard web chat (/app).",
          descriptions: {
            zh: "账号支持时走 /agent (FEATURE_MODE_REMY) 通道；关闭则改走普通网页对话 (/app)。",
            "zh-TW": "帳號支援時走 /agent (FEATURE_MODE_REMY) 通道；關閉則改走普通網頁對話 (/app)。",
          },
        },
        {
          key: AGX_COOKIE_BRIDGE_ENABLED_KEY,
          default: true,
          label: "Share session with the agx task runtime (cookie bridge)",
          labels: {
            en: "Share session with the agx task runtime (cookie bridge)",
            zh: "将会话共享给 agx 任务运行时（Cookie 桥）",
            "zh-TW": "將對話共享予 agx 任務執行層（Cookie 橋）",
          },
          description: "Writes the current Gemini session cookie (0600) to ~/.config/agx/cookie.txt ($AGX_HOME honoured) after every refresh, so the Python agx MCP server (agx_task_start …) can dispatch Web Agent tasks with this login.",
          descriptions: {
            zh: "每次刷新后把当前 Gemini 会话 Cookie（0600）写到 ~/.config/agx/cookie.txt（遵循 $AGX_HOME），让 Python 版 agx MCP（agx_task_start …）用同一个登录派发 Web Agent 任务。",
            "zh-TW": "每次重新整理後把目前 Gemini 對話 Cookie（0600）寫到 ~/.config/agx/cookie.txt（跟隨 $AGX_HOME），令 Python 版 agx MCP（agx_task_start …）用同一個登入派發 Web Agent 任務。",
          },
        },
        {
          key: AGX_COOKIE_BRIDGE_PATH_KEY,
          default: "",
          label: "agx cookie file path (empty = ~/.config/agx/cookie.txt)",
          labels: {
            en: "agx cookie file path (empty = ~/.config/agx/cookie.txt)",
            zh: "agx Cookie 文件路径（留空 = ~/.config/agx/cookie.txt）",
            "zh-TW": "agx Cookie 檔案路徑（留空 = ~/.config/agx/cookie.txt）",
          },
          description: "Override where the bridge writes. Only used when the cookie bridge is enabled.",
          descriptions: {
            zh: "覆盖 Cookie 桥的写入位置；仅在 Cookie 桥启用时生效。",
            "zh-TW": "覆寫 Cookie 橋寫入位置；僅喺 Cookie 橋啟用時生效。",
          },
        },
        {
          key: "expose_effort_aliases",
          default: false,
          filtersModels: true,
          label: "Also expose -max / -xhigh model aliases",
          labels: {
            en: "Also expose -max / -xhigh model aliases",
            zh: "额外暴露 -max / -xhigh 模型别名",
            "zh-TW": "額外顯示 -max / -xhigh 模型別名",
          },
          description: "Off by default because Alma already provides a built-in reasoning effort selector.",
          descriptions: {
            zh: "默认关闭（Alma 自带思考强度选择器）；开启后会额外生成 -max / -xhigh 模型项。",
            "zh-TW": "預設關閉（Alma 內建思考強度選擇器）；開啟後會額外產生 -max / -xhigh 模型項。",
          },
        },
      ],

      methods: [
        {
          type: "oauth",
          label: "Import from Dia (Personal)",
          labels: {
            en: "Import from Dia (Personal)",
            zh: "一键导入本机 Dia (Personal) 登录态",
            "zh-TW": "一鍵匯入本機 Dia (Personal) 登入態",
          },
          authorize: importDiaPersonalSignIn,
        },
        {
          type: "api",
          label: "Paste Gemini Cookie or Copy as cURL",
          labels: {
            en: "Paste Gemini Cookie or Copy as cURL",
            zh: "粘贴 Gemini Cookie 或 Copy as cURL",
            "zh-TW": "貼上 Gemini Cookie 或 Copy as cURL",
          },
          placeholder: "__Secure-1PSID=... 或 curl 'https://gemini.google.com/agent' -H 'cookie: ...'",
        },
      ],

      async import(texts, { signal } = {}) {
        const results = []
        for (const text of texts) {
          try {
            const cookieStr = parseCookieInput(text)
            if (!hasCoreGoogleCookies(cookieStr)) {
              results.push({ type: "failed", error: "缺少核心 Google Cookie（__Secure-1PSID / SAPISID）。" })
              continue
            }
            const explicitAuthuser = extractAuthuserFromRaw(text)
            const synced = await discoverBestSession(cookieStr, {
              preferredAuthuser: explicitAuthuser || pinnedAuthuser,
              signal,
            })
            bridgeCookieToAgx(synced.cookieStr)
            results.push({
              type: "success",
              provider: PROVIDER_ID,
              access: synced.cookieStr,
              refresh: "",
              expires: 0,
              accountId: synced.state.email || "gemini-web-imported",
              metadata: { ...synced.state, source: "import" },
            })
          } catch (err) {
            results.push({ type: "failed", error: err?.message || String(err) })
          }
        }
        return results
      },

      async usage(getAuth, _provider, { signal } = {}) {
        const stored = await getAuth()
        if (!stored) return { error: "not signed in", signIn: "kept" }
        try {
          const sess = await resolveSession(stored, { forceSync: true, signal })
          if (!sess) return { error: "未設定有效的 Google Cookie", signIn: "expired" }
          const liveModels = buildModelsFromAccountState(sess.state)
          return {
            plan: inferPlanFromModels(sess.state),
            user: sess.state.email || stored.accountId || "Gemini Web",
            balance: `${liveModels.length} models · /u/${sess.state.authuser || "0"} · ${sess.state.agent_supported ? "/agent" : "/app"}`,
            windows: [],
            signIn: "renewed",
            actions: [
              {
                id: "refresh_dia",
                label: "Refresh Dia Cookie",
                labels: {
                  en: "Refresh Dia Cookie",
                  zh: "从 Dia (Personal) 刷新 Cookie",
                  "zh-TW": "從 Dia (Personal) 重新整理 Cookie",
                },
              },
            ],
          }
        } catch (err) {
          return {
            error: err?.message || String(err),
            signIn: err?.signIn || "kept",
            actions: [
              {
                id: "refresh_dia",
                label: "Refresh Dia Cookie",
                labels: {
                  en: "Refresh Dia Cookie",
                  zh: "从 Dia (Personal) 刷新 Cookie",
                  "zh-TW": "從 Dia (Personal) 重新整理 Cookie",
                },
              },
            ],
          }
        }
      },

      async action(getAuth, _provider, { id, signal } = {}) {
        if (id !== "refresh_dia") {
          throw new Error(`Unknown action: ${id}`)
        }
        const stored = await getAuth()
        const refreshed = await tryRefreshFromDia(stored, { force: true, signal })
        const count = Array.isArray(refreshed?.state?.available_models) ? refreshed.state.available_models.length : 0
        const plan = inferPlanFromModels(refreshed?.state)
        const slot = refreshed?.state?.authuser || "0"
        return {
          message: `Refreshed from Dia (${refreshed.displayName}) · ${plan} (/u/${slot}) · ${count} live models`,
          messages: {
            en: `Refreshed from Dia (${refreshed.displayName}) · ${plan} (/u/${slot}) · ${count} live models`,
            zh: `已从 Dia (${refreshed.displayName}) 刷新 Cookie · ${plan} (/u/${slot}) · ${count} 个可用模型`,
            "zh-TW": `已從 Dia (${refreshed.displayName}) 重新整理 Cookie · ${plan} (/u/${slot}) · ${count} 個可用模型`,
          },
        }
      },

      async loader(getAuth) {
        const stored = await getAuth()
        const { cookieStr } = extractRawCookieFromAuth(stored)
        if (!cookieStr) return {}

        return {
          baseURL: VIRTUAL_BASE_URL,
          apiKey: "agx-local-session",
          async fetch(input, init = {}) {
            const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url || ""
            const pathname = new URL(rawUrl, VIRTUAL_BASE_URL).pathname
            const method = (init.method || (input instanceof Request ? input.method : "POST")).toUpperCase()
            const signal = init.signal || (input instanceof Request ? input.signal : undefined)

            const inferredProto = /\/messages/i.test(pathname)
              ? "anthropic"
              : /\/responses/i.test(pathname)
                ? "responses"
                : "chat"

            if (/\/responses\/compact\/?$/i.test(pathname)) {
              return Response.json(
                {
                  error: {
                    message: "Server-side /responses/compact is not supported by AGX Gemini Web; fall back to local compaction.",
                    type: "invalid_request_error",
                    code: "unsupported_endpoint",
                  },
                },
                { status: 404 },
              )
            }

            const isModels = method === "GET" && /\/models\/?$/i.test(pathname)
            const isResponses = method === "POST" && /\/responses\/?$/i.test(pathname)
            const isMessages = method === "POST" && /\/messages\/?$/i.test(pathname)
            const isCountTokens = method === "POST" && /\/messages\/count_tokens\/?$/i.test(pathname)
            const isChat = method === "POST" && /\/chat\/completions\/?$/i.test(pathname)

            if (!isModels && !isResponses && !isMessages && !isCountTokens && !isChat) {
              return Response.json(
                { error: { message: `Unsupported AGX endpoint: ${method} ${pathname}`, type: "invalid_request_error" } },
                { status: 404 },
              )
            }

            const freshStored = (await getAuth().catch(() => stored)) || stored
            const exposeAliases = getBoolOption(magpie, "expose_effort_aliases", false)
            const streamThoughtsDefault = getBoolOption(magpie, "stream_thoughts", true)
            const defaultMaxEffort = getBoolOption(magpie, "default_max_effort", false)
            const forceMaxEffort = getBoolOption(magpie, "force_max_effort", false)
            const agentMode = getBoolOption(magpie, "agent_mode", true)
            const autoRefreshDia = getBoolOption(magpie, "auto_refresh_dia", true)

            if (isModels) {
              try {
                const sess = await resolveSession(freshStored, { forceSync: false, signal })
                const models = buildModelsFromAccountState(sess?.state, { exposeEffortAliases: exposeAliases })
                return Response.json(buildModelsListResponse(models))
              } catch (err) {
                if (signal?.aborted) throw err
                return buildProtocolErrorResponse(inferredProto, err)
              }
            }

            let bodyText = ""
            if (typeof init.body === "string") bodyText = init.body
            else if (init.body instanceof Uint8Array || Buffer.isBuffer(init.body)) bodyText = Buffer.from(init.body).toString("utf8")
            else if (input instanceof Request) bodyText = await input.text()

            let body = {}
            try {
              body = bodyText ? JSON.parse(bodyText) : {}
            } catch {
              return buildProtocolErrorResponse(inferredProto, Object.assign(new Error("Invalid JSON request body."), { status: 400 }))
            }

            let parsed
            try {
              if (isCountTokens) {
                const p = parseAnthropicMessagesRequest(body, { streamThoughtsDefault })
                return Response.json({ input_tokens: estimateTokens(p.prompt) })
              }
              if (isResponses) parsed = parseOpenAiResponsesRequest(body, { streamThoughtsDefault })
              else if (isMessages) parsed = parseAnthropicMessagesRequest(body, { streamThoughtsDefault })
              else parsed = parseOpenAiChatRequest(body, { streamThoughtsDefault })
            } catch (err) {
              return buildProtocolErrorResponse(inferredProto, err)
            }

            let sess
            try {
              sess = await resolveSession(freshStored, { forceSync: false, signal })
              if (!sess) {
                throw new AgxUpstreamError("AGX 尚未登入或 Cookie 無效，請在 Magpie 重新匯入 Dia (Personal) 登入態。", {
                  status: 401,
                  code: "authentication_error",
                  signIn: "expired",
                })
              }
            } catch (err) {
              if (signal?.aborted) throw err
              if (err?.signIn === "expired" && autoRefreshDia) {
                try {
                  const ref = await tryRefreshFromDia(freshStored, { signal })
                  if (ref) sess = { cookieStr: ref.cookieStr, state: ref.state }
                } catch {}
              }
              if (!sess) return buildProtocolErrorResponse(parsed.protocol, err)
            }

            const runTurn = async ({ prompt, model, effort, signal: turnSignal, onDelta }) => {
              let activeCookie = sess.cookieStr
              let activeState = sess.state
              let emittedAny = false

              const onSessionUpdate = async ({ cookieStr: nextCookie, graphql_xsrf } = {}) => {
                if (nextCookie) activeCookie = nextCookie
                if (graphql_xsrf) activeState = { ...activeState, graphql_xsrf }
                const cacheKey = activeState.email || freshStored.accountId || "default"
                sessionCache.set(cacheKey, { cookieStr: activeCookie, state: activeState })
                await persistAuth(freshStored, { cookieStr: activeCookie, state: activeState })
              }

              // A completed-but-silent turn used to vanish without a trace; log the
              // diagnostics fingerprint (body head capped at 300 chars, no cookies).
              const noteEmptyTurn = (result) => {
                if (result && result.emittedAnyOutput === false) {
                  const d = result.diagnostics || {}
                  magpie?.log?.(
                    `[agx] empty turn: phase=${d.finalPhase || "unknown"}, parseFailures=${d.parseFailures ?? 0}, discardedTailChars=${d.discardedTailChars ?? 0}, emptyCompleted=${Boolean(result.emptyCompleted)}, rawPrefixHead=${JSON.stringify(String(d.rawPrefixHead || ""))}`,
                  )
                }
                return result
              }

              const trackOutput = (d) => {
                if (d.thoughtDelta || d.textDelta) emittedAny = true
                return onDelta?.(d)
              }
              const attemptTurn = async (delta = trackOutput) =>
                noteEmptyTurn(
                  await streamGeminiTurn({
                    prompt,
                    model,
                    effort,
                    state: activeState,
                    cookieStr: activeCookie,
                    agentMode,
                    defaultMaxEffort,
                    forceMaxEffort,
                    signal: turnSignal,
                    onDelta: delta,
                    onSessionUpdate,
                  }),
                )

              try {
                return await attemptTurn()
              } catch (err) {
                if (!emittedAny && err?.signIn === "expired" && autoRefreshDia && !turnSignal?.aborted) {
                  const ref = await tryRefreshFromDia(freshStored, { signal: turnSignal }).catch(() => null)
                  if (ref) {
                    activeCookie = ref.cookieStr
                    activeState = ref.state
                    sess = { cookieStr: activeCookie, state: activeState }
                    return await attemptTurn(onDelta)
                  }
                }
                // code=8 is per /u/N slot, not per cookie jar: cool this account and
                // retry once on the next healthy one — no Dia/Keychain round trip.
                if (!emittedAny && err?.code === "rate_limit_exceeded" && !turnSignal?.aborted && activeState?.authuser != null) {
                  const from = authuserSlotOf(activeState)
                  quotaCooldowns.mark(from)
                  const next = await resolveSession(freshStored, { forceSync: true, signal: turnSignal }).catch(() => null)
                  const to = next ? authuserSlotOf(next.state) : ""
                  if (to && to !== from) {
                    activeCookie = next.cookieStr
                    activeState = next.state
                    sess = { cookieStr: activeCookie, state: activeState }
                    quotaRotationLog(from, to)
                    return await attemptTurn(onDelta)
                  }
                }
                throw err
              }
            }

            try {
              return await executeProtocolRequest(parsed, runTurn, { signal })
            } catch (err) {
              if (signal?.aborted) throw err
              return buildProtocolErrorResponse(parsed.protocol, err)
            }
          },
        }
      },
    },

    async config(config) {
      config.provider ??= {}
      const was = config.provider[PROVIDER_ID] ?? {}
      const defaultMap = Object.fromEntries(DEFAULT_MODELS.map((m) => [m.id, toConfigModel(m)]))
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: NPM_RESPONSES,
        api: VIRTUAL_BASE_URL,
        ...was,
        models: { ...defaultMap, ...(was.models ?? {}) },
      }
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth, signal } = {}) {
        const exposeAliases = getBoolOption(magpie, "expose_effort_aliases", false)
        if (!auth) return provider.models
        try {
          const sess = await resolveSession(auth, { forceSync: true, signal })
          if (sess?.state) {
            const live = buildModelsFromAccountState(sess.state, { exposeEffortAliases: exposeAliases })
            return Object.fromEntries(live.map((m) => [m.id, toRuntimeModel(m)]))
          }
        } catch (err) {
          if (err?.signIn === "expired") throw err
          const fallback = Object.fromEntries(DEFAULT_MODELS.map((m) => [m.id, toRuntimeModel(m)]))
          fallback[FELL_BACK] = true
          fallback[FELL_BACK_WHY] = err?.message || String(err)
          return fallback
        }
        const fallback = Object.fromEntries(DEFAULT_MODELS.map((m) => [m.id, toRuntimeModel(m)]))
        fallback[FELL_BACK] = true
        return fallback
      },
    },
  }
}

export default {
  id: PROVIDER_ID,
  server: AgxGeminiWebPlugin,
}
