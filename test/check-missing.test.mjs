// SPDX-License-Identifier: MIT
import test from "node:test"
import assert from "node:assert/strict"
import { findMissing, findOverdue, renderReport, trackedIds } from "../check-missing.mjs"

const NOW = Date.parse("2026-11-28T00:00:00Z")

test("trackedIds covers specs, waiting, expired, skip", () => {
  const t = trackedIds({ tt1111111: {} }, { waiting: { tt2222222: {} }, expired: { tt3333333: "x" }, skip: { tt4444444: 1 } })
  assert.deepEqual([...t].sort(), ["tt1111111", "tt2222222", "tt3333333", "tt4444444"])
})

test("findMissing drops tracked, ignored, invalid and duplicate ids", () => {
  const out = findMissing(["tt1111111", "tt5555555", "tt5555555", "tt6666666", "bad"], new Set(["tt1111111"]), { tt6666666: "n/a" })
  assert.deepEqual(out, ["tt5555555"])
})

test("findOverdue: never-checked and >12 weeks, oldest first, ignore respected", () => {
  const specs = { tt1111111: {}, tt2222222: {}, tt3333333: {}, tt4444444: {} }
  const checked = { tt1111111: "2026-11-20", tt2222222: "2026-01-01", tt4444444: "2026-02-01" }
  const out = findOverdue(specs, checked, { tt4444444: "x" }, NOW)
  assert.deepEqual(out.map((o) => o.id), ["tt3333333", "tt2222222"])
})

test("renderReport: all clear vs findings", () => {
  assert.match(renderReport({ date: "2026-11-28", missing: [], overdue: [], failed: 0, total: 60 }), /Tutto coperto/)
  const r = renderReport({ date: "2026-11-28", missing: [{ id: "tt5555555", title: "Film", year: "2026" }], overdue: [{ id: "tt2222222", checked: null }], failed: 1, total: 60 })
  assert.match(r, /60 film popolari recenti controllati su TMDB/)
  assert.match(r, /1 film popolari non tracciati/)
  assert.match(r, /1 film non controllati da più di 12 settimane/)
  const s = renderReport({ date: "2026-11-28", kind: "tv", missing: [{ id: "tt6666666", title: "Show", year: "2025" }], overdue: [{ id: "tt3333333", checked: null }], failed: 0, total: 60 })
  assert.match(s, /60 serie popolari recenti controllate su TMDB/)
  assert.match(s, /1 serie popolari non tracciate/)
  assert.match(s, /1 serie non controllate da più di 12 settimane/)
  assert.match(r, /mai controllato/)
  assert.match(r, /Non risolti su TMDB: 1/)
})

import { enqueueMissing, interleave, requeueExpired } from "../check-missing.mjs"

test("enqueueMissing: waiting list, cap, no duplicates, respects expired/skip", () => {
  const state = { waiting: { tt0000001: { firstSeen: "x" } }, expired: { tt0000002: "d" }, skip: { tt0000003: "movie" } }
  const added = enqueueMissing(state, ["tt0000001", "tt0000002", "tt0000003", "tt0000004", "tt0000005", "tt0000006"], "2026-12-15T00:00:00Z", 2)
  assert.deepEqual(added, ["tt0000004", "tt0000005"])
  assert.deepEqual(state.waiting.tt0000004, { firstSeen: "2026-12-15T00:00:00Z", via: "missing" })
  assert.equal(state.waiting.tt0000006, undefined)
  assert.deepEqual(state.waiting.tt0000001, { firstSeen: "x" })
})

test("interleave: movies and series alternate, so the cap serves both", () => {
  assert.deepEqual(interleave(["m1", "m2", "m3"], ["s1"]), ["m1", "s1", "m2", "m3"])
  assert.deepEqual(enqueueMissing({}, interleave(["m1", "m2", "m3"], ["s1", "s2"]), "t", 4), ["m1", "s1", "m2", "s2"])
})

test("requeueExpired: only long-expired popular ids, within the cap", () => {
  const state = { waiting: {}, expired: { tt0000001: "2026-10-01", tt0000002: "2026-12-10", tt0000003: "2026-10-01" } }
  assert.deepEqual(requeueExpired(state, ["tt0000001", "tt0000002", "tt0000009", "tt0000003"], "2026-12-15T00:00:00Z", 1), ["tt0000001"])
  assert.deepEqual(Object.keys(state.expired), ["tt0000002", "tt0000003"])
  assert.ok(state.waiting.tt0000001)
})

test("requeueExpired: ignored titles stay expired", () => {
  const state = { waiting: {}, expired: { tt0000001: "2026-10-01" } }
  assert.deepEqual(requeueExpired(state, ["tt0000001"], "2026-12-15T00:00:00Z", 5, { tt0000001: "n/a" }), [])
  assert.ok(state.expired.tt0000001)
})
