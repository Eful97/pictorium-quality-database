// SPDX-License-Identifier: MIT
// Pure logic for the A/V specs updater (no I/O, no network).
//
// Declared-label parser and additive merge ported from Pictorium
// `scripts/torrentio-av-import.mjs` (parseTorrentioRecord, selectCandidate,
// classifyFindResult, mergeAdditive). Torrentio labels are DECLARED, never
// verified: they say "a release with this label exists", not what a stream
// delivers.

export const QUALITY_ORDER = { SD: 0, HD: 1, FHD: 2, "4K": 3 }
export const FORMAT_ORDER = ["dv", "hdr", "hdr10plus", "atmos"]
// imax is observed by the parser but NEVER merged (curated-only).
export const ALLOWED_MERGE_FORMATS = ["dv", "hdr", "hdr10plus", "atmos"]
export const KNOWN_QUALITIES = ["4K", "FHD", "HD", "SD"]
export const WAITING_TTL_DAYS = 56
export const WAITING_OLD_DAYS = 7 // recheck interval of waiting titles from before last year
export const RECENT_WEEKS = 12
export const CAPS = { issues: 30, waiting: 40, priority: 40, strict: 80, chart: 200, discovery: 100, refresh: 100 }
// Films released before this year are classic titles: dv/hdr/hdr10plus/atmos
// labels there usually come from fan upscales, so a format needs several
// concordant releases before it is stored.
export const STRICT_BEFORE_YEAR = 1990
export const STRICT_MIN_RELEASES = 2
export const MISS_LIMIT = 2 // consecutive observations without a format before it is removed
// IMDb ids below this are the old catalog: used only to pick which seed
// entries get the strict recheck first (the real gate is the TMDB year).
export const LEGACY_ID_LIMIT = 1000000
export const IMDB_ID_RE = /^tt\d{7,10}$/
const STOP_STATUSES = new Set([401, 403, 429])

const isRecord = (v) => !!v && typeof v === "object" && !Array.isArray(v)

// ---- declared-label parser --------------------------------------------------

const tokenize = (s) => s.split(/\s+/).filter(Boolean)

// Unambiguous cinema tokens win over any source tag; ambiguous ones (cam, ts, tc, scr) only count in
// source position: after the resolution, or anywhere but first when no real source tag is present.
const CINEMA_STRONG = /\b(camrip|hdcam|hdts|telesync|hdtc|telecine|dvdscr|screener|workprint)\b/
const CINEMA_WEAK = /\b(cam|ts|tc|scr)\b/g
const RESOLUTION = /\b(2160p?|1080[pi]?|720[pi]?|576[pi]?|480[pi]?|4k|uhd)\b/
const REAL_SOURCE = /\b(web|webdl|webrip|bluray|bdrip|brrip|remux|hdtv|dvd|dvdrip)\b/

/**
 * True when a label describes a cinema recording/screener. Exempt: a title word ("Cam 2018 1080p BluRay")
 * and a trailing ".ts" container extension next to a real source tag ("...WEB-DL.x265.ts"; "...WEB-DL.TS" is
 * read the same way, a known ambiguity).
 */
export function isCinemaRelease(text) {
  if (!text) return false
  const raw = String(text)
  const t = raw.toLowerCase().replace(/[._\-+]+/g, " ").replace(/\bweb dl\b/g, "webdl")
  if (CINEMA_STRONG.test(t)) return true
  const hasSource = REAL_SOURCE.test(t)
  const res = RESOLUTION.exec(t)
  const isExt = hasSource && /\.ts\s*$/i.test(raw)
  for (const m of t.matchAll(CINEMA_WEAK)) {
    if (isExt && m.index + m[0].length === t.trimEnd().length) continue
    if ((res && m.index > res.index) || (!hasSource && m.index > 0)) return true
  }
  return false
}

function qualityFromText(text) {
  if (!text) return { quality: null, numeric: false }
  const t = text.toLowerCase().replace(/[._\-+]+/g, " ")
  if (isCinemaRelease(text)) return { quality: null, numeric: false }
  if (t.includes("2160")) return { quality: "4K", numeric: true }
  if (/\b(1080[pi]?|fhd|fullhd)\b/.test(t)) return { quality: "FHD", numeric: true }
  if (/\b(720[pi]?|hd|hdtv)\b/.test(t)) return { quality: "HD", numeric: true }
  if (/\b(480[pi]?|576[pi]?|sd|dvdrip|tvrip)\b/.test(t)) return { quality: "SD", numeric: true }
  if (tokenize(t).some((k) => k === "4k" || k === "uhd" || k.startsWith("4k") || k.startsWith("uhd"))) {
    return { quality: "4K", numeric: false }
  }
  return { quality: null, numeric: false }
}

