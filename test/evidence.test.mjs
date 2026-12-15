import test from "node:test"
import assert from "node:assert/strict"
import { applyCuratedImax, curatedImaxReport } from "../lib.mjs"
import { claimStatus, collectEvidence, gateObservation, nextQuality } from "../evidence.mjs"
import { offersEvidence } from "../charts.mjs"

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
