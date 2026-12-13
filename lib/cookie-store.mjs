/**
 * Local Chromium/Dia `.google.com` cookie extraction + manual Cookie/cURL parser + Set-Cookie merger.
 *
 * Privacy & security boundaries:
 * - SQL queries strictly filter to `.google.com` / `gemini.google.com` and the Google session whitelist.
 * - Copies Cookies (+ -wal/-shm) into a 0700 temp directory, reads read-only, deletes in finally.
 * - Decrypts AES-128-CBC strictly in-memory via node:crypto (never passes keys on CLI argv).
 * - Never prints raw cookie values in errors.
 */

import crypto from "node:crypto"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const GOOGLE_COOKIE_WHITELIST = [
  "__Secure-1PSID",
  "__Secure-3PSID",
  "__Secure-1PSIDTS",
  "__Secure-3PSIDTS",
  "__Secure-1PSIDRTS",
  "__Secure-3PSIDRTS",
  "__Secure-1PSIDCC",
  "__Secure-3PSIDCC",
  "__Secure-1PAPISID",
  "__Secure-3PAPISID",
  "SAPISID",
  "APISID",
  "SSID",
  "HSID",
  "SID",
  "SIDCC",
  "OSID",
  "__Secure-OSID",
  "NID",
  "AEC",
  "SEARCH_SAMESITE",
]

export const GOOGLE_COOKIE_WHITELIST_SET = new Set(GOOGLE_COOKIE_WHITELIST)

export const ALLOWED_GOOGLE_HOSTS = [
  ".google.com",
  "google.com",
  "gemini.google.com",
  ".gemini.google.com",
]

export const CORE_REQUIRED_KEYS = ["__Secure-1PSID", "SAPISID"]

export const MACOS_BROWSERS = {
  dia: {
    dir: "~/Library/Application Support/Dia/User Data",
    service: "Dia Safe Storage",
    account: "Dia",
    label: "Dia",
  },
  chrome: {
    dir: "~/Library/Application Support/Google/Chrome",
    service: "Chrome Safe Storage",
    account: "Chrome",
    label: "Chrome",
  },
  canary: {
    dir: "~/Library/Application Support/Google/Chrome Canary",
    service: "Chrome Safe Storage",
    account: "Chrome",
    label: "Chrome Canary",
  },
  chromium: {
    dir: "~/Library/Application Support/Chromium",
    service: "Chromium Safe Storage",
    account: "Chromium",
    label: "Chromium",
  },
  brave: {
    dir: "~/Library/Application Support/BraveSoftware/Brave-Browser",
    service: "Brave Safe Storage",
    account: "Brave",
    label: "Brave",
  },
  edge: {
    dir: "~/Library/Application Support/Microsoft Edge",
    service: "Microsoft Edge Safe Storage",
    account: "Microsoft Edge",
    label: "Edge",
  },
  arc: {
    dir: "~/Library/Application Support/Arc/User Data",
    service: "Arc Safe Storage",
    account: "Arc",
    label: "Arc",
  },
}

const CHROME_EPOCH_OFFSET_US = 11644473600n * 1_000_000n

function expandHome(rawPath) {
  if (!rawPath.startsWith("~/")) return rawPath
  return path.join(os.homedir(), rawPath.slice(2))
}

async function openSqliteReadOnly(dbPath) {
  // Prefer Bun's built-in sqlite when running under magpie-bun; fallback to node:sqlite for Node 22.5+.
  if (typeof Bun !== "undefined") {
    const { Database } = await import("bun:sqlite")
    const db = new Database(dbPath, { readonly: true })
    return {
      all: (sql, params = []) => db.query(sql).all(...params),
      get: (sql, params = []) => db.query(sql).get(...params),
      close: () => db.close(),
    }
  }
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(dbPath, { readOnly: true })
  return {
    all: (sql, params = []) => db.prepare(sql).all(...params),
    get: (sql, params = []) => db.prepare(sql).get(...params),
    close: () => db.close(),
  }
}

export function deriveMacosBrowserKey(secret) {
  return crypto.pbkdf2Sync(Buffer.from(secret, "utf8"), Buffer.from("saltysalt", "utf8"), 1003, 16, "sha1")
}