function formatsFromText(raw) {
  if (!raw) return []
  const low = String(raw).toLowerCase()
  const plus = /hdr[\s._\-]*10[\s._\-]*\+/.test(low) || low.includes("hdr10plus")
  const t = low.replace(/[._\-+]+/g, " ")
  const tokens = new Set(tokenize(t))
  const out = []
  if (plus || tokens.has("hdr10plus")) out.push("hdr10plus")
  else if (tokens.has("hdr10") || tokens.has("hdr")) out.push("hdr")
  if (tokens.has("dv") || tokens.has("dovi") || tokens.has("dolbyvision") || /\bdolby\s*vision\b/.test(t)) out.push("dv")
  if (tokens.has("atmos")) out.push("atmos")
  if (tokens.has("imax")) out.push("imax")
  return out
}

function field(rec, name) {
  if (name === "filename" || name === "bingeGroup") {
    const h = rec.behaviorHints
    return (isRecord(h) && typeof h[name] === "string" && h[name]) || ""
  }
  return (typeof rec[name] === "string" && rec[name]) || ""
}

export function parseTorrentioRecord(rec) {
  if (!isRecord(rec)) return { quality: null, formats: [], numeric: false }
  const filename = field(rec, "filename")
  const others = [field(rec, "title"), field(rec, "name"), field(rec, "bingeGroup")]
  // Cinema recordings contribute nothing: a CAM-only film keeps waiting for a real release. Only the fields that
  // name the release decide (filename, first line of title); `name` and `bingeGroup` are addon tags.
  if ([filename, field(rec, "title").split("\n")[0]].some(isCinemaRelease)) return { quality: null, formats: [], numeric: false }
  const fileQ = qualityFromText(filename)
  let quality = null
  let numeric = false
  if (fileQ.quality) {
    quality = fileQ.quality
    numeric = fileQ.numeric
  } else {
    for (const text of others) {
      const q = qualityFromText(text)
      if (q.quality && (quality === null || (q.numeric && !numeric))) {
        quality = q.quality
        numeric = q.numeric
        if (numeric) break
      }
    }
    if (!quality) {
      const labelQ = qualityFromText(others.join(" "))
      if (labelQ.quality && !labelQ.numeric) quality = labelQ.quality
    }
  }
  const seen = new Set()
  const formats = []
  for (const text of [filename, ...others]) {
    for (const f of formatsFromText(text)) if (!seen.has(f)) { seen.add(f); formats.push(f) }
  }
  return { quality, formats, numeric }
}

/** Highest-tier single release; formats are never combined across releases. */
export function selectCandidate(streams) {
  if (!Array.isArray(streams) || streams.length === 0) return null
  let best = null
  for (let index = 0; index < streams.length; index += 1) {
    const p = parseTorrentioRecord(streams[index])
    if (!p.quality) continue
    const rank = QUALITY_ORDER[p.quality]
    const incumbent = best ? QUALITY_ORDER[best.quality] : -1
    if (!best || rank > incumbent || (rank === incumbent && p.numeric && !best.numeric)) {
      best = { index, quality: p.quality, formats: p.formats, numeric: p.numeric }
    }
  }
  return best
}

/**
 * TMDB sometimes files one IMDb id as both a movie and a series (e.g. a stray TV
 * record on a famous film): the record with more votes wins, a tie stays ambiguous.
 */
/** Latest regular season (>= 2) already aired by `today` (YYYY-MM-DD), from a TMDB /tv/{id} body; null = only S01 to sample. Specials (season 0) and future seasons are ignored. */
export function lastAiredSeason(tv, today) {
  const seasons = Array.isArray(tv?.seasons) ? tv.seasons : []
  let last = null
  for (const s of seasons) {
    const n = s?.season_number
    if (Number.isInteger(n) && n >= 2 && typeof s.air_date === "string" && s.air_date <= today && (last === null || n > last)) last = n
  }
  return last
}

