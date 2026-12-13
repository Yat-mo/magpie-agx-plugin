/**
 * Shared constants, model catalogs, and protocol mappings for the AGX Gemini Web Magpie plugin.
 */

export const PROVIDER_ID = "agx"
export const PROVIDER_NAME = "AGX · Gemini Web"
export const VIRTUAL_BASE_URL = "https://gemini.google.com/v1"

export const NPM_RESPONSES = "@ai-sdk/openai"
export const NPM_CHAT = "@ai-sdk/openai-compatible"
export const NPM_ANTHROPIC = "@ai-sdk/anthropic"

export const GEMINI_ORIGIN = "https://gemini.google.com"
export const DEFAULT_RPC_PREFIX = "/_/BardChatUi"
export const DEFAULT_BL = "boq_gemini-web-uiserver_20261120.16_p0"
export const DEFAULT_GQL_SIGNATURE = "2//jkyLeqbh5nmFyM/1TSaWdaQv9jYNtCq858xN60Xi+M="
export const DEFAULT_CAPABILITIES_IDS = [4, 33, 22, 6, 16, 19, 20, 38]
export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"

export const XSRF_ERROR_TYPE_URL = "type.googleapis.com/fava.request.XsrfData"

export const DEFAULT_CONTEXT_WINDOW = 1048576
export const DEFAULT_MAX_OUTPUT_TOKENS = 65536
export const DEFAULT_STREAM_TIMEOUT_MS = 600_000

export const ICON_DATA_URI =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMDAgMTAwIj48ZGVmcz48bGluZWFyR3JhZGllbnQgaWQ9ImciIHgxPSIwJSIgeTE9IjAlIiB4Mj0iMTAwJSIgeTI9IjEwMCUiPjxzdG9wIG9mZnNldD0iMCUiIHN0b3AtY29sb3I9IiMwZDk0ODgiLz48c3RvcCBvZmZzZXQ9IjEwMCUiIHN0b3AtY29sb3I9IiM0ZjQ2ZTUiLz48L2xpbmVhckdyYWRpZW50PjwvZGVmcz48cmVjdCB4PSI0IiB5PSI0IiB3aWR0aD0iOTIiIGhlaWdodD0iOTIiIHJ4PSIyMiIgZmlsbD0iIzBmMTcyYSIvPjxwYXRoIGQ9Ik01MCAxOEM1NCAzOCA2MiA0NiA4MiA1MEM2MiA1NCA1NCA2MiA1MCA4MkM0NiA2MiAzOCA1NCAxOCA1MEMzOCA0NiA0NiAzOCA1MCAxOFoiIGZpbGw9InVybCgjZykiLz48Y2lyY2xlIGN4PSI1MCIgY3k9IjUwIiByPSI3IiBmaWxsPSIjZmZmZmZmIi8+PC9zdmc+"

export const TERMINAL_PHASES = new Set([
  "COMPLETED",
  "FAILED",
  "STOPPED",
  "HANDED_OFF",
  "REQUIRES_CLIENT_ACTION",
])

export const FEATURE_MODE_MAP = {
  remy: "FEATURE_MODE_REMY",
  janus: "FEATURE_MODE_JANUS_REMY",
  vesper: "FEATURE_MODE_VESPER",
  chat: "",
}

export const MODE_CATEGORY_SPECS = {
  auto: ["MODE_CATEGORY_AUTO", 4],
  fast: ["MODE_CATEGORY_FAST", 1],
  "fast-dynamic": ["MODE_CATEGORY_FAST_DYNAMIC_THINKING", 5],
  thinking: ["MODE_CATEGORY_THINKING", 2],
  pro: ["MODE_CATEGORY_PRO", 3],
  "flash-lite": ["MODE_CATEGORY_FLASH_LITE", 6],
  "flash-plus": ["MODE_CATEGORY_FLASH_PLUS", 7],
  ultra: ["MODE_CATEGORY_ULTRA", 8],
}

export const MODE_CATEGORY_ENUM_TO_INT = {
  MODE_CATEGORY_UNSPECIFIED: 0,
  ...Object.fromEntries(Object.values(MODE_CATEGORY_SPECS)),
}

