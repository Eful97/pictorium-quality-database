// SPDX-License-Identifier: MIT
import test from "node:test"
import assert from "node:assert/strict"
import { applyCuratedImax, curatedImaxReport, overwriteEntry } from "../lib.mjs"
import { claimStatus, collectEvidence, evidenceRecord, gateObservation, nextQuality } from "../evidence.mjs"
import { lookupOffers, offersEvidence } from "../charts.mjs"

const NOW = Date.parse("2026-12-01T00:00:00Z")
const s = (f) => ({ behaviorHints: { filename: f } })

test("collectEvidence: distinct releases only, CAM ignored", () => {
  const ev = collectEvidence([s("A.2160p.WEB-DL.DV"), s("a.2160p.web-dl.dv"), s("B.2160p.BluRay.DV.Atmos"), s("C.2160p.CAM.HDR")])
  assert.deepEqual(ev, { q: { "4K": 2 }, f: { dv: 2, atmos: 1 } })
})

test("claimStatus: one release provisional, two confirmed, fresh JustWatch confirms, stale does not", () => {
  const one = collectEvidence([s("A.2160p.WEB-DL.DV")])
  assert.deepEqual(claimStatus(one, null, NOW), { quality: "provisional", formats: { dv: "provisional" } })
  const two = collectEvidence([s("A.2160p.WEB-DL.DV"), s("B.2160p.BluRay.DV")])
  assert.deepEqual(claimStatus(two, null, NOW), { quality: "confirmed", formats: { dv: "confirmed" } })
  assert.equal(claimStatus(one, { at: "2026-11-20T00:00:00Z", q4k: true, f: ["dv"] }, NOW).quality, "confirmed")
  assert.equal(claimStatus(one, { at: "2026-01-01T00:00:00Z", q4k: true, f: ["dv"] }, NOW).quality, "provisional")
})

test("gateObservation: new unconfirmed 4K falls back, stored claims are kept", () => {
  const ev = collectEvidence([s("A.2160p.WEB-DL.DV"), s("B.1080p.WEB-DL")])
  const obs = { quality: "4K", formats: ["dv"] }
  assert.deepEqual(gateObservation(obs, ev, null, null, NOW), { quality: "FHD", formats: [] })
  assert.deepEqual(gateObservation(obs, ev, null, { quality: "4K", formats: ["dv"] }, NOW), { quality: "4K", formats: ["dv"] }) // no retroactive removal
  assert.equal(gateObservation({ quality: "4K", formats: [] }, collectEvidence([s("A.2160p.WEB-DL")]), null, null, NOW), null) // only one 4K release: waits
})

test("nextQuality: lowered only after 3 consecutive lower observations, reset by a good one", () => {
  let r = nextQuality("4K", "FHD", undefined)
  assert.deepEqual(r, { quality: "4K", qmiss: { to: "FHD", n: 1 } })
  r = nextQuality("4K", "FHD", r.qmiss)
  r = nextQuality("4K", "FHD", r.qmiss)
  assert.deepEqual(r, { quality: "FHD", qmiss: undefined })
  assert.deepEqual(nextQuality("4K", "4K", { to: "FHD", n: 2 }), { quality: "4K", qmiss: undefined })
})

test("offersEvidence: only 4K offers count; HD offer promotes nothing", () => {
  assert.deepEqual(offersEvidence([{ presentationType: "HD", videoTechnology: ["DOLBY_VISION"] }]), { q4k: false, f: [] })
  assert.deepEqual(offersEvidence([{ presentationType: "_4K", videoTechnology: ["DOLBY_VISION", "HDR10"], audioTechnology: ["DOLBY_ATMOS"] }]), { q4k: true, f: ["dv", "hdr", "atmos"] })
})

test("curated IMAX: added to curated, removed from the rest, others untouched, gaps reported", () => {
  const specs = { tt0000001: { quality: "4K", formats: ["dv"] }, tt0000002: { quality: "4K", formats: ["hdr", "imax"] } }
  const curated = { tt0000001: { scope: "imax", source: "x", verifiedAt: "2026-11-01" }, tt0000009: { scope: "bogus" } }
  assert.equal(applyCuratedImax(specs, curated), true)
  assert.deepEqual(specs, { tt0000001: { quality: "4K", formats: ["dv", "imax"] }, tt0000002: { quality: "4K", formats: ["hdr"] } })
  assert.equal(applyCuratedImax(specs, curated), false)
  const noSource = { tt0000001: { scope: "imax" }, tt0000003: { scope: "disc", source: "s", verifiedAt: "2020-01-01" } }
  assert.deepEqual(curatedImaxReport(noSource, NOW), { tt0000001: "needs-source", tt0000003: "stale" })
})