export function classifyFindResult(json) {
  const movies = Array.isArray(json?.movie_results) ? json.movie_results : null
  const series = Array.isArray(json?.tv_results) ? json.tv_results : null
  if (!movies || !series) return "unknown"
  if (movies.length > 0 && series.length === 0) return "movie"
  if (series.length > 0 && movies.length === 0) return "series"
  if (movies.length > 0 && series.length > 0) {
    const gap = (Number(movies[0]?.vote_count) || 0) - (Number(series[0]?.vote_count) || 0)
    return gap > 0 ? "movie" : gap < 0 ? "series" : "ambiguous"
  }
  return "unknown"
}

/** Release year from a TMDB /find result (the hit matching `kind`, else the first one), or null. */
export function releaseYear(json, kind) {
  const d = (kind === "series" ? undefined : json?.movie_results?.[0]?.release_date) ?? json?.tv_results?.[0]?.first_air_date
  const y = typeof d === "string" ? Number(d.slice(0, 4)) : NaN
  return Number.isInteger(y) && y > 1800 ? y : null
}

/** Releases that must declare a format before it is stored (1 = no extra rule). */
export const minReleasesFor = (year) => (year !== null && year !== undefined && year < STRICT_BEFORE_YEAR ? STRICT_MIN_RELEASES : 1)

export function shouldStopOnHttpStatus(status, headers) {
  if (STOP_STATUSES.has(status)) return true
  try {
    return !!headers && typeof headers.get === "function" && headers.get("retry-after") !== null
  } catch {
    return false
  }
}

// ---- admission & merge ------------------------------------------------------

const orderedFormats = (formats) => FORMAT_ORDER.filter((f) => formats.includes(f) && ALLOWED_MERGE_FORMATS.includes(f))

/**
 * A NEW title enters with any real release (4K, FHD, HD, SD). CAM/TS are
 * ignored by the parser, so a title with only those (or nothing) waits instead.
 */
export function admitNew(candidate) {
  return !!candidate
}

export function buildNewEntry(candidate) {
  // Formats on 720p/SD releases are mostly fake labels: not stored.
  const low = candidate.quality === "HD" || candidate.quality === "SD"
  return { quality: candidate.quality, formats: low ? [] : orderedFormats(candidate.formats) }
}

/**
 * Title-level observation: best quality seen and the union of allowlisted
 * formats declared by releases at 1080p or better (declared labels, edition
 * union: not "all in one stream"). null when no stream carried a quality.
 */
export function observeTitle(streams, minReleases = 1) {
  if (!Array.isArray(streams)) return null
  let quality = null
  const counts = new Map()
  for (const s of streams) {
    const p = parseTorrentioRecord(s)
    if (!p.quality) continue
    if (quality === null || QUALITY_ORDER[p.quality] > QUALITY_ORDER[quality]) quality = p.quality
    if (QUALITY_ORDER[p.quality] >= QUALITY_ORDER.FHD) for (const f of new Set(p.formats)) counts.set(f, (counts.get(f) ?? 0) + 1)
  }
  const formats = [...counts].filter(([, n]) => n >= minReleases).map(([f]) => f)
  return quality ? { quality, formats: orderedFormats(formats) } : null
}

/**
 * Overwrite an existing entry with a fresh observation (curated or not):
 * observed formats are added, stored ones removed after MISS_LIMIT consecutive misses, quality moves up but is never
 * lowered by a single observation, imax is kept (Torrentio never reports it).
 * No observation (no quality seen) changes nothing. Entries whose formats
 * already match keep their stored order.
 */
export function overwriteEntry(existing, obs, misses = {}, freezeMisses = false) {
  const base = isRecord(existing) ? existing : {}
  const current = Array.isArray(base.formats) ? base.formats.filter((f) => typeof f === "string") : []
  if (!obs) return { entry: base, changed: false, misses }
  const wanted = new Set(obs.formats)
  if (current.includes("imax")) wanted.add("imax")
  // A stored format is dropped only after MISS_LIMIT consecutive observations without it.
  const nextMisses = {}
  const kept = current.filter((f) => {
    if (wanted.has(f)) return true
    if (freezeMisses) { if (misses[f]) nextMisses[f] = misses[f]; return true } // incomplete observation: no verdict on absent formats
    const n = (misses[f] ?? 0) + 1
    if (n >= MISS_LIMIT) return false
    nextMisses[f] = n
    return true
  })
  const formats = [...kept, ...FORMAT_ORDER.concat("imax").filter((f) => wanted.has(f) && !kept.includes(f))]
  const entry = { ...base, formats }
  const cur = base.quality
  if (cur === undefined || cur === null || QUALITY_ORDER[obs.quality] > (QUALITY_ORDER[cur] ?? -1)) entry.quality = obs.quality
  const changed = entry.quality !== base.quality || formats.length !== current.length || formats.some((f, i) => f !== current[i])
  return { entry, changed, previous: { quality: base.quality ?? null, formats: current }, misses: nextMisses }
}

