import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { buildManifest, diffSnapshots, summarize, validateSnapshot } from "../snapshot-tools.mjs"

const A = { tt0000001: { quality: "FHD", formats: ["hdr"] }, tt0000002: { quality: "4K", formats: [] } }

test("identical snapshots: no changes", () => {
  const d = diffSnapshots(A, A)
  assert.equal(d.added.length + d.removed.length + d.upgrades.length + d.downgrades.length + d.formatsAdded.length + d.formatsRemoved.length, 0)
})

test("diff: add/remove/upgrade/downgrade/format changes", () => {
  const B = { tt0000001: { quality: "4K", formats: ["dv"] }, tt0000003: { quality: "HD", formats: [] } }
  const d = diffSnapshots(A, B)
  assert.deepEqual([d.added, d.removed, d.upgrades, d.formatsAdded, d.formatsRemoved], [["tt0000003"], ["tt0000002"], ["tt0000001"], ["tt0000001"], ["tt0000001"]])
  assert.equal(diffSnapshots({ tt0000001: { quality: "4K", formats: [] } }, { tt0000001: { quality: "HD", formats: [] } }).downgrades.length, 1)
})

test("validate: bad quality, format, id, duplicates, malformed", () => {
  assert.deepEqual(validateSnapshot(A), [])
  assert.equal(validateSnapshot({ tt0000001: { quality: "8K", formats: [] } }).length, 1)
  assert.equal(validateSnapshot({ tt0000001: { quality: "4K", formats: ["x"] } }).length, 1)
  assert.equal(validateSnapshot({ bad: { quality: "4K", formats: [] } }).length, 1)
  assert.equal(validateSnapshot({ tt0000001: { quality: "4K", formats: ["dv", "dv"] } }).length, 1)
  assert.equal(validateSnapshot([]).length, 1)
})

test("published snapshot satisfies the contract and manifest is current", () => {
  const raw = fs.readFileSync(new URL("../av-specs.json", import.meta.url), "utf8")
  assert.deepEqual(validateSnapshot(JSON.parse(raw), Buffer.byteLength(raw)), [])
  const m = JSON.parse(fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8"))
  assert.deepEqual(m, buildManifest(raw, m.snapshot))
  assert.equal(m.counts.titles, Object.keys(JSON.parse(raw)).length)
  assert.deepEqual(m.counts, summarize(JSON.parse(raw)))
})

import { buildReport } from "../snapshot-tools.mjs"

test("buildReport works with empty queues and counts evidence/imax gaps", () => {
  const empty = buildReport({}, {}, {}, {})
  assert.equal(empty.titles, 0)
  assert.equal(empty.waiting, 0)
  const r = buildReport(A, { tt0000001: { ev: { status: "confirmed" }, qmiss: { to: "FHD", n: 1 } } }, { waiting: { tt0000009: {} } }, { tt0000001: { scope: "imax" } })
  assert.deepEqual(r.evidence, { confirmed: 1, provisional: 0, unrecorded: 1 })
  assert.equal(r.waiting, 1)
  assert.equal(r.downgradeCounting, 1)
  assert.deepEqual(r.imaxCuratedIssues, { "needs-source": 1 })
})
