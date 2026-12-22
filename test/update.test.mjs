// SPDX-License-Identifier: MIT
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { run } from "../update.mjs"
import { isDue } from "../lib.mjs"

const NOW = Date.parse("2026-12-01T00:00:00Z")

function setup(specs, state = {}, prov = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qdb-"))
  fs.writeFileSync(path.join(dir, "av-specs.json"), JSON.stringify(specs))
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ waiting: {}, checked: {}, skip: {}, expired: {}, ...state }))
  fs.writeFileSync(path.join(dir, "provenance.json"), JSON.stringify(prov))
  return dir
}
const read = (dir, n) => JSON.parse(fs.readFileSync(path.join(dir, n), "utf8"))

/** Routes by URL. `streams[id]` = array | status number; `kind[id]` = movie|series|ambiguous. */
function fakeFetch({ streams = {}, kind = {}, issues = [], discover = [], imdb = {}, year = {}, log = [], jw = {}, fp = [], tv = { seasons: [{ season_number: 1, air_date: "2020-01-01" }] } } = {}) {
  return async (url) => {
    log.push(url)
    const json = (b, status = 200) => new Response(JSON.stringify(b), { status })
    let m
    if (url.includes("apis.justwatch.com")) return json({ data: Object.fromEntries(Object.entries(jw).map(([alias, ids]) => [alias, { edges: ids.map((imdbId) => ({ node: { content: { externalIds: { imdbId } } } })) }])) })
    if (url.includes("fp-crawler")) return json({ charts: url.endsWith("/italy.json") ? [{ entries: fp.map((tmdb) => ({ tmdb })) }] : [] })
    if (url.includes("api.github.com")) return json(issues)
    if (url.includes("/discover/movie")) return json({ results: discover.map((id) => ({ id })) })
    if (url.includes("/discover/tv")) return json({ results: [] })
    if (/\/tv\/\d+\?api_key/.test(url)) return json(tv)
    if ((m = url.match(/\/(?:movie|tv)\/(\d+)\/external_ids/))) return json({ imdb_id: imdb[m[1]] ?? null })
    if ((m = url.match(/\/find\/(tt\d+)/))) {
      const k = kind[m[1]] ?? "movie"
      const rd = year[m[1]] ? { release_date: `${year[m[1]]}-06-01` } : {}
      return json({ movie_results: k === "movie" || k === "ambiguous" ? [rd] : [], tv_results: k === "series" || k === "ambiguous" ? [{ id: 777, first_air_date: "2025-03-30" }] : [] })
    }
    if ((m = url.match(/\/stream\/(?:movie\/|series\/)(tt\d+)(?:%3A(\d+)%3A1)?\.json/))) {
      const s = streams[m[1]] || []
      if (m[2] && m[2] !== "1") return json({ streams: streams[`${m[1]}:${m[2]}`] || [] })
      return typeof s === "number" ? new Response("x", { status: s }) : json({ streams: s })
    }
    throw new Error(`unexpected ${url}`)
  }
}
const base = { env: { TMDB_API_KEY: "k" }, now: NOW, sleep: async () => {}, log: () => {} }

test("no TMDB key: nothing changes, no requests", async () => {
  const dir = setup({ tt1000001: { quality: "4K", formats: [] } })
  const log = []
  const r = await run({ ...base, dir, env: {}, fetchImpl: fakeFetch({ log }) })
  assert.equal(r.reason, "no-tmdb-key")
  assert.equal(log.length, 0)
})

test("discovered 4K title is added with provenance; no-4K title waits", async () => {
  const dir = setup({ tt0000001: { quality: "4K", formats: ["dv"] } }, { checked: { tt0000001: "2026-11-30" } })
  const f = fakeFetch({
    discover: [1, 2],
    imdb: { 1: "tt5000001", 2: "tt5000002" },
    streams: { tt5000001: [{ title: "Film 2160p DV" }], tt5000002: [{ title: "Film CAM" }], tt0000001: [] },
  })
  const r = await run({ ...base, dir, fetchImpl: f })
  assert.equal(r.changed, true)
  const specs = read(dir, "av-specs.json")
  assert.deepEqual(specs.tt5000001, { quality: "4K", formats: ["dv"] })
  assert.equal(specs.tt5000002, undefined)
  assert.equal(read(dir, "provenance.json").tt5000001.created, true)
  assert.ok(read(dir, "state.json").waiting.tt5000002.firstSeen)
})