export function decryptChromiumCookieValue(encryptedValue, keyBytes, hostKey, metaVersion = 24) {
  if (!encryptedValue || encryptedValue.length <= 3) return ""
  const buf = Buffer.isBuffer(encryptedValue) ? encryptedValue : Buffer.from(encryptedValue)
  const prefix = buf.subarray(0, 3).toString("ascii")
  if (prefix !== "v10" && prefix !== "v11") return ""
  const ciphertext = buf.subarray(3)
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) return ""

  try {
    const iv = Buffer.alloc(16, 0x20) // 16 ASCII spaces
    const decipher = crypto.createDecipheriv("aes-128-cbc", keyBytes, iv)
    const pt = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    return stripChromiumDomainPrefix(pt, hostKey, metaVersion)
  } catch {
    return ""
  }
}

export function stripChromiumDomainPrefix(plaintext, hostKey, metaVersion = 24) {
  let buf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext)
  const expectedHash = crypto.createHash("sha256").update(String(hostKey || ""), "utf8").digest()
  if (buf.length >= 32 && buf.subarray(0, 32).equals(expectedHash)) {
    buf = buf.subarray(32)
  } else if (metaVersion >= 24 && buf.length > 32) {
    const head = buf.subarray(0, 32)
    const tail = buf.subarray(32)
    let headHasNonPrint = false
    for (const b of head) {
      if (b < 0x20 || b > 0x7e) {
        headHasNonPrint = true
        break
      }
    }
    let tailAllPrint = true
    for (const b of tail) {
      if (b < 0x20 || b > 0x7e) {
        tailAllPrint = false
        break
      }
    }
    if (headHasNonPrint && tailAllPrint) {
      buf = tail
    }
  }
  return buf.toString("utf8").trim()
}

function getMacosKeychainSecret(service, account) {
  const attempts = [
    ["find-generic-password", "-w", "-s", service, "-a", account],
    ["find-generic-password", "-w", "-s", service],
  ]
  let lastErr = ""
  for (let i = 0; i < attempts.length; i++) {
    try {
      const out = execFileSync("security", attempts[i], {
        encoding: "utf8",
        timeout: 45_000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim()
      if (out) return out
    } catch (err) {
      const stderr = String(err?.stderr || err?.message || "").trim()
      lastErr = stderr
      const lower = stderr.toLowerCase()
      if (i === 0 && (err?.status === 128 || lower.includes("user canceled") || lower.includes("interaction is not allowed"))) {
        break
      }
    }
  }
  throw new Error(
    `無法從 macOS 鑰匙串讀取 "${service}"（${lastErr || "已取消授權或未安裝該瀏覽器"}）。請在系統彈窗中點「允許」，或改用貼上 Cookie / cURL 登入。`,
  )
}

export function discoverBrowserProfiles(browser = "dia") {
  const spec = MACOS_BROWSERS[String(browser || "dia").toLowerCase()]
  if (!spec) return []
  const root = expandHome(spec.dir)
  if (!fs.existsSync(root)) return []

  let infoCache = {}
  const localStatePath = path.join(root, "Local State")
  if (fs.existsSync(localStatePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(localStatePath, "utf8"))
      infoCache = parsed?.profile?.info_cache || {}
    } catch {
      infoCache = {}
    }
  }

  let entries = []
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }

  const dirs = entries
    .filter((d) => d.isDirectory() && (d.name === "Default" || d.name.startsWith("Profile ")))
    .map((d) => d.name)

  const profiles = []
  for (const name of dirs) {
    const profDir = path.join(root, name)
    let dbPath = path.join(profDir, "Network", "Cookies")
    if (!fs.existsSync(dbPath)) {
      dbPath = path.join(profDir, "Cookies")
    }
    if (!fs.existsSync(dbPath)) continue
    const meta = infoCache && typeof infoCache[name] === "object" ? infoCache[name] : {}
    const walPath = `${dbPath}-wal`
    let mtime = 0
    try {
      mtime = fs.statSync(dbPath).mtimeMs
      if (fs.existsSync(walPath)) {
        mtime = Math.max(mtime, fs.statSync(walPath).mtimeMs)
      }
    } catch {}
    profiles.push({
      browser: browser.toLowerCase(),
      profileId: name,
      displayName: String(meta?.name || name),
      userName: String(meta?.user_name || ""),
      dbPath,
      mtime,
    })
  }

  profiles.sort((a, b) => b.mtime - a.mtime)
  return profiles
}

