import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  defaultAgxCookiePath,
  readPersistedCookie,
  resolveAgxCookiePath,
  writeAgxCookieFile,
} from "../lib/agx-cookie-bridge.mjs"
import { parseBridgeArgs, runBridge } from "../scripts/bridge-cookies.mjs"

// Fake values only; these must never be real cookies.
const FAKE_COOKIE =
  "__Secure-1PSID=zzTEST_PSIDzz; __Secure-1PSIDTS=FAKE_TS_VALUE_456; SAPISID=FAKE_SAPISID_789; other=x"
const SECRET = "zzTEST_PSIDzz"

const TMP_DIRS = []

function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agx-bridge-test-"))
  TMP_DIRS.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of TMP_DIRS.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("agx-cookie-bridge > resolveAgxCookiePath", () => {
  function withEnv(env, fn) {
    const saved = {}
    for (const k of Object.keys(env)) {
      saved[k] = process.env[k]
      if (env[k] === undefined) delete process.env[k]
      else process.env[k] = env[k]
    }
    try {
      return fn()
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  }

  test("undefined resolves to agx's own default data dir (~/.config/agx, XDG and AGX_HOME honoured)", () => {
    const home = path.join(os.homedir(), ".config")
    expect(withEnv({ AGX_HOME: undefined, XDG_CONFIG_HOME: undefined }, () => resolveAgxCookiePath(undefined, tmpDir()))).toBe(
      path.join(home, "agx", "cookie.txt"),
    )
    expect(withEnv({ AGX_HOME: undefined, XDG_CONFIG_HOME: "/xdg" }, () => defaultAgxCookiePath())).toBe("/xdg/agx/cookie.txt")
    expect(withEnv({ AGX_HOME: "/tmp/agx-home" }, () => defaultAgxCookiePath())).toBe("/tmp/agx-home/cookie.txt")
  })

  test("empty string disables the bridge", () => {
    expect(resolveAgxCookiePath("", tmpDir())).toBe("")
    expect(resolveAgxCookiePath("   ", tmpDir())).toBe("")
  })

  test("explicit paths are resolved, ~ is expanded against the home dir", () => {
    const dir = tmpDir()
    expect(resolveAgxCookiePath("out/cookie.txt", dir)).toBe(path.resolve(dir, "out/cookie.txt"))
    expect(resolveAgxCookiePath("~/agx-cookie.txt", dir)).toBe(path.join(os.homedir(), "agx-cookie.txt"))
  })
})

describe("agx-cookie-bridge > writeAgxCookieFile", () => {
  test("writes a normalised `name=value; …` line with mode 0600 and no temp file left behind", () => {
    const dir = tmpDir()
    const target = path.join(dir, "agx-main", "cookie.txt")
    const result = writeAgxCookieFile(`Cookie: ${FAKE_COOKIE}\n`, target)
    expect(result.status).toBe("written")
    expect(result.path).toBe(target)

    const content = fs.readFileSync(target, "utf8")
    expect(content).toBe(`${FAKE_COOKIE}\n`)
    expect(fs.statSync(target).mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(path.dirname(target))).toEqual(["cookie.txt"])

    // The caller never receives the secret itself, only status + path.
    expect(JSON.stringify(result)).not.toContain(SECRET)
  })

  test("second write with identical content reports unchanged and keeps the same file", () => {
    const dir = tmpDir()
    const target = path.join(dir, "cookie.txt")
    expect(writeAgxCookieFile(FAKE_COOKIE, target).status).toBe("written")
    const before = fs.statSync(target)
    const second = writeAgxCookieFile(FAKE_COOKIE, target)
    expect(second.status).toBe("unchanged")
    expect(fs.statSync(target).ino).toBe(before.ino)
  })

  test("changed cookie overwrites atomically", () => {
    const dir = tmpDir()
    const target = path.join(dir, "cookie.txt")
    writeAgxCookieFile(FAKE_COOKIE, target)
    const rotated = FAKE_COOKIE.replace("FAKE_TS_VALUE_456", "FAKE_TS_VALUE_999")
    expect(writeAgxCookieFile(rotated, target).status).toBe("written")
    expect(fs.readFileSync(target, "utf8")).toBe(`${rotated}\n`)
  })

  test("skips when disabled or when core Google cookies are missing", () => {
    expect(writeAgxCookieFile(FAKE_COOKIE, "").status).toBe("skipped")
    expect(writeAgxCookieFile(FAKE_COOKIE, "").reason).toBe("disabled")
    const dir = tmpDir()
    const result = writeAgxCookieFile("foo=bar; baz=qux", path.join(dir, "cookie.txt"))
    expect(result.status).toBe("skipped")
    expect(result.reason).toBe("no_core_cookies")
    expect(fs.existsSync(path.join(dir, "cookie.txt"))).toBe(false)
  })
})

describe("agx-cookie-bridge > readPersistedCookie", () => {
  test("reads oauth `access` and api `key` entries for the agx provider and ignores others", () => {
    const dir = tmpDir()
    const authFile = path.join(dir, "plugin-auth.json")
    fs.writeFileSync(
      authFile,
      JSON.stringify({
        kiro: { type: "oauth", access: "KIRO_SHOULD_NOT_LEAK" },
        agx: { type: "oauth", access: FAKE_COOKIE, metadata: { authuser: "8" } },
      }),
    )
    expect(readPersistedCookie(authFile, "agx")).toBe(FAKE_COOKIE)

    fs.writeFileSync(authFile, JSON.stringify({ agx: { type: "api", key: FAKE_COOKIE } }))
    expect(readPersistedCookie(authFile, "agx")).toBe(FAKE_COOKIE)

    expect(readPersistedCookie(path.join(dir, "missing.json"), "agx")).toBe("")
    expect(readPersistedCookie(authFile, "nope")).toBe("")
  })
})

describe("agx-cookie-bridge > one-shot CLI", () => {
  test("parseBridgeArgs accepts --target / --auth-file / a bare path", () => {
    expect(parseBridgeArgs(["--target", "/t/cookie.txt"])).toEqual({
      target: "/t/cookie.txt",
      authFile: path.join(os.homedir(), ".config", "magpie", "plugin-auth.json"),
    })
    expect(parseBridgeArgs(["--auth-file", "/a.json", "/t/cookie.txt"])).toEqual({
      target: "/t/cookie.txt",
      authFile: "/a.json",
    })
  })

  test("runBridge bridges the persisted session to the requested target without leaking it", () => {
    const dir = tmpDir()
    const authFile = path.join(dir, "plugin-auth.json")
    const target = path.join(dir, "agx-main", "cookie.txt")
    fs.writeFileSync(authFile, JSON.stringify({ agx: { type: "oauth", access: FAKE_COOKIE } }))

    const result = runBridge({ target, authFile })
    expect(result.status).toBe("written")
    expect(fs.readFileSync(target, "utf8")).toBe(`${FAKE_COOKIE}\n`)
    expect(JSON.stringify(result)).not.toContain(SECRET)

    const missing = runBridge({ target, authFile: path.join(dir, "nope.json") })
    expect(missing).toEqual({ status: "skipped", reason: "auth_file_missing", path: path.join(dir, "nope.json") })
  })
})
