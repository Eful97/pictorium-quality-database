// SPDX-License-Identifier: MIT
// Evidence model: how many distinct releases (and which independent source) back each
// quality/format claim. Pure, no I/O.
//
// Shadow mode (default): evidence and status are only recorded in provenance.json.
// Enforce mode (ENFORCE_EVIDENCE=1): NEW 4K upgrades and NEW formats need confirmation,
// and quality is lowered only after QUALITY_MISS_LIMIT consecutive lower observations.
// Stored badges are never removed by the confirmation rule itself (no retroactive cleanup).
import { QUALITY_ORDER, parseTorrentioRecord } from "./lib.mjs"

export const MIN_RELEASES_4K = 2
export const MIN_RELEASES_FORMAT = 2
export const QUALITY_MISS_LIMIT = 3
export const JW_TTL_DAYS = 90

const releaseKey = (s) => {
  const h = s?.behaviorHints
  const name = (typeof h?.filename === "string" && h.filename) || String(s?.title ?? "").split("\n")[0]
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 80)
}

/** Distinct (by normalized name) real releases per quality, and >=1080p releases per format. */
export function collectEvidence(streams) {
  const seen = new Set()
  const q = {}
  const f = {}
  for (const s of Array.isArray(streams) ? streams : []) {
    const p = parseTorrentioRecord(s)
    if (!p.quality) continue
    const key = releaseKey(s)
    if (key && seen.has(key)) continue
    seen.add(key)
    q[p.quality] = (q[p.quality] ?? 0) + 1
    if (QUALITY_ORDER[p.quality] >= QUALITY_ORDER.FHD) for (const fmt of new Set(p.formats)) f[fmt] = (f[fmt] ?? 0) + 1
  }
  return { q, f }
}

/** JustWatch evidence still valid at `now`? (offers expire: no indefinite confirmation) */
export const jwFresh = (jw, now) => !!jw && Date.parse(jw.at) > now - JW_TTL_DAYS * 86400000

/** "confirmed" | "provisional" per claim. */
export function claimStatus(ev, jw, now) {
  const live = jwFresh(jw, now) ? jw : null
  // Only a 4K claim is gated: below 4K the quality is not "provisional" in this sense.
  const quality = !ev.q["4K"] || (ev.q["4K"] ?? 0) >= MIN_RELEASES_4K || live?.q4k ? "confirmed" : "provisional"
  const formats = {}
  for (const f of Object.keys(ev.f)) formats[f] = ev.f[f] >= MIN_RELEASES_FORMAT || live?.f?.includes(f) ? "confirmed" : "provisional"
  return { quality, formats }
}

/**
 * Enforce: trim an observation so unconfirmed NEW claims are not published.
 * 4K without confirmation falls back to the best lower quality seen; formats
 * already stored stay (no retroactive removal).
 */
export function gateObservation(obs, ev, jw, existing, now) {
  if (!obs) return obs
  const st = claimStatus(ev, jw, now)
  const stored = new Set(existing?.formats ?? [])
  let quality = obs.quality
  if (quality === "4K" && st.quality !== "confirmed" && existing?.quality !== "4K") {
    quality = ["FHD", "HD", "SD"].find((x) => (ev.q[x] ?? 0) > 0) ?? null
    if (!quality) return null
  }
  const formats = obs.formats.filter((f) => stored.has(f) || st.formats[f] === "confirmed")
  return { quality, formats: quality === "HD" || quality === "SD" ? [] : formats }
}

/**
 * Enforce: lower stored quality only after QUALITY_MISS_LIMIT consecutive lower observations.
 * Returns { quality, qmiss }: qmiss is {to, n} while counting, undefined otherwise.
 */
export function nextQuality(stored, observed, qmiss) {
  if (!observed || !stored || QUALITY_ORDER[observed] >= QUALITY_ORDER[stored]) return { quality: stored, qmiss: undefined }
  const n = qmiss && qmiss.to === observed ? qmiss.n + 1 : 1
  return n >= QUALITY_MISS_LIMIT ? { quality: observed, qmiss: undefined } : { quality: stored, qmiss: { to: observed, n } }
}

/**
 * Compact record kept in provenance.json (no release names): counts, status and `p`, the provisional claims
 * ("q4k" and/or format ids). status is "confirmed" only when `p` is empty.
 */
export function evidenceRecord(ev, st, at) {
  const p = [...(st.quality === "provisional" ? ["q4k"] : []), ...Object.keys(st.formats).filter((f) => st.formats[f] === "provisional")]
  return { at, q: ev.q, f: ev.f, status: p.length ? "provisional" : "confirmed", p }
}