export async function extractGoogleCookiesFromDb(dbPath, keyBytes) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie_agx_cdb_"))
  try {
    fs.chmodSync(tmpDir, 0o700)
    const dstDb = path.join(tmpDir, "Cookies")
    fs.copyFileSync(dbPath, dstDb)
    for (const suffix of ["-wal", "-shm"]) {
      const side = `${dbPath}${suffix}`
      if (fs.existsSync(side)) {
        try {
          fs.copyFileSync(side, `${dstDb}${suffix}`)
        } catch {}
      }
    }

    const db = await openSqliteReadOnly(dstDb)
    try {
      let metaVer = 24
      try {
        const metaRow = db.get("SELECT value FROM meta WHERE key = 'version'")
        if (metaRow && /^\d+$/.test(String(metaRow.value))) {
          metaVer = Number(metaRow.value)
        }
      } catch {}

      const hostPh = ALLOWED_GOOGLE_HOSTS.map(() => "?").join(",")
      const namePh = GOOGLE_COOKIE_WHITELIST.map(() => "?").join(",")
      const sql = `
        SELECT host_key, name, value, encrypted_value,
               CAST(expires_utc AS TEXT) AS expires_text,
               CAST(last_access_utc AS TEXT) AS last_access_text
        FROM cookies
        WHERE host_key IN (${hostPh}) AND name IN (${namePh})
        ORDER BY last_access_utc ASC
      `
      const rows = db.all(sql, [...ALLOWED_GOOGLE_HOSTS, ...GOOGLE_COOKIE_WHITELIST])
      const nowChromeUs = BigInt(Math.floor(Date.now() / 1000)) * 1_000_000n + CHROME_EPOCH_OFFSET_US

      const jar = {}
      let latestAccess = 0n
      for (const row of rows) {
        const expText = String(row.expires_text || "0")
        let expUs = 0n
        try {
          expUs = BigInt(expText)
        } catch {}
        if (expUs > 0n && expUs < nowChromeUs) continue

        let val = String(row.value || "").trim()
        if (!val && row.encrypted_value) {
          val = decryptChromiumCookieValue(row.encrypted_value, keyBytes, String(row.host_key || ""), metaVer)
        }
        if (val && !/[;\r\n\0]/.test(val)) {
          jar[String(row.name)] = val
          try {
            const acc = BigInt(String(row.last_access_text || "0"))
            if (acc > latestAccess) latestAccess = acc
          } catch {}
        }
      }

      return { jar, latestAccess: latestAccess.toString(), metaVersion: metaVer }
    } finally {
      db.close()
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

export async function extractBrowserGoogleSession({ browser = "dia", profile = "Default" } = {}) {
  if (process.platform !== "darwin") {
    throw new Error("自動讀取 Dia/Chrome 瀏覽器 Cookie 僅支援 macOS；其他系統請貼上 Copy as cURL。")
  }
  const bKey = String(browser || "dia").toLowerCase().trim()
  const spec = MACOS_BROWSERS[bKey]
  if (!spec) {
    throw new Error(`不支援的瀏覽器: ${browser}`)
  }
  const profiles = discoverBrowserProfiles(bKey)
  if (!profiles.length) {
    throw new Error(`本機找不到 ${spec.label} 的 Cookies 資料庫。`)
  }
  const want = String(profile || "").trim().toLowerCase()
  const matched = want
    ? profiles.filter(
        (p) =>
          p.profileId.toLowerCase() === want ||
          p.displayName.toLowerCase() === want ||
          (p.userName && p.userName.toLowerCase().includes(want)),
      )
    : profiles

  if (!matched.length) {
    throw new Error(`在 ${spec.label} 找不到設定檔 "${profile}"（現有：${profiles.map((p) => `${p.profileId}/${p.displayName}`).join(", ")}）`)
  }

  const secret = getMacosKeychainSecret(spec.service, spec.account)
  const keyBytes = deriveMacosBrowserKey(secret)

  for (const prof of matched) {
    const { jar } = await extractGoogleCookiesFromDb(prof.dbPath, keyBytes)
    if (CORE_REQUIRED_KEYS.every((k) => Boolean(jar[k]))) {
      return {
        browser: bKey,
        profileId: prof.profileId,
        displayName: prof.displayName,
        cookies: jar,
        cookieStr: serializeCookieJar(jar),
        keyCount: Object.keys(jar).length,
      }
    }
  }

  throw new Error(
    `${spec.label} (${matched.map((p) => p.displayName).join(", ")}) 未偵測到有效的 Google 登入 Cookie（缺少 __Secure-1PSID 或 SAPISID）。請確認已在該分頁登入 https://gemini.google.com。`,
  )
}

export function serializeCookieJar(jar) {
  return Object.entries(jar)
    .filter(([k, v]) => k && v && !/[;\r\n\0]/.test(String(v)))
    .map(([k, v]) => `${k}=${v}`)
    .join("; ")
}

export function cookieStringToDict(cookieStr) {
  const out = {}
  for (const part of String(cookieStr || "").split(";")) {
    const idx = part.indexOf("=")
    if (idx <= 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (/^[A-Za-z0-9_.-]+$/.test(k) && v && !/[\r\n\0]/.test(v)) {
      out[k] = v
    }
  }
  return out
}

export function extractAuthuserFromRaw(raw) {
  const s = String(raw || "")
  const m1 = s.match(/gemini\.google\.com\/u\/(\d+)\b/i)
  if (m1) return m1[1]
  const m2 = s.match(/[?&]authuser=(\d+)\b/i)
  if (m2) return m2[1]
  return ""
}

export function parseCookieInput(raw) {
  const text = String(raw || "").trim()
  if (!text) return ""

  // 1. Copy as cURL: look for -H 'cookie: ...' or -b '...'
  if (/^\s*curl\b/i.test(text) || /-H\s+['"]cookie\s*:/i.test(text) || /\s(?:-b|--cookie)\s+['"]/i.test(text)) {
    const cleaned = text.replace(/\\\r?\n/g, " ")
    const patterns = [
      /-H\s+\$?'cookie\s*:\s*([^']+)'/i,
      /-H\s+"cookie\s*:\s*([^"]+)"/i,
      /(?:-b|--cookie)\s+\$?'([^']+)'/i,
      /(?:-b|--cookie)\s+"([^"]+)"/i,
    ]
    for (const re of patterns) {
      const m = cleaned.match(re)
      if (m && m[1]) {
        const dict = cookieStringToDict(m[1])
        if (Object.keys(dict).length) return serializeCookieJar(dict)
      }
    }
  }

  // 2. Netscape cookies.txt (7 tab-separated columns)
  const lines = text.split(/\r?\n/)
  const netscapeJar = {}
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (trimmed.startsWith("#") && !trimmed.startsWith("#HttpOnly_")) continue
    const cols = trimmed.replace(/^#HttpOnly_/, "").split("\t")
    if (cols.length >= 7) {
      const domain = cols[0].toLowerCase()
      if (domain.endsWith("google.com")) {
        const name = cols[5].trim()
        const val = cols[6].trim()
        if (name && val) netscapeJar[name] = val
      }
    }
  }
  if (Object.keys(netscapeJar).length) {
    return serializeCookieJar(netscapeJar)
  }

  // 3. Raw "Cookie: a=1; b=2" or "a=1; b=2"
  const stripped = text.replace(/^cookie\s*:\s*/i, "").replace(/\r?\n/g, "; ")
  const dict = cookieStringToDict(stripped)
  return serializeCookieJar(dict)
}

