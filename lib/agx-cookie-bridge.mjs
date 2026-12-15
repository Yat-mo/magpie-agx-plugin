import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { hasCoreGoogleCookies, parseCookieInput } from "./cookie-store.mjs"

/**
 * Cookie bridge: exports the plugin's Gemini Web session cookie to the file
 * that the Python `agx` CLI reads (load_cookie() → BASE_DIR/cookie.txt →
 * parse_cookie_input()), so the agx MCP task runtime (agx_task_start etc.)
 * can reuse this plugin's Dia session without a second login.
 *
 * agx accepts a raw `name=value; name=value` string, which is exactly what
 * parseCookieInput() normalises to, so no further conversion is needed.
 *
 * Cookie values are never logged or returned; every result carries only a
 * status word and a path.
 */

export const AGX_COOKIE_BRIDGE_ENABLED_KEY = "agx_cookie_bridge"
export const AGX_COOKIE_BRIDGE_PATH_KEY = "agx_cookie_bridge_path"

const PLUGIN_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

/**
 * Default target: where the Python agx CLI looks when run from source without a
 * cookie beside the module — `$AGX_HOME/cookie.txt` if AGX_HOME is set, else
 * `${XDG_CONFIG_HOME:-~/.config}/agx/cookie.txt` (see agx_cli._resolve_base_dir).
 */
export function defaultAgxCookiePath() {
  const agxHome = String(process.env.AGX_HOME || "").trim()
  if (agxHome) return path.resolve(agxHome.startsWith("~") ? os.homedir() + agxHome.slice(1) : agxHome, "cookie.txt")
  const xdg = String(process.env.XDG_CONFIG_HOME || "").trim()
  const cfgRoot = xdg ? (xdg.startsWith("~") ? os.homedir() + xdg.slice(1) : xdg) : path.join(os.homedir(), ".config")
  return path.resolve(cfgRoot, "agx", "cookie.txt")
}

/**
 * Resolve the target path from the plugin option value.
 * `undefined` → default path; empty string → bridge disabled; anything else →
 * that path (relative paths resolve against the plugin directory, not cwd).
 */
export function resolveAgxCookiePath(optionValue, pluginDir = PLUGIN_DIR) {
  if (optionValue === undefined || optionValue === null) return defaultAgxCookiePath()
  const cleaned = String(optionValue).trim()
  if (!cleaned) return ""
  const expanded = cleaned === "~" ? os.homedir() : cleaned.startsWith("~/") ? path.join(os.homedir(), cleaned.slice(2)) : cleaned
  return path.resolve(pluginDir, expanded)
}

/**
 * Write the cookie header to `targetPath` atomically with mode 0o600.
 * Skips when the bridge is disabled, the string lacks core Google cookies,
 * or the file already holds the same content.
 */
export function writeAgxCookieFile(cookieStr, targetPath) {
  if (!targetPath) return { status: "skipped", reason: "disabled", path: "" }
  const cookie = parseCookieInput(String(cookieStr || ""))
  if (!cookie || !hasCoreGoogleCookies(cookie)) {
    return { status: "skipped", reason: "no_core_cookies", path: targetPath }
  }
  const next = cookie + "\n"
  let previous = null
  try {
    previous = fs.readFileSync(targetPath, "utf8")
  } catch {}
  if (previous === next) {
    return { status: "unchanged", path: targetPath }
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 })
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`
  try {
    fs.writeFileSync(tmpPath, next, { encoding: "utf8", mode: 0o600 })
    // writeFileSync's mode only applies when the file is created; enforce it so a
    // reused temp name can never widen the permissions.
    fs.chmodSync(tmpPath, 0o600)
    fs.renameSync(tmpPath, targetPath)
  } catch (err) {
    // A failed rename must not leave the cookie in a `.tmp-*` file on disk.
    try {
      fs.rmSync(tmpPath, { force: true })
    } catch {}
    throw err
  }
  return { status: "written", path: targetPath }
}

/** Read the cookie string the plugin persisted for its provider, without logging it. */
export function readPersistedCookie(authFilePath, providerId) {
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(authFilePath, "utf8"))
  } catch {
    return ""
  }
  const stored = parsed && typeof parsed === "object" ? parsed[providerId] : null
  if (!stored || typeof stored !== "object") return ""
  const raw = stored.type === "oauth" ? String(stored.access || "") : String(stored.key || "")
  return parseCookieInput(raw)
}
