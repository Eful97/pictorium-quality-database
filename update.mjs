#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// A/V specs updater. Low volume, serial, additive.
//
//   node update.mjs             # normal run (writes files)
//   node update.mjs --dry-run   # at most 3 real requests, writes nothing
//
// Env: TMDB_API_KEY (required: without it nothing is changed), GITHUB_TOKEN +
// GITHUB_REPOSITORY (optional: reads open `title-request` issues).
// Optional: MEDIA=movie|tv (only that kind; default both), BOOST=n (n x the
// discovery cap and catalog pages), MAX_REQUESTS=n (stop after n titles),
// WAITING_ONLY=1 (only recheck the waiting list: no issues, discovery or refresh).
// CHARTS_ONLY=1 (no discovery, backfill, priority or strict rechecks: charts,
// issues, waiting list and a few titles still below 4K).
// TIME_BUDGET_MIN=n (default 45): past it no new title is started and the
// progress is written, so the 60 minute job timeout never discards a run.
// Torrentio is queried serially (>= 3000 ms apart, wider after each block);
// 429/Retry-After pauses and retries, at most 3 times per run and never past the
// time budget; after that, or on 401/403, it stops the run, keeps the progress
// made so far (S01E01 included if the block hit the second sample) and leaves
// unprocessed issues open. No raw responses, links or hashes are stored.
import { buildManifest } from "./snapshot-tools.mjs"
import { claimStatus, collectEvidence, evidenceRecord, gateObservation, jwFresh, nextQuality } from "./evidence.mjs"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  CAPS, IMDB_ID_RE, LEGACY_ID_LIMIT, applyStats, statsBlock, admitNew, buildNewEntry, buildQueue, isDue, classifyFindResult, isExpired, isWaitingDue,
  applyCuratedImax, lastAiredSeason, minReleasesFor, observeTitle, overwriteEntry, parseIssueTitleId, priorityIds, releaseYear, selectCandidate, shouldStopOnHttpStatus, strictIds,
} from "./lib.mjs"
import { fetchCharts, lookupOffers } from "./charts.mjs"

const TORRENTIO = "https://torrentio.strem.fun"
const TMDB = "https://api.themoviedb.org/3"
const SPACING_MS = 3000
const PAUSES_MS = [180000, 300000, 600000] // one per block met in a run
const MAX_PAUSE_MS = 600000 // a longer Retry-After stops the run instead
const TMDB_BATCH = 8
const TIMEOUT_MS = 10000
const DRY_LIMIT = 3
const CHARTS_ONLY_REFRESH = 20 // titles below 4K per run, so one that left the charts can still move up
const DAY = 86400000
const TIME_BUDGET_MIN = 45
const RUNS_KEPT = 200 // run history in state.json, for the enforce decision
const MAP_TTL_MONTHS = 6
const JW_LOOKUP_MAX = 300 // titles per run
const JW_RETRY_DAYS = 7 // a title without 4K offers is looked up again after this

const readJson = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) } catch { return fallback }
}
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n")
// One line per title: valid JSON for the client, ~40% smaller, one-line git diffs.
const writeMap = (file, map) => {
  const rows = Object.entries(map).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`)
  fs.writeFileSync(file, rows.length ? `{\n${rows.join(",\n")}\n}\n` : "{}\n")
}

async function get(fetchImpl, url, headers) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    return await fetchImpl(url, { headers: { "User-Agent": "Pictorium-quality-database/1.0", ...headers }, signal: ctrl.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function loadIssues(fetchImpl, env) {
  const repo = env.GITHUB_REPOSITORY
  if (!env.GITHUB_TOKEN || !repo) return []
  try {
    const res = await get(
      fetchImpl,
      `https://api.github.com/repos/${repo}/issues?state=open&labels=title-request&sort=created&direction=asc&per_page=100`,
      { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json" },
    )
    if (!res.ok) return []
    const list = await res.json()
    return (Array.isArray(list) ? list : []).filter((i) => i && !i.pull_request).map((i) => ({ number: i.number, body: i.body }))
  } catch {
    return []
  }
}

