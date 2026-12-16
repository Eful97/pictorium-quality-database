#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Snapshot manifest, contract check and diff report.
//
//   node snapshot-tools.mjs manifest            # write manifest.json for av-specs.json
//   node snapshot-tools.mjs check               # contract + manifest consistency (exit 1 on error)
//   node snapshot-tools.mjs gate                # check + max 2% title drop vs HEAD (run before bot commits)
//   node snapshot-tools.mjs report              # counts, evidence status, queues, curated IMAX gaps
//   node snapshot-tools.mjs diff old.json new.json [--max-drop=5]  # report (exit 1 if titles drop > max %)
import fs from "node:fs"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"
import { IMDB_ID_RE, curatedImaxReport } from "./lib.mjs"
import { execFileSync } from "node:child_process"

export const QUALITIES = ["4K", "FHD", "HD", "SD"]
export const FORMATS = ["dv", "hdr", "hdr10plus", "atmos", "imax"]
const RANK = { SD: 0, HD: 1, FHD: 2, "4K": 3 }
const MAX_BYTES = 2 * 1024 * 1024
const bump = (o, k) => { o[k] = (o[k] ?? 0) + 1 }

export function summarize(specs) {
  const quality = Object.fromEntries(QUALITIES.map((q) => [q, 0]))
  const formats = Object.fromEntries(FORMATS.map((f) => [f, 0]))
  for (const e of Object.values(specs)) {
    if (e.quality in quality) quality[e.quality] += 1
    for (const f of e.formats ?? []) if (f in formats) formats[f] += 1
  }
  return { titles: Object.keys(specs).length, quality, formats }
}

/** Returns a list of contract violations (empty = valid). */
export const MIN_TITLES = 1000 // a published snapshot below this is a broken run, not a real database

export function validateSnapshot(specs, bytes = 0, minTitles = 0) {
  const errors = []
  if (!specs || typeof specs !== "object" || Array.isArray(specs)) return ["snapshot is not an object"]
  for (const [id, e] of Object.entries(specs)) {
    if (!IMDB_ID_RE.test(id)) errors.push(`${id}: invalid IMDb id`)
    if (!e || !QUALITIES.includes(e.quality)) errors.push(`${id}: invalid quality ${e?.quality}`)
    if (!Array.isArray(e?.formats)) errors.push(`${id}: formats not an array`)
    else {
      for (const f of e.formats) if (!FORMATS.includes(f)) errors.push(`${id}: unknown format ${f}`)
      if (new Set(e.formats).size !== e.formats.length) errors.push(`${id}: duplicate format`)
    }
  }
  if (Object.keys(specs).length < minTitles) errors.push(`only ${Object.keys(specs).length} titles (minimum ${minTitles})`)
  if (bytes > MAX_BYTES) errors.push(`snapshot ${bytes} bytes exceeds ${MAX_BYTES}`)
  return errors
}

/** `generatedAt` = when the snapshot content last changed: kept from `previous` while the hash is the same. */
export function buildManifest(raw, snapshot = "av-specs.json", previous, now) {
  const specs = JSON.parse(raw)
  const manifest = {
    schemaVersion: 1,
    snapshot,
    sha256: crypto.createHash("sha256").update(raw).digest("hex"),
    bytes: Buffer.byteLength(raw),
    counts: summarize(specs),
  }
  const generatedAt = previous?.sha256 === manifest.sha256 ? previous.generatedAt ?? now : now
  return generatedAt ? { ...manifest, generatedAt } : manifest
}