// ---- curated IMAX -----------------------------------------------------------

export const IMAX_SCOPES = ["imax", "imax-enhanced", "disc", "streaming"]
export const IMAX_STALE_DAYS = 730

/** Curated records usable for the merge (valid IMDb id + known scope). */
const usableImax = (curated) => Object.entries(isRecord(curated) ? curated : {}).filter(([id, r]) => IMDB_ID_RE.test(id) && isRecord(r) && IMAX_SCOPES.includes(r.scope))

/** `needs-source` (no source/date), `stale` (verified long ago) or `invalid` (unusable record), per id.
 * With `specs`, also the records that can set no flag: `not-in-snapshot` and `below-fhd`. */
export function curatedImaxReport(curated, now = Date.now(), specs) {
  const out = {}
  const usable = new Set(usableImax(curated).map(([id]) => id))
  for (const [id, r] of Object.entries(isRecord(curated) ? curated : {})) {
    if (!usable.has(id)) out[id] = "invalid"
    else if (!r.source || !r.verifiedAt) out[id] = "needs-source"
    else if (now - Date.parse(r.verifiedAt) > IMAX_STALE_DAYS * 86400000) out[id] = "stale"
    else if (specs && !specs[id]) out[id] = "not-in-snapshot"
    else if (specs && specs[id].quality !== "4K" && specs[id].quality !== "FHD") out[id] = "below-fhd"
  }
  return out
}

/** imax comes only from the curated file: added to curated titles, removed from the rest. true = specs changed. */
export function applyCuratedImax(specs, curated) {
  const want = new Set(usableImax(curated).map(([id]) => id))
  let changed = false
  for (const [id, e] of Object.entries(specs)) {
    const cur = Array.isArray(e.formats) ? e.formats : []
    const should = want.has(id) && (e.quality === "4K" || e.quality === "FHD") // formats are stored for 1080p and better only
    if (cur.includes("imax") === should) continue
    specs[id] = { ...e, formats: should ? [...cur, "imax"] : cur.filter((f) => f !== "imax") }
    changed = true
  }
  return changed
}

// ---- issues -----------------------------------------------------------------

/**
 * Reads ONLY the form field section of an issue-form body and returns the
 * first IMDb id in it. Nothing else of the issue text is used or echoed.
 */