// TMDB date field per media type: movies have a release date, series a first air date.
const DATE_FIELD = { movie: "primary_release_date", tv: "first_air_date" }

/** Recent popular movies or series (TMDB ids). Never throws. */
async function discover(fetchImpl, key, now, limit, type = "movie") {
  const ids = []
  const from = new Date(now - 90 * DAY).toISOString().slice(0, 10)
  const to = new Date(now).toISOString().slice(0, 10)
  try {
    for (const page of [1, 2]) {
      const res = await get(fetchImpl, `${TMDB}/discover/${type}?${DATE_FIELD[type]}.gte=${from}&${DATE_FIELD[type]}.lte=${to}&sort_by=popularity.desc&page=${page}&api_key=${encodeURIComponent(key)}`)
      if (!res.ok) break
      const json = await res.json()
      for (const m of json?.results ?? []) if (Number.isInteger(m?.id)) ids.push(m.id)
      if (ids.length >= limit * 3) break
    }
  } catch { /* fail-closed: fewer candidates */ }
  return ids
}

const CATALOG_PAGES = 10
const CATALOG_LAST_PAGE = 500 // TMDB discover limit

/**
 * Backfill: most-voted movies or series of all time, a rotating window of pages.
 * Returns the pages read and the cursor after them. Never throws.
 */
async function discoverCatalog(fetchImpl, key, cursor, type = "movie", pages = CATALOG_PAGES) {
  const read = []
  let next = cursor
  try {
    for (let i = 0; i < pages; i++) {
      const res = await get(fetchImpl, `${TMDB}/discover/${type}?sort_by=vote_count.desc&vote_count.gte=100&page=${next}&api_key=${encodeURIComponent(key)}`)
      if (!res.ok) break
      read.push({ page: next, ids: ((await res.json())?.results ?? []).map((m) => m?.id).filter(Number.isInteger) })
      next = next >= CATALOG_LAST_PAGE ? 1 : next + 1
    }
  } catch { /* fail-closed: fewer candidates, cursor stays where it got */ }
  return { pages: read, next }
}

async function tmdbToImdb(fetchImpl, key, tmdbId, type = "movie") {
  try {
    const res = await get(fetchImpl, `${TMDB}/${type}/${tmdbId}/external_ids?api_key=${encodeURIComponent(key)}`)
    if (!res.ok) return null
    const id = (await res.json())?.imdb_id
    return typeof id === "string" && IMDB_ID_RE.test(id) ? id : null
  } catch {
    return null
  }
}