export function diffSnapshots(a, b, sample = 5) {
  const r = { added: [], removed: [], upgrades: [], downgrades: [], formatsAdded: [], formatsRemoved: [] }
  for (const id of Object.keys(b)) {
    if (!a[id]) { r.added.push(id); continue }
    const d = RANK[b[id].quality] - RANK[a[id].quality]
    if (d > 0) r.upgrades.push(id)
    if (d < 0) r.downgrades.push(id)
    const fa = new Set(a[id].formats ?? []), fb = new Set(b[id].formats ?? [])
    if ([...fb].some((f) => !fa.has(f))) r.formatsAdded.push(id)
    if ([...fa].some((f) => !fb.has(f))) r.formatsRemoved.push(id)
  }
  for (const id of Object.keys(a)) if (!b[id]) r.removed.push(id)
  const sa = summarize(a), sb = summarize(b)
  const pct = sa.titles ? ((sb.titles - sa.titles) / sa.titles) * 100 : 0
  const lines = [`titles: ${sa.titles} -> ${sb.titles} (${pct.toFixed(2)}%)`]
  for (const q of QUALITIES) lines.push(`quality ${q}: ${sa.quality[q]} -> ${sb.quality[q]}`)
  for (const f of FORMATS) lines.push(`format ${f}: ${sa.formats[f]} -> ${sb.formats[f]}`)
  for (const [k, ids] of Object.entries(r)) lines.push(`${k}: ${ids.length}${ids.length ? ` e.g. ${ids.slice(0, sample).join(", ")}` : ""}`)
  return { ...r, titleChangePct: pct, report: lines.join("\n") }
}

const readJson = (f, fb) => { try { return JSON.parse(fs.readFileSync(f, "utf8")) } catch { return fb } }

const decadeOf = (m) => { const y = Number(/^[ms](\d+)/.exec(m ?? "")?.[1]); return y ? `${Math.floor(y / 10) * 10}s` : "unknown" }

/**
 * Operational report: counts, evidence status (shadow data), queue sizes, curated IMAX gaps.
 * `enforcePreview`: what turning ENFORCE_EVIDENCE on would NOT admit today (stored badges are never removed by it).
 */
export function buildReport(specs, provenance, state, curated, now = Date.now()) {
  const evidence = { confirmed: 0, provisional: 0, unrecorded: 0 }
  const byQuality = {}
  const byDecade = {}
  const provisionalClaims = {}
  const unconfirmed = { quality4k: { count: 0, examples: [] }, formats: {} }
  for (const [id, e] of Object.entries(specs)) {
    const ev = provenance[id]?.ev
    const status = ev?.status ?? "unrecorded"
    evidence[status] += 1
    const q = (byQuality[e.quality] ??= { confirmed: 0, provisional: 0, unrecorded: 0 })
    q[status] += 1
    if (status === "provisional") {
      const dec = decadeOf(state.map?.[id])
      byDecade[dec] = (byDecade[dec] ?? 0) + 1
      for (const c of ev.p ?? []) provisionalClaims[c] = (provisionalClaims[c] ?? 0) + 1
      if (e.quality === "4K" && ev.p?.includes("q4k")) {
        unconfirmed.quality4k.count += 1
        if (unconfirmed.quality4k.examples.length < 5) unconfirmed.quality4k.examples.push(id)
      }
      for (const f of ev.p ?? []) if (f !== "q4k" && (e.formats ?? []).includes(f)) unconfirmed.formats[f] = (unconfirmed.formats[f] ?? 0) + 1
    }
  }
  const imax = {}
  for (const v of Object.values(curatedImaxReport(curated, now, specs))) imax[v] = (imax[v] ?? 0) + 1
  const lowering = Object.entries(provenance).filter(([, p]) => p?.qmiss).map(([id]) => id)
  return {
    ...summarize(specs), evidence, evidenceByQuality: byQuality, provisionalByDecade: byDecade, provisionalClaims,
    enforcePreview: { notAdmittedToday: unconfirmed, qualityBeingLowered: { count: lowering.length, examples: lowering.slice(0, 5) } },
    waiting: Object.keys(state.waiting ?? {}).length, expired: Object.keys(state.expired ?? {}).length,
    skipped: Object.keys(state.skip ?? {}).length, series: Object.keys(state.series ?? {}).length,
    downgradeCounting: lowering.length, imaxCuratedIssues: imax,
    runs: (state.runs ?? []).reduce((a, r) => ({
      count: a.count + 1, newConfirmed: a.newConfirmed + (r.newClaims?.confirmed ?? 0), newProvisional: a.newProvisional + (r.newClaims?.provisional ?? 0),
      blocked: a.blocked + (r.blocked ?? 0), outOfTime: a.outOfTime + (r.outOfTime ? 1 : 0),
    }), { count: 0, newConfirmed: 0, newProvisional: 0, blocked: 0, outOfTime: 0 }),
  }
}

