#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// check-missing.mjs — read-only report (TMDB only, never Torrentio, writes no data):
//   1. recent popular movies and series not tracked anywhere (specs, waiting, expired, skip)
//   2. tracked titles whose last check is older than OVERDUE_WEEKS (or never checked)
// `missing-ignore.json` ({ "tt…": "reason" }) silences a title.
//
// Usage: TMDB_API_KEY=... node check-missing.mjs [report.md]
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { IMDB_ID_RE } from "./lib.mjs"

export const OVERDUE_WEEKS = 12
const DAY = 86400000
const TMDB = "https://api.themoviedb.org/3"

/** Pure: ids tracked by the updater in any way. */
export function trackedIds(specs, state) {
  return new Set([...Object.keys(specs), ...Object.keys(state.waiting ?? {}), ...Object.keys(state.expired ?? {}), ...Object.keys(state.skip ?? {})])
}

/** Pure: popular ids nobody tracks and nobody ignored. */
export function findMissing(candidateIds, tracked, ignore = {}) {
  return [...new Set(candidateIds)].filter((id) => IMDB_ID_RE.test(id) && !tracked.has(id) && !(id in ignore))
}

export const MISSING_QUEUE_CAP = 25 // new waiting-list entries per run (the waiting workflows recheck them daily)

/**
 * Pure: put missing ids on the waiting list (they enter the normal check queue, never straight into the
 * snapshot). Returns the ids added; already waiting/expired/skipped/tracked ones are left alone.
 */
export function enqueueMissing(state, ids, nowIso, cap = MISSING_QUEUE_CAP) {
  state.waiting ??= {}
  const added = []
  for (const id of ids) {
    if (added.length >= cap) break
    if (id in state.waiting || id in (state.expired ?? {}) || id in (state.skip ?? {})) continue
    state.waiting[id] = { firstSeen: nowIso, via: "missing" }
    added.push(id)
  }
  return added
}

export const REQUEUE_DAYS = 28

/**
 * Pure: a title that expired from the waiting list but is still popular (slow release) gets another
 * waiting period, REQUEUE_DAYS after it expired. Returns the ids added.
 */
export function requeueExpired(state, popularIds, nowIso, cap, ignore = {}) {
  const added = []
  for (const id of popularIds) {
    if (added.length >= cap) break
    if (id in ignore) continue
    if (!(Date.parse(nowIso) - Date.parse(state.expired?.[id]) > REQUEUE_DAYS * DAY)) continue
    delete state.expired[id]
    state.waiting ??= {}
    state.waiting[id] = { firstSeen: nowIso, via: "missing" }
    added.push(id)
  }
  return added
}

/** Pure: alternate two lists (a, b, a, b, ...), so a per-run cap cannot be used up by one kind. */
export function interleave(a, b) {
  const out = []
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) { if (i < a.length) out.push(a[i]); if (i < b.length) out.push(b[i]) }
  return out
}

/** Pure: known ids never checked or checked more than OVERDUE_WEEKS ago, oldest first. */
export function findOverdue(specs, checked = {}, ignore = {}, now = Date.now()) {
  const out = []
  for (const id of Object.keys(specs)) {
    if (id in ignore) continue
    const t = Date.parse(checked[id])
    if (!Number.isFinite(t) || now - t > OVERDUE_WEEKS * 7 * DAY) out.push({ id, checked: checked[id] ?? null })
  }
  return out.sort((a, b) => (a.checked ?? "") < (b.checked ?? "") ? -1 : (a.checked ?? "") > (b.checked ?? "") ? 1 : a.id < b.id ? -1 : 1)
}

// One report per kind (movies / series), each posted to its own issue.
const WORDS = { movie: { noun: "film", untracked: "non tracciati", checked: "controllati", overdue: "non controllati" }, tv: { noun: "serie", untracked: "non tracciate", checked: "controllate", overdue: "non controllate" } }

export function renderReport({ date, missing, overdue, failed, total, kind = "movie" }) {
  const w = WORDS[kind]
  const link = ({ id, title, year }) => `[${title ?? id}${year ? ` (${year})` : ""}](https://www.imdb.com/title/${id}/) \`${id}\``
  const lines = [`Ultimo controllo: ${date} (${total} ${w.noun} popolari recenti ${w.checked} su TMDB)`, ""]
  if (!missing.length && !overdue.length) lines.push("Tutto coperto e aggiornato.")
  if (missing.length) {
    lines.push(`**${missing.length} ${w.noun} popolari ${w.untracked}:**`, "")
    for (const m of missing) lines.push(`- ${link(m)}`)
    lines.push("")
  }
  if (overdue.length) {
    lines.push(`**${overdue.length} ${w.noun} ${w.overdue} da più di ${OVERDUE_WEEKS} settimane:**`, "")
    for (const o of overdue.slice(0, 50)) lines.push(`- \`${o.id}\` — ${o.checked ?? "mai controllato"}`)
    if (overdue.length > 50) lines.push(`- … e altri ${overdue.length - 50}`)
    lines.push("")
  }
  if (failed) lines.push(`Non risolti su TMDB: ${failed} ${w.noun}`)
  return `${lines.join("\n").trimEnd()}\n`
}