export function hasCoreGoogleCookies(cookieStr) {
  const dict = cookieStringToDict(cookieStr)
  return Boolean(dict["__Secure-1PSID"] && (dict["SAPISID"] || dict["__Secure-3PAPISID"] || dict["__Secure-1PAPISID"]))
}

/**
 * Merges `Set-Cookie` headers returned by Google into an existing cookie string,
 * preserving only whitelisted Google session keys so rotated tokens stay fresh automatically.
 */
export function mergeSetCookieHeaders(existingCookieStr, setCookieHeaders) {
  if (!Array.isArray(setCookieHeaders) || !setCookieHeaders.length) {
    return { cookieStr: existingCookieStr, changed: false }
  }
  const jar = cookieStringToDict(existingCookieStr)
  let changed = false
  for (const raw of setCookieHeaders) {
    const firstPart = String(raw || "").split(";", 1)[0]
    const eq = firstPart.indexOf("=")
    if (eq <= 0) continue
    const name = firstPart.slice(0, eq).trim()
    const value = firstPart.slice(eq + 1).trim()
    if (!GOOGLE_COOKIE_WHITELIST_SET.has(name)) continue
    if (!value || value.toLowerCase() === "deleted") continue
    if (jar[name] !== value) {
      jar[name] = value
      changed = true
    }
  }
  return {
    cookieStr: changed ? serializeCookieJar(jar) : existingCookieStr,
    changed,
  }
}

export function maskEmail(email) {
  const s = String(email || "").trim()
  const at = s.indexOf("@")
  if (at <= 2) return s ? "***" : ""
  return `${s.slice(0, 2)}***${s.slice(at)}`
}