function main(argv) {
  const [cmd, ...rest] = argv
  if (cmd === "manifest") {
    fs.writeFileSync("manifest.json", JSON.stringify(buildManifest(fs.readFileSync("av-specs.json", "utf8"), "av-specs.json", readJson("manifest.json", null), new Date().toISOString()), null, 2) + "\n")
  } else if (cmd === "check") {
    const raw = fs.readFileSync("av-specs.json", "utf8")
    const errors = validateSnapshot(JSON.parse(raw), Buffer.byteLength(raw), MIN_TITLES)
    const m = JSON.parse(fs.readFileSync("manifest.json", "utf8"))
    if (JSON.stringify(m) !== JSON.stringify(buildManifest(raw, m.snapshot, m))) errors.push("manifest.json out of date: run `node snapshot-tools.mjs manifest`")
    if (!m.generatedAt) errors.push("manifest.json has no generatedAt")
    if (errors.length) { console.error(errors.slice(0, 20).join("\n")); process.exit(1) }
    console.log("snapshot and manifest OK")
    for (const [id, v] of Object.entries(curatedImaxReport(readJson("imax-curated.json", {}), Date.now(), JSON.parse(raw)))) console.warn(`warning: imax ${id}: ${v}`)
  } else if (cmd === "gate") {
    // Before a bot commit (GITHUB_TOKEN pushes do not trigger CI): contract + manifest + no drastic drop vs HEAD.
    const raw = fs.readFileSync("av-specs.json", "utf8")
    const errors = validateSnapshot(JSON.parse(raw), Buffer.byteLength(raw), MIN_TITLES)
    const m = readJson("manifest.json", null)
    if (!m || JSON.stringify(m) !== JSON.stringify(buildManifest(raw, m.snapshot, m))) errors.push("manifest.json missing or out of date")
    try {
      const d = diffSnapshots(JSON.parse(execFileSync("git", ["show", "HEAD:av-specs.json"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })), JSON.parse(raw))
      console.log(d.report)
      if (d.titleChangePct < -2) errors.push(`titles dropped ${d.titleChangePct.toFixed(2)}% vs HEAD (limit 2%)`)
    } catch { /* no HEAD snapshot to compare (first commit) */ }
    if (errors.length) { console.error(errors.slice(0, 20).join("\n")); process.exit(1) }
    console.log("gate OK")
  } else if (cmd === "report") {
    console.log(JSON.stringify(buildReport(readJson("av-specs.json", {}), readJson("provenance.json", {}), readJson("state.json", {}), readJson("imax-curated.json", {})), null, 2))
  } else if (cmd === "diff") {
    const files = rest.filter((x) => !x.startsWith("--"))
    const max = Number((rest.find((x) => x.startsWith("--max-drop=")) ?? "--max-drop=5").split("=")[1])
    const d = diffSnapshots(JSON.parse(fs.readFileSync(files[0], "utf8")), JSON.parse(fs.readFileSync(files[1], "utf8")))
    console.log(d.report)
    if (d.titleChangePct < -max) { console.error(`titles dropped more than ${max}%`); process.exit(1) }
  } else {
    console.error("usage: manifest | check | diff old.json new.json [--max-drop=5]"); process.exit(2)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