export const MODE_CATEGORY_INT_TO_ENUM = Object.fromEntries(
  Object.entries(MODE_CATEGORY_ENUM_TO_INT).map(([k, v]) => [v, k]),
)

export const EFFORT_SPECS = {
  auto: ["THINKING_LEVEL_UNSPECIFIED", 0],
  unspecified: ["THINKING_LEVEL_UNSPECIFIED", 0],
  none: ["THINKING_LEVEL_STANDARD", 1],
  minimal: ["THINKING_LEVEL_STANDARD", 1],
  low: ["THINKING_LEVEL_STANDARD", 1],
  standard: ["THINKING_LEVEL_STANDARD", 1],
  medium: ["THINKING_LEVEL_MEDIUM", 4],
  high: ["THINKING_LEVEL_EXTENDED", 2],
  extended: ["THINKING_LEVEL_EXTENDED", 2],
  max: ["THINKING_LEVEL_DEEP_THINK", 3],
  xhigh: ["THINKING_LEVEL_DEEP_THINK", 3],
  deep: ["THINKING_LEVEL_DEEP_THINK", 3],
  "deep-think": ["THINKING_LEVEL_DEEP_THINK", 3],
}

export const EFFORT_SUFFIXES = [
  ["-deep-think", "max"],
  ["-xhigh", "max"],
  ["-max", "max"],
  ["-extended", "high"],
  ["-high", "high"],
  ["-medium", "medium"],
  ["-minimal", "low"],
  ["-standard", "low"],
  ["-low", "low"],
]

export const AUTH_EXPIRED_CODES = new Set([
  "1061",
  "7",
  "16",
  "401",
  "403",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
])

export const RATE_LIMIT_CODES = new Set([
  "429",
  "8",
  "1030",
  "1037",
  "1087",
  "RESOURCE_EXHAUSTED",
])

/**
 * Fallback model list used before live account discovery (`otAQ7b`) runs.
 */
export const DEFAULT_MODELS = [
  {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon (Web)",
    category: "MODE_CATEGORY_ULTRA",
    modeId: "",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    context: DEFAULT_CONTEXT_WINDOW,
    output: DEFAULT_MAX_OUTPUT_TOKENS,
  },
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon (Web)",
    category: "MODE_CATEGORY_PRO",
    modeId: "",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    context: DEFAULT_CONTEXT_WINDOW,
    output: DEFAULT_MAX_OUTPUT_TOKENS,
  },
  {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen (Web)",
    category: "MODE_CATEGORY_FAST",
    modeId: "",
    efforts: ["low", "medium", "high"],
    context: DEFAULT_CONTEXT_WINDOW,
    output: DEFAULT_MAX_OUTPUT_TOKENS,
  },
  {
    id: "gemini-auto",
    name: "Gemini Auto (Web)",
    category: "MODE_CATEGORY_AUTO",
    modeId: "",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    context: DEFAULT_CONTEXT_WINDOW,
    output: DEFAULT_MAX_OUTPUT_TOKENS,
  },
]

export const MODEL_CATEGORY_RANK = {
  MODE_CATEGORY_ULTRA: 0,
  MODE_CATEGORY_PRO: 1,
  MODE_CATEGORY_THINKING: 2,
  MODE_CATEGORY_FAST_DYNAMIC_THINKING: 3,
  MODE_CATEGORY_FAST: 4,
  MODE_CATEGORY_FLASH_PLUS: 5,
  MODE_CATEGORY_AUTO: 6,
  MODE_CATEGORY_FLASH_LITE: 7,
}

export function modelDisplayNameFromRecord(rec) {
  const title = String(rec?.title || "").trim()
  const desc = String(rec?.description || "").trim()
  if (desc && desc.length <= 24 && !desc.includes(".") && title && desc.toLowerCase().includes(title.toLowerCase())) {
    return desc
  }
  return title || desc
}