test("missing.json ids join discovery; known, waiting, expired and invalid ids are ignored", async () => {
  const dir = setup(
    { tt0000001: { quality: "4K", formats: [] } },
    { checked: { tt0000001: "2026-11-30" }, waiting: { tt5000003: { firstSeen: "2026-11-30T00:00:00Z" } }, expired: { tt5000004: "2026-10-01" } },
  )
  fs.writeFileSync(path.join(dir, "missing.json"), JSON.stringify(["tt5000001", "tt0000001", "tt5000003", "tt5000004", "bad", 7]))
  const f = fakeFetch({ streams: { tt5000001: [{ title: "Film 2160p DV" }], tt5000003: [], tt0000001: [] } })
  await run({ ...base, dir, fetchImpl: f })
  assert.deepEqual(read(dir, "av-specs.json").tt5000001, { quality: "4K", formats: ["dv"] })
  assert.equal(read(dir, "provenance.json").tt5000001.via, "discovery")
  assert.equal(read(dir, "av-specs.json").tt5000004, undefined)
})

test("issue flow: results for added, present, not-movie, invalid; curated entry is overwritten", async () => {
  const dir = setup({ tt0000009: { quality: "4K", formats: [] }, tt0000008: { quality: "FHD", formats: ["dv"] } }, {}, { tt0000008: { misses: { dv: 1 } } })
  const issues = [
    { number: 1, body: "### IMDb id or link\n\ntt5000001" },
    { number: 2, body: "### IMDb id or link\n\ntt0000009" },
    { number: 3, body: "### IMDb id or link\n\ntt5000003" },
    { number: 4, body: "### IMDb id or link\n\nnothing" },
    { number: 5, body: "### IMDb id or link\n\ntt0000008" },
    { number: 6, pull_request: {}, body: "### IMDb id or link\n\ntt9999999" },
  ]
  const f = fakeFetch({
    issues, kind: { tt5000003: "ambiguous" },
    streams: { tt5000001: [{ title: "X 2160p" }], tt0000008: [{ title: "X 2160p HDR10+" }] },
  })
  await run({ ...base, dir, env: { ...base.env, GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r" }, fetchImpl: f })
  const results = Object.fromEntries(read(dir, "issue-results.json").map((r) => [r.number, r.outcome]))
  assert.deepEqual(results, { 1: "added", 2: "present", 3: "not-movie", 4: "invalid", 5: "updated" })
  const specs = read(dir, "av-specs.json")
  assert.equal(specs.tt0000008.quality, "4K")
  assert.deepEqual(specs.tt0000008.formats, ["hdr10plus"])
  assert.deepEqual(read(dir, "provenance.json").tt0000008.previous, { quality: "FHD", formats: ["dv"] })
  assert.equal(read(dir, "state.json").skip.tt5000003, "ambiguous")
})

test("429 stops the run, keeps earlier progress, leaves the rest of the issues open", async () => {
  const dir = setup({})
  const issues = [
    { number: 1, body: "### IMDb id or link\n\ntt5000001" },
    { number: 2, body: "### IMDb id or link\n\ntt5000002" },
  ]
  const f = fakeFetch({ issues, streams: { tt5000001: [{ title: "X 2160p" }], tt5000002: 429 } })
  const r = await run({ ...base, dir, env: { ...base.env, GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r" }, fetchImpl: f })
  assert.equal(r.stopped, 429)
  assert.deepEqual(read(dir, "issue-results.json").map((x) => x.number), [1])
  assert.ok(read(dir, "av-specs.json").tt5000001)
})

test("429 is waited out and the same title is asked again", async () => {
  const dir = setup({})
  const issues = [{ number: 1, body: "### IMDb id or link\n\ntt5000001" }]
  const f = fakeFetch({ issues, streams: { tt5000001: [{ title: "X 2160p" }] } })
  let blocked = false
  const once = async (url, init) => {
    if (!url.includes("/stream/") || blocked) return f(url, init)
    blocked = true
    return new Response("x", { status: 429 })
  }
  const waits = []
  const r = await run({ ...base, dir, env: { ...base.env, GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r" }, fetchImpl: once, sleep: async (ms) => { waits.push(ms) } })
  assert.equal(r.stopped, null)
  assert.ok(waits.includes(180000))
  assert.ok(read(dir, "av-specs.json").tt5000001)
})

test("dry-run: at most 3 queue items, nothing written", async () => {
  const specs = Object.fromEntries(["tt0000001", "tt0000002", "tt0000003", "tt0000004", "tt0000005"].map((id) => [id, { quality: "4K", formats: [] }]))
  const dir = setup(specs)
  const log = []
  const before = fs.readFileSync(path.join(dir, "av-specs.json"), "utf8")
  const r = await run({ ...base, dir, dryRun: true, fetchImpl: fakeFetch({ log, streams: { tt0000001: [{ title: "X 2160p HDR10+" }] } }) })
  assert.equal(r.requests, 3)
  assert.equal(fs.readFileSync(path.join(dir, "av-specs.json"), "utf8"), before)
  assert.equal(fs.existsSync(path.join(dir, "issue-results.json")), false)
  assert.equal(log.filter((u) => u.includes("/stream/")).length, 3)
})

test("expired waiting titles are dropped and not rediscovered", async () => {
  const dir = setup({}, { waiting: { tt5000002: { firstSeen: "2026-09-01T00:00:00Z" } } })
  const f = fakeFetch({ discover: [2], imdb: { 2: "tt5000002" }, streams: { tt5000002: [{ title: "Film CAM" }] } })
  await run({ ...base, dir, fetchImpl: f })
  const st = read(dir, "state.json")
  assert.equal(st.waiting.tt5000002, undefined)
  assert.ok(st.expired.tt5000002)
})

test("classic film (< 1990): single-release dv/atmos is dropped, 2 concordant releases are kept; strict mark set", async () => {
  const dir = setup({
    tt0021749: { quality: "4K", formats: ["dv", "hdr", "atmos"] },
    tt0021750: { quality: "4K", formats: ["dv", "hdr"] },
  }, {}, { tt0021749: { misses: { dv: 1, atmos: 1 } }, tt0021750: { misses: { hdr: 1 } } }) // second consecutive miss
  const f = fakeFetch({
    year: { tt0021749: 1931, tt0021750: 1932 },
    streams: {
      tt0021749: [{ title: "A 2160p DV HDR" }, { title: "B 2160p HDR" }, { title: "C 1080p Atmos" }],
      tt0021750: [{ title: "A 2160p DV" }, { title: "B 2160p DV" }],
    },
  })
  await run({ ...base, dir, fetchImpl: f })
  const specs = read(dir, "av-specs.json")
  assert.deepEqual(specs.tt0021749.formats, ["hdr"]) // hdr x2; dv and atmos x1
  assert.deepEqual(specs.tt0021750.formats, ["dv"])
  const prov = read(dir, "provenance.json")
  assert.equal(prov.tt0021749.strict, true)
  assert.deepEqual(prov.tt0021749.previous.formats, ["dv", "hdr", "atmos"])
})

test("modern film keeps the single-release rule and is marked strict-checked", async () => {
  const dir = setup({ tt1000001: { quality: "4K", formats: [] }, tt0000004: { quality: "4K", formats: ["dv"] } })
  const f = fakeFetch({ year: { tt1000001: 2021 }, streams: { tt1000001: [{ title: "A 2160p DV" }] } })
  await run({ ...base, dir, fetchImpl: f })
  assert.deepEqual(read(dir, "av-specs.json").tt1000001.formats, ["dv"])
  assert.equal(read(dir, "provenance.json").tt1000001.strict, undefined) // only old ids carry the mark
})

test("new classic title is admitted without an unconfirmed format", async () => {
  const dir = setup({})
  const f = fakeFetch({
    discover: [1], imdb: { 1: "tt5000009" }, year: { tt5000009: 1955 },
    streams: { tt5000009: [{ title: "A 2160p DV" }] },
  })
  await run({ ...base, dir, fetchImpl: f })
  assert.deepEqual(read(dir, "av-specs.json").tt5000009, { quality: "4K", formats: [] })
})


test("plain 1080p title is admitted; catalog cursor advances; files are one line per title", async () => {
  const dir = setup({ tt0000001: { quality: "4K", formats: [] } }, { checked: { tt0000001: "2026-11-30" }, cursor: 7 })
  const f = fakeFetch({ discover: [1], imdb: { 1: "tt5000001" }, streams: { tt5000001: [{ title: "Film 1080p BluRay" }], tt0000001: [] } })
  await run({ ...base, dir, fetchImpl: f })
  assert.deepEqual(read(dir, "av-specs.json").tt5000001, { quality: "FHD", formats: [] })
  assert.equal(read(dir, "state.json").cursor, 17)
  const lines = fs.readFileSync(path.join(dir, "av-specs.json"), "utf8").trim().split("\n")
  assert.equal(lines.length, 4) // { + 2 titles + }
  assert.match(lines[1], /^"tt\d+":\{.*\},$/)
})

test("a run that changes data refreshes the README counter", async () => {
  const dir = setup({ tt0000001: { quality: "4K", formats: [] } }, { checked: { tt0000001: "2026-11-30" } })
  fs.writeFileSync(path.join(dir, "README.md"), ["# x", "<!-- stats:start -->", "old", "<!-- stats:end -->", ""].join("\n"))
  const f = fakeFetch({ discover: [1], imdb: { 1: "tt5000001" }, streams: { tt5000001: [{ title: "Film 1080p" }], tt0000001: [] } })
  await run({ ...base, dir, fetchImpl: f })
  const readme = fs.readFileSync(path.join(dir, "README.md"), "utf8")
  assert.match(readme, /- 4K: 1/)
  assert.match(readme, /- Full HD: 1/)
  assert.doesNotMatch(readme, /old/)
})

test("series: queried via S01E01 and added; old series skip is lifted", async () => {
  const dir = setup({}, { skip: { tt5000004: "series" } })
  const log = []
  const issues = [{ number: 1, body: "### IMDb id or link\n\ntt5000004" }]
  const f = fakeFetch({ issues, kind: { tt5000004: "series" }, streams: { tt5000004: [{ title: "Show S01E01 2160p HDR" }] }, log })
  await run({ ...base, dir, env: { ...base.env, GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r" }, fetchImpl: f })
  assert.ok(log.some((u) => u.includes("/stream/series/tt5000004%3A1%3A1.json")))
  assert.deepEqual(read(dir, "av-specs.json").tt5000004, { quality: "4K", formats: ["hdr"] })
  assert.equal(read(dir, "state.json").skip.tt5000004, undefined)
})

test("series: only S01E01 is requested, even without a real release", async () => {
  const dir = setup({})
  const log = []
  const issues = [{ number: 1, body: "### IMDb id or link\n\ntt5000004" }]
  const f = fakeFetch({ issues, kind: { tt5000004: "series" }, streams: { tt5000004: [{ title: "Show CAM" }] }, log })
  await run({ ...base, dir, env: { ...base.env, GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r" }, fetchImpl: f })
  assert.equal(log.filter((u) => u.includes("/stream/")).length, 1)
  assert.ok(read(dir, "state.json").waiting.tt5000004)
})

test("series: latest aired season premiere is also sampled; best release wins across samples", async () => {
  const dir = setup({})
  const log = []
  const issues = [{ number: 1, body: "### IMDb id or link\n\ntt5000004" }]
  const tv = { seasons: [{ season_number: 1, air_date: "2020-01-01" }, { season_number: 3, air_date: "2025-01-01" }, { season_number: 4, air_date: "2030-01-01" }] }
  const f = fakeFetch({ issues, tv, kind: { tt5000004: "series" }, log, streams: { tt5000004: [{ title: "Show S01E01 1080p" }], "tt5000004:3": [{ title: "Show S03E01 2160p DV" }] } })
  await run({ ...base, dir, env: { ...base.env, GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r" }, fetchImpl: f })
  const calls = log.filter((u) => u.includes("/stream/"))
  assert.equal(calls.length, 2)
  assert.ok(calls[1].includes("tt5000004%3A3%3A1"))
  assert.deepEqual(read(dir, "av-specs.json").tt5000004, { quality: "4K", formats: ["dv"] })
})

test("series: a failing second sample does not discard S01E01 (title checked, counter set, budget counted)", async () => {
  for (const mode of ["tv404", "stream500"]) {
    const dir = setup({})
    const log = []
    const issues = [{ number: 1, body: "### IMDb id or link\n\ntt5000004" }]
    const tv = { seasons: [{ season_number: 1, air_date: "2020-01-01" }, { season_number: 3, air_date: "2025-01-01" }] }
    const inner = fakeFetch({ issues, tv, kind: { tt5000004: "series" }, log, streams: { tt5000004: [{ title: "Show S01E01 1080p" }] } })
    const f = async (url, init) => {
      if (mode === "tv404" && /\/tv\/\d+\?api_key/.test(url)) return new Response("x", { status: 404 })
      if (mode === "stream500" && url.includes("tt5000004%3A3%3A1")) return new Response("x", { status: 500 })
      return inner(url, init)
    }
    const r = await run({ ...base, dir, env: { ...base.env, GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r" }, fetchImpl: f })
    assert.deepEqual(read(dir, "av-specs.json").tt5000004, { quality: "FHD", formats: [] }, mode)
    assert.ok(read(dir, "state.json").checked.tt5000004, mode)
    assert.equal(r.metrics.secondSampleFailed, 1, mode)
    assert.equal(read(dir, "provenance.json").tt5000004.s2fail, "2026-12-01")
  }
})

test("series: a block on the second sample saves S01E01, then stops the run", async () => {
  const dir = setup({})
  const issues = [4, 6].map((n) => ({ number: n, body: `### IMDb id or link\n\ntt500000${n}` }))
  const tv = { seasons: [{ season_number: 3, air_date: "2025-01-01" }] }
  const inner = fakeFetch({ issues, tv, kind: { tt5000004: "series" }, streams: { tt5000004: [{ title: "Show S01E01 1080p" }] } })
  const f = async (url, init) => (url.includes("tt5000004%3A3%3A1") ? new Response("x", { status: 403 }) : inner(url, init))
  const r = await run({ ...base, dir, env: { ...base.env, GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r" }, fetchImpl: f })
  assert.equal(r.stopped, 403)
  assert.equal(read(dir, "av-specs.json").tt5000004.quality, "FHD")
  assert.equal(read(dir, "state.json").checked.tt5000006, undefined)
})

test("time budget: keeps progress, leaves the rest, records the run and new claims", async () => {
  const dir = setup({})
  let t = 0
  const issues = [1, 2, 3].map((n) => ({ number: n, body: `### IMDb id or link\n\ntt500000${n}` }))
  const streams = { tt5000001: [{ title: "X 2160p" }], tt5000002: [{ title: "X 2160p" }], tt5000003: [{ title: "X 2160p" }] }
  const r = await run({ ...base, dir, clock: () => t, sleep: async () => { t += 60000 }, env: { ...base.env, TIME_BUDGET_MIN: "1", GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r" }, fetchImpl: fakeFetch({ issues, streams }) })
  assert.equal(r.stopped, null)
  assert.equal(Object.keys(read(dir, "av-specs.json")).length, 1)
  const [last] = read(dir, "state.json").runs
  assert.equal(last.outOfTime, true)
  assert.deepEqual(last.newClaims, { confirmed: 0, provisional: 1 })
})

test("MEDIA=tv discovers only series, MEDIA=movie only movies", async () => {
  for (const [media, absent] of [["tv", "/discover/movie"], ["movie", "/discover/tv"]]) {
    const dir = setup({})
    const log = []
    await run({ ...base, dir, env: { ...base.env, MEDIA: media }, fetchImpl: fakeFetch({ log }) })
    assert.ok(log.some((u) => u.includes(`/discover/${media}`)))
    assert.ok(!log.some((u) => u.includes(absent)), `${media} run must not call ${absent}`)
  }
})

test("MEDIA=movie leaves a series issue untouched and remembers it as a series", async () => {
  const dir = setup({})
  const issues = [{ number: 1, body: "### IMDb id or link\n\ntt5000005" }]
  const f = fakeFetch({ issues, kind: { tt5000005: "series" }, streams: { tt5000005: [{ title: "Show 2160p" }] } })
  await run({ ...base, dir, env: { ...base.env, MEDIA: "movie", GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r" }, fetchImpl: f })
  assert.deepEqual(read(dir, "issue-results.json"), [])
  assert.equal(read(dir, "av-specs.json").tt5000005, undefined)
  assert.equal(read(dir, "state.json").series.tt5000005, 1)
})

test("MAX_REQUESTS stops the run after n titles", async () => {
  const dir = setup({}, {}, {})
  const issues = [1, 2, 3].map((n) => ({ number: n, body: `### IMDb id or link\n\ntt500000${n}` }))
  const streams = { tt5000001: [{ title: "X 2160p" }], tt5000002: [{ title: "X 2160p" }], tt5000003: [{ title: "X 2160p" }] }
  const r = await run({ ...base, dir, env: { ...base.env, MAX_REQUESTS: "2", GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r" }, fetchImpl: fakeFetch({ issues, streams }) })
  assert.equal(r.requests, 2)
})

test("catalog cursor stays on a page with titles the run did not reach", async () => {
  const dir = setup({}, { cursor: 7 })
  const f = fakeFetch({ discover: [1, 2], imdb: { 1: "tt5000001", 2: "tt5000002" }, streams: { tt5000001: [{ title: "Film 1080p" }], tt5000002: [{ title: "Film 1080p" }] } })
  await run({ ...base, dir, env: { ...base.env, MAX_REQUESTS: "1" }, fetchImpl: f })
  assert.equal(read(dir, "state.json").cursor, 7)
  await run({ ...base, dir, fetchImpl: f })
  assert.equal(read(dir, "state.json").cursor, 17)
})

test("CHARTS_ONLY: no discovery; outside the charts only titles below 4K are rechecked", async () => {
  const dir = setup({ tt6000001: { quality: "FHD", formats: [] }, tt6000002: { quality: "4K", formats: [] } })
  const log = []
  const f = fakeFetch({ log, jw: { movie0: ["tt6000003"] }, streams: {} })
  await run({ ...base, dir, env: { ...base.env, MEDIA: "movie", CHARTS_ONLY: "1" }, fetchImpl: f })
  assert.ok(!log.some((u) => u.includes("/discover/")))
  assert.ok(log.some((u) => u.includes("/stream/movie/tt6000001")))
  assert.ok(log.some((u) => u.includes("/stream/movie/tt6000003")))
  assert.ok(!log.some((u) => u.includes("tt6000002")))
})

test("isDue: 4K with HDR waits 90 days, plain 4K a week, lower quality a day", () => {
  const due = (quality, formats, checkedOn) => isDue({ quality, formats }, checkedOn, Date.parse("2026-12-01T12:00:00Z"))
  assert.equal(due("4K", ["dv"], "2026-10-01"), false)
  assert.equal(due("4K", ["dv"], "2026-09-01"), true)
  assert.equal(due("4K", ["atmos"], "2026-11-23"), true)
  assert.equal(due("4K", [], "2026-11-30"), false)
  assert.equal(due("FHD", [], "2026-11-30"), true)
  assert.equal(due("FHD", [], "2026-12-01"), false)
  assert.equal(due("4K", ["dv"], undefined), true)
})

test("charts: known and new titles are checked, wrong type, checked today and fresh 4K are not", async () => {
  const dir = setup(
    { tt6000001: { quality: "FHD", formats: [] }, tt6000002: { quality: "FHD", formats: [] }, tt6000003: { quality: "4K", formats: [] } },
    { checked: { tt6000001: "2026-11-30", tt6000002: "2026-12-01", tt6000003: "2026-11-30" } },
  )
  const log = []
  const f = fakeFetch({
    log, jw: { movie0: ["tt6000001", "tt6000002", "tt6000003"] }, imdb: { 5: "tt6000005", 6: "tt6000006" },
    fp: [{ id: 5, media_type: "movie" }, { id: 6, media_type: "tv" }],
    streams: { tt6000001: [{ title: "Film 2160p" }], tt6000005: [{ title: "Film 1080p" }] },
  })
  await run({ ...base, dir, env: { ...base.env, MEDIA: "movie" }, fetchImpl: f })
  const specs = read(dir, "av-specs.json")
  assert.equal(specs.tt6000001.quality, "4K")
  assert.equal(specs.tt6000005.quality, "FHD")
  assert.equal(read(dir, "provenance.json").tt6000005.via, "chart")
  assert.ok(!log.some((u) => u.includes("/tv/6/external_ids")))
  assert.ok(!log.some((u) => u.includes("/find/tt6000006")))
})

test("evidence is recorded in shadow mode, snapshot unchanged by the rule; mapping cached", async () => {
  const dir = setup({})
  const issues = [{ number: 1, body: "### IMDb id or link\n\ntt5000010" }]
  const env = { ...base.env, GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r" }
  const log1 = []
  await run({ ...base, dir, env, fetchImpl: fakeFetch({ issues, year: { tt5000010: 2020 }, streams: { tt5000010: [{ title: "Film 1080p DV" }] }, log: log1 }) })
  assert.deepEqual(read(dir, "av-specs.json").tt5000010, { quality: "FHD", formats: ["dv"] })
  const ev = read(dir, "provenance.json").tt5000010.ev
  assert.deepEqual([ev.q, ev.f, ev.status], [{ FHD: 1 }, { dv: 1 }, "provisional"])
  assert.equal(read(dir, "state.json").map.tt5000010, "m2020@2612")
  assert.ok(log1.some((u) => u.includes("/find/")))
  // Recent JustWatch record: no title lookup, so any /find would be the mapping one.
  const prov = read(dir, "provenance.json")
  prov.tt5000010.jw = { at: new Date(NOW).toISOString(), q4k: false, f: [], c: [] }
  fs.writeFileSync(path.join(dir, "provenance.json"), JSON.stringify(prov))
  const log2 = []
  await run({ ...base, dir, env, fetchImpl: fakeFetch({ issues, year: { tt5000010: 2020 }, streams: { tt5000010: [{ title: "Film 1080p DV" }] }, log: log2 }) })
  assert.ok(!log2.some((u) => u.includes("/find/")), "mapping reused")
  assert.ok(log2.some((u) => u.includes("/stream/")))
})

test("ENFORCE_EVIDENCE=1: a single 4K release does not create a 4K badge", async () => {
  const dir = setup({})
  const issues = [{ number: 1, body: "### IMDb id or link\n\ntt5000011" }]
  const env = { ...base.env, GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r", ENFORCE_EVIDENCE: "1" }
  await run({ ...base, dir, env, fetchImpl: fakeFetch({ issues, streams: { tt5000011: [{ title: "Film 2160p DV" }] } }) })
  assert.equal(read(dir, "av-specs.json").tt5000011, undefined)
  assert.ok(read(dir, "state.json").waiting.tt5000011)
})

test("mapping cache: unknown year is never trusted, stale and changed mappings are refreshed", async () => {
  const issues = [{ number: 1, body: "### IMDb id or link\n\ntt5000012" }]
  const env = { ...base.env, GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r" }
  const streams = { tt5000012: [{ title: "Film 1080p" }] }
  const finds = async (state, opts) => {
    const dir = setup({}, { map: state })
    const log = []
    await run({ ...base, dir, env, fetchImpl: fakeFetch({ issues, streams, log, ...opts }) })
    return { n: log.filter((u) => u.includes("/find/")).length, map: read(dir, "state.json").map.tt5000012 }
  }
  assert.deepEqual(await finds({ tt5000012: "m@2612" }, { year: { tt5000012: 2019 } }), { n: 1, map: "m2019@2612" }) // year was unknown, now known
  assert.deepEqual(await finds({ tt5000012: "m0" }, { year: { tt5000012: 2019 } }), { n: 1, map: "m2019@2612" }) // legacy m0
  assert.deepEqual(await finds({ tt5000012: "m2019@2605" }, { year: { tt5000012: 2019 } }), { n: 1, map: "m2019@2612" }) // stale (> 6 months)
  assert.deepEqual(await finds({ tt5000012: "m2019@2610" }, { year: { tt5000012: 2019 } }), { n: 0, map: "m2019@2610" }) // fresh: no /find
  const changed = await finds({ tt5000012: "m2019@2605" }, { kind: { tt5000012: "series" }, year: { tt5000012: 2019 } }) // TMDB now says series
  assert.match(changed.map, /^s2025:777@2612$/)
})

test("imax-curated.json: unreadable file stops the run before writing; missing file only warns", async () => {
  const dir = setup({ tt5000020: { quality: "4K", formats: ["imax"] } })
  const issues = [{ number: 1, body: "### IMDb id or link\n\ntt5000021" }]
  const env = { ...base.env, GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r" }
  const f = () => fakeFetch({ issues, streams: { tt5000021: [{ title: "Film 1080p" }] } })
  const logs = []
  await run({ ...base, dir, env, fetchImpl: f(), log: (m) => logs.push(m) })
  assert.ok(logs.some((m) => m.includes("imax-curated.json missing")))
  assert.deepEqual(read(dir, "av-specs.json").tt5000020.formats, ["imax"]) // untouched
  fs.writeFileSync(path.join(dir, "imax-curated.json"), "{ not json")
  await assert.rejects(run({ ...base, dir, env, fetchImpl: f() }), /imax-curated.json unreadable/)
})

test("time budget: a pause that would pass the deadline is not waited out", async () => {
  const dir = setup({})
  const waits = []
  const issues = [{ number: 1, body: "### IMDb id or link\n\ntt5000001" }]
  const r = await run({ ...base, dir, clock: () => 0, sleep: async (ms) => { waits.push(ms) }, env: { ...base.env, TIME_BUDGET_MIN: "1", GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r" }, fetchImpl: fakeFetch({ issues, streams: { tt5000001: 429 } }) })
  assert.equal(r.stopped, 429)
  assert.deepEqual(waits, [])
})

test("waiting-only run skips an old title already checked, not a recent one due today", async () => {
  const day = (n) => new Date(NOW - n * 86400000).toISOString().slice(0, 10)
  const old = new Date(NOW).getUTCFullYear() - 5
  const recent = new Date(NOW).getUTCFullYear()
  const firstSeen = new Date(NOW - 20 * 86400000).toISOString()
  const dir = setup({}, {
    waiting: { tt5000021: { firstSeen }, tt5000022: { firstSeen }, tt5000023: { firstSeen } },
    checked: { tt5000021: day(0), tt5000022: day(8), tt5000023: day(1) },
    map: { tt5000021: `m${old}@2612`, tt5000022: `m${old}@2612`, tt5000023: `m${recent}@2612` },
  })
  const log = []
  await run({ ...base, dir, env: { ...base.env, WAITING_ONLY: "1" }, fetchImpl: fakeFetch({ log }) })
  const asked = log.filter((u) => u.includes("/stream/")).map((u) => u.match(/tt\d+/)[0]).sort()
  assert.deepEqual(asked, ["tt5000022", "tt5000023"])
  assert.ok(read(dir, "state.json").waiting.tt5000021) // still waiting, only not asked today
})

test("bulk JustWatch lookup: confirms a single 4K release, puts a waiting title with a 4K offer first, survives a block", async () => {
  const firstSeen = new Date(NOW - 86400000).toISOString()
  const state = { waiting: { tt5000031: { firstSeen }, tt5000032: { firstSeen } }, map: { tt5000031: "m2026@2612", tt5000032: "m2026@2612" } }
  const env = { ...base.env, WAITING_ONLY: "1" }
  const go = async (jwStatus) => {
    const dir = setup({}, state)
    const log = []
    const inner = fakeFetch({ log, streams: { tt5000032: [{ title: "Film 2160p" }] } })
    const f = async (url, init) => {
      const m = url.match(/\/find\/(tt\d+)/)
      if (m) return new Response(JSON.stringify({ movie_results: [{ title: `Film ${m[1]}`, release_date: "2026-06-01" }], tv_results: [] }))
      if (!url.includes("apis.justwatch.com")) return inner(url, init)
      const alias = [...JSON.parse(init.body).query.matchAll(/(t\d+):popularTitles\([^)]*?searchQuery:"Film (tt\d+)"/g)].find((x) => x[2] === "tt5000032")[1]
      return new Response(JSON.stringify({ data: { [alias]: { edges: [{ node: { content: { externalIds: { imdbId: "tt5000032" } }, offers: [{ presentationType: "_4K" }] } }] } } }), { status: jwStatus })
    }
    await run({ ...base, dir, env, fetchImpl: f })
    return { asked: log.filter((u) => u.includes("/stream/")).map((u) => u.match(/tt\d+/)[0]), prov: read(dir, "provenance.json").tt5000032, specs: read(dir, "av-specs.json") }
  }
  const ok = await go(200)
  assert.deepEqual(ok.asked, ["tt5000032", "tt5000031"])
  assert.equal(ok.prov.ev.status, "confirmed")
  assert.equal(ok.prov.jw.q4k, true)
  const blocked = await go(429)
  assert.deepEqual(blocked.asked, ["tt5000031", "tt5000032"])
  assert.equal(blocked.specs.tt5000032.quality, "4K")
  assert.equal(blocked.prov.ev.status, "provisional")
})
