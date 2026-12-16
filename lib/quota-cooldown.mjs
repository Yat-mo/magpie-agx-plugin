// Per-account cooldown after Gemini Web returns code=8 (Resource exhausted).
// One Map<authuser, expiresAtMs>; lookups lazily evict expired entries so the
// set never needs a timer. Pure and clock-injectable so tests don't sleep.

export const DEFAULT_QUOTA_COOLDOWN_MS = 30 * 60 * 1000

export function createQuotaCooldowns({ ttlMs = DEFAULT_QUOTA_COOLDOWN_MS, now = () => Date.now() } = {}) {
  const until = new Map()
  const key = (authuser) => String(authuser ?? "").trim()

  const evict = (at) => {
    for (const [k, t] of until) if (t <= at) until.delete(k)
  }

  return {
    /** Record a quota hit for `authuser`; returns the normalised key ("" if none). */
    mark(authuser, at = now()) {
      const k = key(authuser)
      if (k) until.set(k, at + ttlMs)
      return k
    },
    isCooling(authuser, at = now()) {
      const k = key(authuser)
      const t = until.get(k)
      if (t == null) return false
      if (t <= at) {
        until.delete(k)
        return false
      }
      return true
    },
    /** Snapshot of every slot currently cooling down (expired ones evicted first). */
    activeSet(at = now()) {
      evict(at)
      return new Set(until.keys())
    },
    clear(authuser) {
      const k = key(authuser)
      return k ? until.delete(k) : false
    },
    get ttlMs() {
      return ttlMs
    },
  }
}