test("evidenceRecord: FHD with concordant releases is confirmed; single 4K release is provisional (q4k)", () => {
  const fhd = collectEvidence([s("A.1080p.WEB-DL.DV"), s("B.1080p.BluRay.DV")])
  assert.deepEqual(evidenceRecord(fhd, claimStatus(fhd, null, NOW), "t"), { at: "t", q: { FHD: 2 }, f: { dv: 2 }, status: "confirmed", p: [] })
  const k = collectEvidence([s("A.2160p.WEB-DL.DV")])
  const r = evidenceRecord(k, claimStatus(k, null, NOW), "t")
  assert.deepEqual([r.status, r.p], ["provisional", ["q4k", "dv"]])
})

test("overwriteEntry with frozen misses: incomplete observation removes nothing and keeps the counters", () => {
  const e = { quality: "4K", formats: ["dv", "hdr"] }
  const r = overwriteEntry(e, { quality: "4K", formats: [] }, { dv: 1 }, true)
  assert.deepEqual(r.entry.formats, ["dv", "hdr"])
  assert.deepEqual(r.misses, { dv: 1 })
  assert.equal(overwriteEntry(e, { quality: "4K", formats: [] }, { dv: 1 }).entry.formats.includes("dv"), false) // not frozen: 2nd miss removes it
})

test("curated IMAX is not added to HD/SD entries", () => {
  const specs = { tt0000001: { quality: "HD", formats: [] }, tt0000002: { quality: "FHD", formats: [] } }
  applyCuratedImax(specs, { tt0000001: { scope: "imax" }, tt0000002: { scope: "imax" } })
  assert.deepEqual(specs, { tt0000001: { quality: "HD", formats: [] }, tt0000002: { quality: "FHD", formats: ["imax"] } })
})

test("curated imax records that can set no flag are reported", () => {
  const r = { scope: "imax", source: "x", verifiedAt: "2026-12-01" }
  const out = curatedImaxReport({ tt0000001: r, tt0000002: r, tt0000003: r }, Date.parse("2026-12-16"), { tt0000002: { quality: "HD" }, tt0000003: { quality: "4K" } })
  assert.deepEqual(out, { tt0000001: "not-in-snapshot", tt0000002: "below-fhd" })
})

test("offersEvidence: plain HDR counts as hdr", () => {
  assert.deepEqual(offersEvidence([{ presentationType: "_4K", videoTechnology: ["HDR"] }]), { q4k: true, f: ["hdr"] })
})

const jwNode = (imdbId, type, video = []) => ({ node: { content: { externalIds: { imdbId } }, offers: [{ presentationType: type, videoTechnology: video, audioTechnology: [] }] } })

test("lookupOffers: matches by IMDb id, merges countries, quotes titles", async () => {
  const bodies = []
  const f = async (_url, init) => {
    const b = JSON.parse(init.body)
    bodies.push(b)
    const us = b.variables.country === "US"
    return new Response(JSON.stringify({ data: {
      t0: { edges: [jwNode("tt9999999", "_4K"), jwNode("tt0000001", us ? "_4K" : "HD", ["HDR"])] },
      t1: { edges: [jwNode("tt9999999", "_4K")] }, // namesake only
    } }))
  }
  const r = await lookupOffers(f, [{ id: "tt0000001", title: 'A "quoted" title' }, { id: "tt0000002", title: "B" }], () => {})
  assert.equal(bodies.length, 3)
  assert.ok(bodies[0].query.includes('searchQuery:"A \\"quoted\\" title"'))
  assert.deepEqual([...r.keys()], ["tt0000001"])
  assert.deepEqual([r.get("tt0000001").q4k, [...r.get("tt0000001").f], [...r.get("tt0000001").c]], [true, ["hdr"], ["US"]])
})

test("lookupOffers: a failed request stops it and drops the incomplete batch", async () => {
  const titles = Array.from({ length: 60 }, (_, i) => ({ id: `tt${String(i).padStart(7, "0")}`, title: `T${i}` }))
  let n = 0
  const f = async () => (++n === 5 ? new Response("x", { status: 429 }) : new Response(JSON.stringify({ data: { t0: { edges: [jwNode("tt0000000", "_4K"), jwNode("tt0000025", "_4K")] } } })))
  assert.deepEqual([...(await lookupOffers(f, titles, () => {})).keys()], ["tt0000000"])
  assert.equal(n, 5)
  assert.equal((await lookupOffers(async () => { throw new Error("down") }, titles, () => {})).size, 0)
  assert.equal((await lookupOffers(f, titles, () => {}, () => true)).size, 0) // out of time: nothing asked
  assert.equal(n, 5)
})