export function slugifyDisplayName(title, fallbackCategory = "") {
  const cleaned = String(title || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  if (cleaned) {
    return cleaned.startsWith("gemini-") ? cleaned : `gemini-${cleaned}`
  }
  const catSlug = String(fallbackCategory || "")
    .replace(/^MODE_CATEGORY_/i, "")
    .toLowerCase()
    .replace(/_/g, "-")
  return catSlug ? `gemini-${catSlug}` : "gemini-auto"
}

export function buildModelsFromAccountState(state, { exposeEffortAliases = false } = {}) {
  const avail = Array.isArray(state?.available_models) ? state.available_models : []
  if (!avail.length) return DEFAULT_MODELS

  const sorted = [...avail].sort((a, b) => {
    const ra = MODEL_CATEGORY_RANK[String(a?.mode_category || "")] ?? 99
    const rb = MODEL_CATEGORY_RANK[String(b?.mode_category || "")] ?? 99
    return ra - rb
  })

  const out = []
  const seen = new Set()

  for (const rec of sorted) {
    if (!rec || typeof rec !== "object") continue
    const modeId = String(rec.id || "").trim()
    const displayName = modelDisplayNameFromRecord(rec)
    const category = String(rec.mode_category || "").trim()
    if (!modeId && !displayName && !category) continue

    const baseId = slugifyDisplayName(displayName, category)
    if (seen.has(baseId)) continue
    seen.add(baseId)

    const isHighTier =
      category === "MODE_CATEGORY_ULTRA" ||
      category === "MODE_CATEGORY_PRO" ||
      category === "MODE_CATEGORY_THINKING" ||
      category === "MODE_CATEGORY_FAST_DYNAMIC_THINKING" ||
      category === "MODE_CATEGORY_AUTO"

    const efforts = isHighTier
      ? ["low", "medium", "high", "xhigh", "max"]
      : ["low", "medium", "high"]

    const label = displayName
      ? displayName.toLowerCase().startsWith("gemini")
        ? `${displayName} (Web)`
        : `Gemini ${displayName} (Web)`
      : `${baseId} (Web)`
    out.push({
      id: baseId,
      name: label,
      description: String(rec.description || "").trim(),
      category: category || "MODE_CATEGORY_AUTO",
      modeId,
      efforts,
      context: DEFAULT_CONTEXT_WINDOW,
      output: DEFAULT_MAX_OUTPUT_TOKENS,
    })

    if (exposeEffortAliases) {
      if (category === "MODE_CATEGORY_ULTRA" && !seen.has(`${baseId}-max`)) {
        seen.add(`${baseId}-max`)
        out.push({
          id: `${baseId}-max`,
          name: `${label.replace(/ \(Web\)$/, "")} Max (Web)`,
          description: String(rec.description || "").trim(),
          category,
          modeId,
          defaultEffort: "max",
          efforts: ["max"],
          context: DEFAULT_CONTEXT_WINDOW,
          output: DEFAULT_MAX_OUTPUT_TOKENS,
        })
      } else if (
        (category === "MODE_CATEGORY_PRO" || category === "MODE_CATEGORY_THINKING") &&
        !seen.has(`${baseId}-xhigh`)
      ) {
        seen.add(`${baseId}-xhigh`)
        out.push({
          id: `${baseId}-xhigh`,
          name: `${label.replace(/ \(Web\)$/, "")} XHigh (Web)`,
          description: String(rec.description || "").trim(),
          category,
          modeId,
          defaultEffort: "max",
          efforts: ["high", "xhigh", "max"],
          context: DEFAULT_CONTEXT_WINDOW,
          output: DEFAULT_MAX_OUTPUT_TOKENS,
        })
      }
    }
  }

  return out.length ? out : DEFAULT_MODELS
}

export function inferPlanFromModels(state) {
  const avail = Array.isArray(state?.available_models) ? state.available_models : []
  const cats = new Set(avail.map((m) => String(m?.mode_category || "")))
  if (cats.has("MODE_CATEGORY_ULTRA")) return "Ultra Web"
  if (cats.has("MODE_CATEGORY_PRO") || cats.has("MODE_CATEGORY_THINKING")) return "Pro Web"
  if (avail.length > 0) return "Gemini Web"
  return state?.agent_supported ? "Agent Web" : "Gemini Web"
}