export function parseIssueTitleId(body) {
  if (typeof body !== "string") return null
  const m = body.match(/###[ \t]*IMDb id or link[^\n]*\n+([\s\S]*?)(?=\n###|$)/i)
  if (!m) return null
  const id = m[1].match(/tt\d{7,10}/i)
  return id ? id[0].toLowerCase() : null
}

// ---- queue ------------------------------------------------------------------

export const SETTLED_DAYS = 90 // 4K with HDR or Dolby Vision: nothing important left to find
export const PLAIN_4K_DAYS = 7 // 4K still without HDR; anything below 4K is due every day

/** Whether a title is old enough a check to be looked at again. Never checked is always due. */
export function isDue(entry, checkedOn, now) {
  const last = Date.parse(checkedOn)
  if (!Number.isFinite(last)) return true
  const hdr = entry?.formats?.some((f) => f === "hdr" || f === "hdr10plus" || f === "dv")
  const days = entry?.quality !== "4K" ? 1 : hdr ? SETTLED_DAYS : PLAIN_4K_DAYS
  return now - last >= days * 86400000
}

/**
 * Waiting titles: a recent one can be released any day, so it is due once a day (UTC). One from before last year
 * rarely gets a release any more: once a week, on a weekday picked from its id so they never come due all
 * together; a missed turn is made up the next day. Unknown year: as recent. Never checked: due.
 */
export function isWaitingDue(id, year, checkedOn, now) {
  const last = Date.parse(checkedOn)
  if (!Number.isFinite(last)) return true
  const today = Math.floor(now / 86400000)
  const age = today - Math.floor(last / 86400000)
  if (!year || year >= new Date(now).getUTCFullYear() - 1) return age > 0
  return age > WAITING_OLD_DAYS || (age > 0 && (today + Number(id.slice(2))) % WAITING_OLD_DAYS === 0)
}

export function isExpired(entry, now) {
  const t = Date.parse(entry?.firstSeen)
  return !Number.isFinite(t) || now - t > WAITING_TTL_DAYS * 86400000
}

/**
 * Bot-created entries worth rechecking every run: still below 4K, or added
 * within the last RECENT_WEEKS (new releases keep gaining formats).
 */
export function priorityIds(specs, provenance, now) {
  const ids = []
  for (const [id, p] of Object.entries(provenance)) {
    if (p?.created !== true || !specs[id]) continue
    const added = Date.parse(p.addedAt ?? p.observedAt)
    const recent = Number.isFinite(added) && now - added < RECENT_WEEKS * 7 * 86400000
    if (specs[id].quality !== "4K" || recent) ids.push(id)
  }
  return ids
}

/**
 * Seed entries from the old catalog that still carry a quality-sensitive
 * format and were never rechecked under the strict rule (`provenance.strict`).
 */
export function strictIds(specs, provenance) {
  const out = []
  for (const [id, e] of Object.entries(specs)) {
    if (!IMDB_ID_RE.test(id) || Number(id.slice(2)) >= LEGACY_ID_LIMIT || provenance[id]?.strict) continue
    if (Array.isArray(e?.formats) && e.formats.some((f) => ALLOWED_MERGE_FORMATS.includes(f))) out.push(id)
  }
  return out
}

const byOldestChecked = (checked) => (a, b) => {
  const ca = checked[a] ?? ""
  const cb = checked[b] ?? ""
  return ca < cb ? -1 : ca > cb ? 1 : a < b ? -1 : 1
}

/**
 * Ordered, deduplicated work list: issues, waiting, priority rechecks,
 * discovery, then a refresh slice of the oldest-checked known ids.
 */
export function buildQueue({ issueIds, waitingIds, priorityIds: priority = [], strictIds: strict = [], chartIds = [], discoveryIds, known, checked, skip, caps = CAPS, due = () => true }) {
  const queue = []
  const taken = new Set()
  const push = (ids, via, cap, filter) => {
    let n = 0
    for (const id of ids) {
      if (n >= cap) break
      if (taken.has(id) || skip[id] || !IMDB_ID_RE.test(id) || (filter && !filter(id))) continue
      taken.add(id)
      queue.push({ id, via })
      n += 1
    }
  }
  push(issueIds, "issue", caps.issues)
  // Stable sort without an id tie-break: the home countries' order is kept.
  push([...chartIds].sort((a, b) => (checked[a] ?? "").localeCompare(checked[b] ?? "")), "chart", caps.chart ?? 0)
  push([...waitingIds].sort(byOldestChecked(checked)), "waiting", caps.waiting)
  push([...priority].sort(byOldestChecked(checked)), "priority", caps.priority, due)
  push([...strict].sort(byOldestChecked(checked)), "strict", caps.strict ?? 0)
  push(discoveryIds, "discovery", caps.discovery, (id) => !known.has(id))
  push([...known].sort(byOldestChecked(checked)), "refresh", caps.refresh, due)
  return queue
}

// ---- README counter ---------------------------------------------------------

export const STATS_START = "<!-- stats:start -->"
export const STATS_END = "<!-- stats:end -->"

/** Counter block shown in the README: per quality plus the watch list, movies first, then TV series (`state.series` = ids of series). */
export function statsBlock(specs, state) {
  const isSeries = (id) => !!state?.series?.[id]
  const section = (title, series) => {
    const ids = Object.keys(specs).filter((id) => isSeries(id) === series)
    const n = { "4K": 0, FHD: 0, HD: 0, SD: 0 }
    for (const id of ids) if (specs[id].quality in n) n[specs[id].quality] += 1
    const waiting = Object.keys(state?.waiting ?? {}).filter((id) => isSeries(id) === series).length
    return `### ${title}
- Total: ${ids.length}
- 4K: ${n["4K"]}
- Full HD: ${n.FHD}
- HD: ${n.HD}
- SD: ${n.SD}
- Waiting: ${waiting}`
  }
  return `${STATS_START}
${section("Movies", false)}

${section("TV series", true)}
${STATS_END}`
}

/** Replaces the block between the markers; returns the text unchanged when they are missing. */
export function applyStats(readme, block) {
  const a = readme.indexOf(STATS_START)
  const b = readme.indexOf(STATS_END)
  if (a < 0 || b < a) return readme
  const eol = readme.includes("\r\n") ? "\r\n" : "\n"
  return readme.slice(0, a) + block.replace(/\n/g, eol) + readme.slice(b + STATS_END.length)
}