async function tmdb(url, attempt = 1) {
  const res = await fetch(url, { headers: { "User-Agent": "Pictorium-quality-database/1.0" }, signal: AbortSignal.timeout(10000) })
  if ((res.status === 429 || res.status >= 500) && attempt < 4) {
    await new Promise((r) => setTimeout(r, 2000 * attempt))
    return tmdb(url, attempt + 1)
  }
  return res.ok ? res.json() : null
}

async function main() {
  const key = process.env.TMDB_API_KEY?.trim()
  if (!key) { console.error("TMDB_API_KEY is required"); process.exit(2) }
  const here = path.dirname(fileURLToPath(import.meta.url))
  const readJson = (f, fb) => { try { return JSON.parse(fs.readFileSync(path.join(here, f), "utf8")) } catch { return fb } }
  const specs = readJson("av-specs.json", {})
  const state = readJson("state.json", {})
  const ignore = readJson("missing-ignore.json", {})
  const now = Date.now()
  const from = new Date(now - 90 * DAY).toISOString().slice(0, 10)
  const to = new Date(now).toISOString().slice(0, 10)

  const movies = []
  for (const [type, dateField] of [["movie", "primary_release_date"], ["tv", "first_air_date"]]) {
    for (const page of [1, 2, 3]) {
      const json = await tmdb(`${TMDB}/discover/${type}?${dateField}.gte=${from}&${dateField}.lte=${to}&sort_by=popularity.desc&page=${page}&api_key=${encodeURIComponent(key)}`)
      if (!json) { console.error("TMDB discover failed; aborting"); process.exit(1) }
      for (const m of json.results ?? []) if (Number.isInteger(m?.id)) movies.push({ ...m, type, title: m.title ?? m.name, release_date: m.release_date ?? m.first_air_date })
    }
  }

  const found = []
  const failedBy = { movie: 0, tv: 0 }
  for (const m of movies) {
    const ext = await tmdb(`${TMDB}/${m.type}/${m.id}/external_ids?api_key=${encodeURIComponent(key)}`)
    if (!ext) failedBy[m.type] += 1
    else if (ext.imdb_id) found.push({ id: ext.imdb_id, title: m.title, year: m.release_date?.slice(0, 4), type: m.type })
  }
  const failed = failedBy.movie + failedBy.tv
  if (failed > movies.length * 0.2) { console.error(`TMDB lookup failed for ${failed}/${movies.length}; aborting`); process.exit(1) }

  const ids = new Set(findMissing(found.map((f) => f.id), trackedIds(specs, state), ignore))
  const missing = found.filter((f) => ids.delete(f.id))
  const overdue = findOverdue(specs, state.checked, ignore, now)
  const outFiles = { movie: process.argv[2] ?? "missing-report.md", tv: process.argv[3] ?? "missing-report-series.md" }
  const reports = []
  for (const kind of ["movie", "tv"]) {
    const report = renderReport({
      date: to, kind, failed: failedBy[kind], total: movies.filter((m) => m.type === kind).length,
      missing: missing.filter((m) => m.type === kind), overdue: overdue.filter((o) => !!state.series?.[o.id] === (kind === "tv")),
    })
    fs.writeFileSync(outFiles[kind], report, "utf8")
    reports.push(report)
  }
  fs.writeFileSync(path.join(here, "missing.json"), `${JSON.stringify(missing.map((m) => m.id))}\n`, "utf8") // local only (git-ignored): CI runs are separate
  // The durable hand-off: state.json (committed by the workflow) -> waiting workflows recheck them.
  const added = enqueueMissing(state, interleave(missing.filter((m) => m.type === "movie").map((m) => m.id), missing.filter((m) => m.type === "tv").map((m) => m.id)), new Date(now).toISOString())
  added.push(...requeueExpired(state, found.map((f) => f.id), new Date(now).toISOString(), MISSING_QUEUE_CAP - added.length, ignore))
  state.series ??= {}
  for (const m of missing) if (m.type === "tv" && added.includes(m.id)) state.series[m.id] = 1 // routes it to the series workflow
  if (added.length) fs.writeFileSync(path.join(here, "state.json"), `${JSON.stringify(state, null, 2)}\n`, "utf8")
  console.log(`queued ${added.length} of ${missing.length} missing titles on the waiting list`)
  console.log(reports.join("\n"))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