export async function run({ dir, env = process.env, fetchImpl = fetch, now = Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), dryRun = false, log = console.log, clock = Date.now }) {
  const startedAt = clock() // `now` is the date stamp of the run, not a stopwatch
  const file = (n) => path.join(dir, n)
  const key = (env.TMDB_API_KEY ?? "").trim()
  if (!key) {
    log("TMDB_API_KEY missing: nothing changed")
    return { changed: false, reason: "no-tmdb-key" }
  }
  const specs = readJson(file("av-specs.json"), null)
  if (!specs || typeof specs !== "object") throw new Error("av-specs.json unreadable")
  let dirty = false
  // Requests per host and status class, for the run summary (429/401/403 and errors are never hidden).
  const metrics = { calls: {}, blocked: 0, errors: 0, secondSampleFailed: 0, newClaims: { confirmed: 0, provisional: 0 } }
  const rawFetch = fetchImpl
  fetchImpl = async (url, init) => {
    const host = (() => { try { return new URL(url).hostname } catch { return "other" } })()
    metrics.calls[host] = (metrics.calls[host] ?? 0) + 1
    try {
      const res = await rawFetch(url, init)
      if ([401, 403, 429].includes(res.status)) metrics.blocked += 1
      else if (!res.ok) metrics.errors += 1
      return res
    } catch (err) { metrics.errors += 1; throw err }
  }
  const enforce = env.ENFORCE_EVIDENCE === "1"
  const state = { waiting: {}, checked: {}, skip: {}, expired: {}, series: {}, map: {}, ...readJson(file("state.json"), {}) }
  // Series used to be skipped; they are supported now, so lift the old skips.
  for (const id of Object.keys(state.skip)) if (state.skip[id] === "series") { delete state.skip[id]; dirty = true }
  const provenance = readJson(file("provenance.json"), {})
  const nowIso = new Date(now).toISOString()
  const results = []
  const media = env.MEDIA === "movie" || env.MEDIA === "tv" ? env.MEDIA : null
  const waitingOnly = env.WAITING_ONLY === "1"
  const chartsOnly = env.CHARTS_ONLY === "1"
  const boost = Math.max(1, Math.floor(Number(env.BOOST)) || 1)
  const maxRequests = Math.floor(Number(env.MAX_REQUESTS))
  const budget = dryRun ? DRY_LIMIT : maxRequests > 0 ? maxRequests : Infinity
  const caps = { ...CAPS, discovery: CAPS.discovery * boost, ...(waitingOnly && { waiting: Infinity }), ...(chartsOnly && { refresh: CHARTS_ONLY_REFRESH }) }
  // Kind of an id the data already knows (null = unknown); ids of unknown kind are tried by both workflows.
  const mediaOf = (id) => (state.series[id] ? "tv" : specs[id] || state.waiting[id] ? "movie" : null)
  const inMedia = (id) => !media || (mediaOf(id) ?? media) === media
  let requests = 0
  let stopped = null
  const deadline = startedAt + (Number(env.TIME_BUDGET_MIN) > 0 ? Number(env.TIME_BUDGET_MIN) : TIME_BUDGET_MIN) * 60000
  let outOfTime = false

  // 1. Issues -> ids (already-4K and invalid ones are answered without network).
  const issueIds = []
  const issueById = new Map()
  for (const issue of waitingOnly ? [] : await loadIssues(fetchImpl, env)) {
    const id = parseIssueTitleId(issue.body)
    if (!id) { results.push({ number: issue.number, outcome: "invalid" }); continue }
    if (specs[id]?.quality === "4K") { results.push({ number: issue.number, id, outcome: "present" }); continue }
    if (state.skip[id]) { results.push({ number: issue.number, id, outcome: "not-movie" }); continue }
    delete state.expired[id] // an explicit request lifts an earlier expiry
    if (!issueById.has(id)) { issueById.set(id, []); issueIds.push(id) }
    issueById.get(id).push(issue.number)
  }

  // 2. Discovery + queue.
  const waitingIds = Object.keys(state.waiting).filter((id) => {
    if (isExpired(state.waiting[id], now)) { delete state.waiting[id]; state.expired[id] = nowIso.slice(0, 10); dirty = true; return false }
    return isWaitingDue(id, Number(/^[ms](\d{4})/.exec(state.map[id] ?? "")?.[1]), state.checked[id], now)
  })
  const known = new Set(Object.keys(specs))
  const discoveryIds = []
  const catalogs = [] // backfill windows of this run; their cursors move after processing
  const imdbOf = new Map() // "type:tmdbId" -> IMDb id (null = TMDB has none)
  if (!dryRun && !waitingOnly && !chartsOnly) {
    const cursor = Number.isInteger(state.cursor) && state.cursor >= 1 ? state.cursor : 1
    const tvCursor = Number.isInteger(state.tvCursor) && state.tvCursor >= 1 ? state.tvCursor : 1
    const pages = CATALOG_PAGES * boost
    const wantMovie = media !== "tv"
    const wantTv = media !== "movie"
    const catalog = wantMovie ? await discoverCatalog(fetchImpl, key, cursor, "movie", pages) : { pages: [], next: cursor }
    const tvCatalog = wantTv ? await discoverCatalog(fetchImpl, key, tvCursor, "tv", pages) : { pages: [], next: tvCursor }
    catalogs.push({ field: "cursor", type: "movie", from: cursor, ...catalog }, { field: "tvCursor", type: "tv", from: tvCursor, ...tvCatalog })
    const tagged = (type, ids) => ids.map((id) => ({ type, id }))
    const candidates = [
      ...tagged("movie", wantMovie ? await discover(fetchImpl, key, now, caps.discovery) : []),
      ...tagged("tv", wantTv ? await discover(fetchImpl, key, now, caps.discovery, "tv") : []),
      ...tagged("movie", catalog.pages.flatMap((p) => p.ids)),
      ...tagged("tv", tvCatalog.pages.flatMap((p) => p.ids)),
    ]
    for (const { type, id: tmdbId } of candidates) {
      const tag = `${type}:${tmdbId}`
      if (discoveryIds.length >= caps.discovery * 2 || imdbOf.has(tag)) continue
      const id = await tmdbToImdb(fetchImpl, key, tmdbId, type)
      imdbOf.set(tag, id)
      if (id && !known.has(id) && !state.expired[id] && !state.waiting[id]) discoveryIds.push(id)
    }
  }
  // Ids found by check-missing.mjs (ephemeral file, never committed); same filters as discovery.
  if (!dryRun && !waitingOnly && !chartsOnly) {
    const missing = readJson(file("missing.json"), [])
    for (const id of Array.isArray(missing) ? missing : []) {
      if (typeof id === "string" && IMDB_ID_RE.test(id) && !discoveryIds.includes(id) && !known.has(id) && !state.expired[id] && !state.waiting[id]) discoveryIds.push(id)
    }
  }
  // 2b. Today's streaming charts: known titles too, unlike discovery.
  const chartIds = []
  const jwSeen = new Map() // IMDb id -> { q4k, f:Set, c:Set } seen this run
  if (!dryRun && !waitingOnly) {
    const entries = await fetchCharts(fetchImpl, ["movie", "tv"].filter((t) => !media || t === media), log)
    const toImdb = new Map() // "type:tmdbId" -> IMDb id
    const wanted = [...new Set(entries.filter((e) => !e.imdb).map((e) => `${e.type}:${e.tmdb}`))]
    for (let i = 0; i < wanted.length; i += TMDB_BATCH) {
      await Promise.all(wanted.slice(i, i + TMDB_BATCH).map(async (tag) => {
        const [type, tmdbId] = tag.split(":")
        toImdb.set(tag, imdbOf.get(tag) ?? await tmdbToImdb(fetchImpl, key, tmdbId, type))
      }))
    }
    for (const e of entries) {
      const id = e.imdb ?? toImdb.get(`${e.type}:${e.tmdb}`)
      if (id && e.jw) { // JustWatch offers: independent evidence, kept per title across countries
        const j = jwSeen.get(id) ?? { q4k: false, f: new Set(), c: new Set() }
        j.q4k ||= e.jw.q4k
        for (const f of e.jw.f) j.f.add(f)
        if (e.jw.q4k) j.c.add(e.jw.c)
        jwSeen.set(id, j)
      }
      if (!id || !IMDB_ID_RE.test(id) || chartIds.includes(id) || state.skip[id] || !isDue(specs[id], state.checked[id], now)) continue
      if (state.expired[id]) { delete state.expired[id]; dirty = true } // charting again lifts the expiry
      chartIds.push(id)
    }
    log(`charts: ${chartIds.length} titles due`)
  }
  let queue = buildQueue({
    issueIds: issueIds.filter(inMedia), waitingIds: waitingIds.filter(inMedia),
    priorityIds: waitingOnly || chartsOnly ? [] : priorityIds(specs, provenance, now).filter(inMedia), strictIds: waitingOnly || chartsOnly ? [] : strictIds(specs, provenance).filter(inMedia),
    chartIds, discoveryIds, known: waitingOnly ? new Set() : new Set([...known].filter((id) => inMedia(id) && !(chartsOnly && specs[id].quality === "4K"))), checked: state.checked, skip: state.skip, caps,
    due: (id) => isDue(specs[id], state.checked[id], now),
  })
  log(`queue: ${queue.length} (issues ${issueIds.length}, waiting ${waitingIds.length}, discovery ${discoveryIds.length}, via ${[...new Set(queue.map((q) => q.via))].join("/")})`)

  // 2c. JustWatch offers of the queued titles, in bulk: independent evidence for titles outside the charts. Best effort.
  if (!dryRun) {
    const late = () => clock() >= deadline
    const wanted = queue.slice(0, Math.min(budget, JW_LOOKUP_MAX)).map((q) => q.id).filter((id) => {
      const jw = provenance[id]?.jw
      return !jwSeen.has(id) && !(jwFresh(jw, now) && (jw.q4k || now - Date.parse(jw.at) < JW_RETRY_DAYS * DAY))
    })
    const titles = []
    for (let i = 0; i < wanted.length && !late(); i += TMDB_BATCH) {
      titles.push(...(await Promise.all(wanted.slice(i, i + TMDB_BATCH).map(async (id) => {
        const kind = mediaOf(id)
        const tmdbId = /^s\d*:(\d+)/.exec(state.map[id] ?? "")?.[1]
        const at = kind === "movie" ? `find/${id}?external_source=imdb_id&` : kind === "tv" && tmdbId ? `tv/${tmdbId}?` : null
        if (!at) return null
        try {
          const res = await get(fetchImpl, `${TMDB}/${at}api_key=${encodeURIComponent(key)}`)
          const body = res.ok ? await res.json() : null
          const title = body?.movie_results?.[0]?.title ?? body?.name
          return title ? { id, title } : null
        } catch { return null }
      }))).filter(Boolean))
    }
    if (titles.length) for (const [id, j] of await lookupOffers(fetchImpl, titles, log, late)) jwSeen.set(id, j)
    // A waiting title already sold in 4K goes first, in case the run is cut short.
    const waiting = queue.filter((q) => q.via === "waiting").sort((a, b) => Number(jwSeen.get(b.id)?.q4k ?? false) - Number(jwSeen.get(a.id)?.q4k ?? false))
    queue = queue.map((q) => (q.via === "waiting" ? waiting.shift() : q))
  }

  // A block (429 or Retry-After) is waited out and the same request sent again.
  let pauses = 0
  const torrentio = async (streamPath, id) => {
    for (;;) {
      const res = await get(fetchImpl, `${TORRENTIO}/stream/${streamPath}.json`)
      log(`torrentio ${id}: ${res.status} cache=${res.headers?.get?.("cf-cache-status") ?? "none"}${res.ok ? "" : ` retry-after=${res.headers?.get?.("retry-after") ?? "none"}`}`)
      if (res.status === 401 || res.status === 403 || !shouldStopOnHttpStatus(res.status, res.headers)) return res
      const asked = (Number(res.headers?.get?.("retry-after")) || 0) * 1000
      if (pauses >= PAUSES_MS.length || asked > MAX_PAUSE_MS) return res
      const wait = Math.max(PAUSES_MS[pauses], asked)
      if (clock() + wait >= deadline) return res // no time left to wait it out
      pauses += 1
      log(`blocked, pausing ${wait / 1000} s (${pauses}/${PAUSES_MS.length})`)
      await sleep(wait)
    }
  }

  // 3. Process serially.
  const tried = new Set()
  const spacing = () => SPACING_MS * (1 + pauses) // slower after every block
  const issueDone = (id, outcome) => { for (const number of issueById.get(id) ?? []) results.push({ number, id, outcome }) }
  for (const { id, via } of queue) {
    if (requests >= budget) break
    if (requests > 0) await sleep(spacing())
    if (clock() >= deadline) { outOfTime = true; break }
    requests += 1

    // Authoritative TMDB gate: movies and series (ambiguous/unknown ids are skipped).
    let kind = "unknown"
    let year = null
    let tmdbId = null
    // Mapping cache: "m1999@2612" | "s2020:12345@2612" (kind, year, TMDB id for series, month stamped). Used only while
    // fresh (< MAP_TTL_MONTHS) and complete (year known); otherwise /find runs again and a changed kind/id is logged.
    const cached = /^([ms])(\d*)(?::(\d+))?(?:@(\d{2})(\d{2}))?$/.exec(state.map[id] ?? "")
    const nowMonths = new Date(now).getUTCFullYear() * 12 + new Date(now).getUTCMonth()
    const fresh = !!cached && !!cached[4] && Number(cached[2]) > 0 && nowMonths - (2000 + Number(cached[4])) * 12 - (Number(cached[5]) - 1) < MAP_TTL_MONTHS
    if (fresh) {
      kind = cached[1] === "m" ? "movie" : "series"
      year = Number(cached[2])
      tmdbId = cached[3] ? Number(cached[3]) : null
    }
    if (!fresh || (kind === "series" && !tmdbId)) try {
      const res = await get(fetchImpl, `${TMDB}/find/${encodeURIComponent(id)}?external_source=imdb_id&api_key=${encodeURIComponent(key)}`)
      if (res.ok) {
        const found = await res.json()
        kind = classifyFindResult(found)
        year = releaseYear(found, kind)
        tmdbId = found?.tv_results?.[0]?.id ?? null
        const old = state.map[id]
        if (kind === "movie" || kind === "series") {
          const stamp = new Date(now).toISOString().slice(2, 4) + new Date(now).toISOString().slice(5, 7)
          const m = `${kind === "movie" ? "m" : "s"}${year ?? ""}${kind === "series" && tmdbId ? `:${tmdbId}` : ""}@${stamp}`
          if (old && cached && (cached[1] !== m[0] || (cached[3] ?? "") !== (kind === "series" && tmdbId ? String(tmdbId) : ""))) log(`mapping changed ${id}: ${old} -> ${m}`)
          if (old !== m) { state.map[id] = m; dirty = true }
        } else if (old) { delete state.map[id]; dirty = true } // TMDB no longer says movie/series: the cached mapping is gone
      }
      else { tried.add(id); log(`tmdb find ${id}: ${res.status}`); continue }
    } catch { tried.add(id); continue }
    if (kind !== "movie" && kind !== "series") {
      tried.add(id)
      state.skip[id] = kind
      delete state.waiting[id]
      issueDone(id, "not-movie")
      dirty = true
      continue
    }

    if (kind === "series" && !state.series[id]) { state.series[id] = 1; dirty = true }
    if (media && (kind === "series" ? "tv" : "movie") !== media) { tried.add(id); continue } // the other workflow's title; left untouched

    let streams = null
    let secondFailed = false
    try {
      // A series is rated on S01E01 and the latest season premiere (the series id itself has no streams): the episode asked most, so more often cached.
      const streamPath = kind === "series" ? `series/${encodeURIComponent(`${id}:1:1`)}` : `movie/${encodeURIComponent(id)}`
      const res = await torrentio(streamPath, id)
      if (shouldStopOnHttpStatus(res.status, res.headers)) stopped = res.status
      else if (res.ok) {
        const body = await res.json()
        if (Array.isArray(body?.streams)) streams = body.streams
      }
      if (stopped) break
      // A series is also sampled on the premiere of its latest aired season (1 TMDB + 1 Torrentio call extra,
      // the Torrentio one counts in the budget), so a 4K/DV later season is not missed. This sample is best
      // effort: if it fails, the S01E01 observation still counts (misses are frozen, see overwriteEntry).
      if (streams && kind === "series" && tmdbId) {
        try {
          if (clock() >= deadline) throw new Error("time budget")
          const tvRes = await get(fetchImpl, `${TMDB}/tv/${tmdbId}?api_key=${encodeURIComponent(key)}`)
          if (!tvRes.ok) secondFailed = true
          else {
            const season = lastAiredSeason(await tvRes.json(), nowIso.slice(0, 10))
            if (season) {
              await sleep(spacing())
              requests += 1
              const res2 = await torrentio(`series/${encodeURIComponent(`${id}:${season}:1`)}`, id)
              if (shouldStopOnHttpStatus(res2.status, res2.headers)) { stopped = res2.status; secondFailed = true }
              else if (res2.ok) {
                const body2 = await res2.json()
                if (Array.isArray(body2?.streams)) streams = [...streams, ...body2.streams]
                else secondFailed = true
              } else secondFailed = true
            }
          }
        } catch { secondFailed = true }
        if (secondFailed) metrics.secondSampleFailed += 1
      }
    } catch { streams = null }
    tried.add(id) // a title blocked by Torrentio left the loop above, so its page is read again
    if (!streams) continue // transient failure: leave issue open, retry next run

    // Classic films (< 1990): a format must be declared by >= 2 releases.
    const minReleases = minReleasesFor(year)
    // Evidence: distinct releases per claim + JustWatch offers (fresh only). Always recorded; trims the merge only with ENFORCE_EVIDENCE=1.
    const ev = collectEvidence(streams)
    const seenJw = jwSeen.get(id)
    const jwRec = seenJw ? { at: nowIso, q4k: seenJw.q4k, f: [...seenJw.f].sort(), c: [...seenJw.c].sort().slice(0, 3) } : provenance[id]?.jw
    const st = claimStatus(ev, jwRec, now)
    let candidate = selectCandidate(streams)
    if (candidate && minReleases > 1) {
      const confirmed = observeTitle(streams, minReleases)?.formats ?? []
      candidate = { ...candidate, formats: candidate.formats.filter((f) => confirmed.includes(f)) }
    }
    const rawObs = observeTitle(streams, minReleases)
    const obs = enforce ? gateObservation(rawObs, ev, jwRec, specs[id], now) : rawObs
    // New claims this observation would publish (before any enforce gate): what enforce would delay.
    const claim = specs[id] ? rawObs : admitNew(candidate) ? candidate : null
    if (claim) {
      const count = (status) => { metrics.newClaims[status] += 1 }
      if (claim.quality === "4K" && specs[id]?.quality !== "4K") count(st.quality)
      for (const f of claim.formats) if (!specs[id]?.formats?.includes(f) && st.formats[f]) count(st.formats[f])
    }
    if (enforce && candidate) candidate = gateObservation(candidate, ev, jwRec, null, now)
    state.checked[id] = nowIso.slice(0, 10)
    dirty = true
    const prov = (extra) => ({ observedAt: nowIso, via, ...extra })

    if (specs[id]) {
      const merged = overwriteEntry(specs[id], obs, provenance[id]?.misses, secondFailed)
      let entry = merged.entry
      let changed = merged.changed
      let reason
      let qmiss = provenance[id]?.qmiss
      if (enforce && obs) { // quality goes down only after repeated lower observations (hysteresis)
        const nq = nextQuality(specs[id].quality, obs.quality, qmiss)
        qmiss = nq.qmiss
        if (nq.quality !== specs[id].quality) {
          const low = nq.quality === "HD" || nq.quality === "SD"
          entry = { ...entry, quality: nq.quality, formats: low ? [] : entry.formats }
          changed = true
          reason = "downgrade"
        }
      }
      const withMisses = (p) => {
        const { misses: _m, qmiss: _q, s2fail: _s, ...rest } = p ?? {}
        return { ...rest, ...(Object.keys(merged.misses).length && { misses: merged.misses }), ...(qmiss && { qmiss }), ...(secondFailed && { s2fail: nowIso.slice(0, 10) }) }
      }
      if (changed) {
        specs[id] = entry
        provenance[id] = withMisses({ ...provenance[id], ...prov({ previous: merged.previous, ...(reason && { reason }) }) })
        issueDone(id, "updated")
      } else {
        if (JSON.stringify([merged.misses, qmiss ?? null, secondFailed ? nowIso.slice(0, 10) : null]) !== JSON.stringify([provenance[id]?.misses ?? {}, provenance[id]?.qmiss ?? null, provenance[id]?.s2fail ?? null])) provenance[id] = withMisses(provenance[id])
        issueDone(id, "present")
      }
    } else if (admitNew(candidate)) {
      specs[id] = buildNewEntry(candidate)
      provenance[id] = prov({ created: true, addedAt: nowIso, ...(secondFailed && { s2fail: nowIso.slice(0, 10) }) })
      delete state.waiting[id]
      issueDone(id, "added")
    } else {
      state.waiting[id] ??= { firstSeen: nowIso }
      issueDone(id, "waiting")
    }
    if (specs[id]) { // evidence record (shadow data): rewritten only when the counts or the status change
      const rec = evidenceRecord(ev, st, nowIso)
      const prev = provenance[id]?.ev
      const same = prev && JSON.stringify([prev.q, prev.f, prev.status, prev.p]) === JSON.stringify([rec.q, rec.f, rec.status, rec.p])
      provenance[id] = { ...provenance[id], ...(same ? {} : { ev: rec }), ...(jwRec && { jw: jwRec }) }
    }
    // Movie gate passed and the strict rule applied: never queue this id as strict again.
    if (specs[id] && Number(id.slice(2)) < LEGACY_ID_LIMIT) provenance[id] = { ...provenance[id], strict: true } // read only for old ids (strictIds)
    if (stopped) break // blocked on the second sample: this title is saved first
  }

  // A catalog cursor stops at the first page holding a title this run did not reach
  // (queue cap, request budget, block): moving past it would skip it for a whole cycle.
  const handled = (tag) => {
    if (!imdbOf.has(tag)) return false
    const id = imdbOf.get(tag)
    return !id || known.has(id) || tried.has(id) || Boolean(state.waiting[id] || state.expired[id] || state.skip[id])
  }
  for (const { field, type, from, pages, next } of catalogs) {
    const to = pages.find((p) => !p.ids.every((tmdbId) => handled(`${type}:${tmdbId}`)))?.page ?? next
    if (to !== from) { state[field] = to; dirty = true }
  }

  if (dryRun) {
    log(`dry-run: ${requests} requests, nothing written${stopped ? `, stopped on ${stopped}` : ""}`)
    return { changed: false, requests, stopped }
  }
  // imax only comes from the curated file. Missing: warn and leave flags as they are. Unreadable: stop before writing anything.
  if (!fs.existsSync(file("imax-curated.json"))) log("::warning::imax-curated.json missing: imax flags left unchanged")
  else {
    const curatedImax = readJson(file("imax-curated.json"), null)
    if (!curatedImax || typeof curatedImax !== "object" || Array.isArray(curatedImax)) throw new Error("imax-curated.json unreadable")
    if (applyCuratedImax(specs, curatedImax)) dirty = true
  }
  // Run history, written on every real run (check-missing.mjs keeps unknown keys).
  state.runs = [...(state.runs ?? []), {
    at: nowIso, ...(media && { media }), ...(waitingOnly && { waitingOnly }), sec: Math.round((clock() - startedAt) / 1000), requests, pauses,
    blocked: metrics.blocked, ...(stopped && { stopped }), ...(outOfTime && { outOfTime }), secondSampleFailed: metrics.secondSampleFailed, newClaims: metrics.newClaims,
  }].slice(-RUNS_KEPT)
  writeJson(file("state.json"), state)
  if (dirty) {
    writeMap(file("av-specs.json"), specs)
    writeJson(file("manifest.json"), buildManifest(fs.readFileSync(file("av-specs.json"), "utf8"), "av-specs.json", readJson(file("manifest.json"), null), nowIso))
    writeMap(file("provenance.json"), provenance)
    try { // README counter; skipped when the file or its markers are missing
      const readme = fs.readFileSync(file("README.md"), "utf8")
      const next = applyStats(readme, statsBlock(specs, state))
      if (next !== readme) fs.writeFileSync(file("README.md"), next)
    } catch { /* no README here */ }
  }
  writeJson(file("issue-results.json"), results)
  log(`metrics: ${JSON.stringify(metrics)}`)
  if (env.GITHUB_STEP_SUMMARY) { try { fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### Requests\n\n\`${JSON.stringify(metrics)}\`\n`) } catch { /* summary is optional */ } }
  if (outOfTime) log("::warning::time budget reached; progress kept, remaining work next run")
  if (stopped) log(`::warning::stopped on HTTP ${stopped}; progress kept, remaining work next run`)
  return { changed: dirty, requests, stopped, results, metrics }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = path.dirname(fileURLToPath(import.meta.url))
  run({ dir, dryRun: process.argv.includes("--dry-run") }).then((r) => {
    // Lets the workflow fail loudly when Torrentio blocks the runner.
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `stopped=${r?.stopped ?? ""}
`)
  }).catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
