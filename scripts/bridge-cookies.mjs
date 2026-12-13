#!/usr/bin/env bun
// One-shot cookie bridge: exports the session persisted in Magpie's plugin-auth.json
// to the agx cookie file, so the Python agx MCP task runtime can reuse it.
//
//   bun run bridge-cookies                 # default target ../agx-main/cookie.txt
//   bun run bridge-cookies -- <path>       # explicit target
//   bun run bridge-cookies -- --auth-file ~/.config/magpie/plugin-auth.json
//
// Prints one JSON line with status/path only; never prints cookie values.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  defaultAgxCookiePath,
  readPersistedCookie,
  writeAgxCookieFile,
} from "../lib/agx-cookie-bridge.mjs"

export const PROVIDER_ID = "agx"

export function parseBridgeArgs(argv) {
  const out = { target: undefined, authFile: path.join(os.homedir(), ".config", "magpie", "plugin-auth.json") }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--auth-file") out.authFile = argv[++i]
    else if (a === "--target") out.target = argv[++i]
    else if (!a.startsWith("--") && out.target === undefined) out.target = a
  }
  return out
}

export function runBridge({ target, authFile }) {
  if (!fs.existsSync(authFile)) {
    return { status: "skipped", reason: "auth_file_missing", path: authFile }
  }
  const cookie = readPersistedCookie(authFile, PROVIDER_ID)
  return writeAgxCookieFile(cookie, target === undefined ? defaultAgxCookiePath() : target)
}

if (import.meta.main) {
  const result = runBridge(parseBridgeArgs(process.argv.slice(2)))
  console.log(JSON.stringify(result))
  process.exit(result.status === "written" || result.status === "unchanged" ? 0 : 1)
}
