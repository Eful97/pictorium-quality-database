# Pictorium Quality Database

A free, open database of video and audio quality for movies: **4K / Full HD / HD**, plus **Dolby Vision, HDR, HDR10+, Dolby Atmos and IMAX** flags. It feeds the quality badges of [Pictorium](https://github.com/Eful97/Pictorium), and anyone can use it (see [license](#license-and-attribution)).

## Titles now

<!-- stats:start -->
### Movies
- Total: 11366
- 4K: 6312
- Full HD: 4984
- HD: 32
- SD: 38
- Waiting: 165

### TV series
- Total: 5162
- 4K: 1511
- Full HD: 3248
- HD: 252
- SD: 151
- Waiting: 486
<!-- stats:end -->

*Waiting* = titles with no real release yet (only cinema recordings, or nothing), checked again later. The numbers update with every run that changes data.

## Use it

One JSON file, keyed by IMDb id:

```
https://raw.githubusercontent.com/Eful97/pictorium-quality-database/main/av-specs.json
```

```json
{ "tt15239678": { "quality": "4K", "formats": ["dv", "atmos", "hdr"] } }
```

- `quality`: `4K`, `FHD`, `HD` or `SD`
- `formats`: any of `dv`, `hdr`, `hdr10plus`, `atmos`, `imax`

It says "this title exists in that quality somewhere", not what one particular stream delivers. Formats are only stored for 1080p and 4K releases.

## License and attribution

The original compilation, schema and documentation are under [CC BY 4.0](LICENSE-DATA); the source code is under the [MIT License](LICENSE-CODE). Third-party data and labels remain subject to their source terms and are **not relicensed** here: see [NOTICE](NOTICE) and [DATA_SOURCES.md](DATA_SOURCES.md). If you use this database commercially, verify the source terms or get any required permission.

Suggested credit:

> Data from [Pictorium Quality Database](https://github.com/Eful97/pictorium-quality-database), CC BY 4.0. Quality and format flags are inferred from declared release labels and other documented sources; they are not official specifications.

If you changed the data, say so.

## Evidence, shadow mode and enforce

Every checked title gets a compact `ev` record in `provenance.json`: distinct releases per quality and per format (names are not stored) and a status, `confirmed` or `provisional`. Confirmed means at least 2 distinct 4K releases (2 per format), or fresh JustWatch offers that agree (4K offers only, valid 90 days, countries and platforms recorded in `jw`; best effort on an unofficial endpoint, never fatal).

By default this is **shadow mode**: it only records, the snapshot is unchanged. With `ENFORCE_EVIDENCE=1` a NEW 4K upgrade or NEW format needs confirmation (a title with a single unconfirmed 4K release falls back to its best lower quality, or waits), and a stored quality is lowered only after 3 consecutive lower observations (`qmiss`, reason `downgrade` in `previous`). Stored badges are never removed by the confirmation rule itself: cleaning old badges is a separate, reviewed data change. Check `node snapshot-tools.mjs report` (confirmed/provisional counts) before turning enforce on.

**When to turn enforce on** (fixed before looking at the numbers): after 4 weeks of shadow data or 2,000 observed titles, whichever comes first (not before 2 weeks), with a stable share of provisional claims and a manual check of 20 provisional titles. Stored badges are not cleaned retroactively.

## IMAX

The badge means **the title had an official IMAX release** (shot with IMAX cameras or remastered for IMAX theatres). It does not promise that a given file has the IMAX aspect ratio.

`imax-curated.json` is the only source of `imax`: `{ "tt…": { scope, source, sourceUrl, verifiedAt, notes } }`, `scope` one of `imax`, `imax-enhanced`, `disc`, `streaming`. Adding a record adds the flag at the next update, removing it removes the flag. Records without `source` or `verifiedAt` are reported as `needs-source`, records verified more than 2 years ago as `stale`.

## Known limits

- A "distinct release" is a normalized release name (site tags and punctuation removed, cut at 80 characters), not a verified identity: the same release under variant names can count twice, and for a series the S01E01 and the latest-season samples of the same group count as two. Treat shadow counts as optimistic; this is v1.
- A cinema token that is also an ordinary word (`cam`, `ts`) counts only in source position; `...WEB-DL.TS` is read as a `.ts` extension.
- `ev` in `provenance.json` keeps counts and provisional claims, not first observation, sampled season or per-claim source; `at` moves only when counts or status change.
- Quality is lowered in enforce mode after 3 consecutive lower observations; a format is removed after 2 consecutive misses (`MISS_LIMIT`), a deliberate difference to review once shadow data exists.
- Stored badges from CAM/TS labels seen before the parser fix stay until enforce or a separate cleanup.
- The missing-check queues at most 25 titles per run, alternating movies and series.
- A second-sample failure on a series is counted (`secondSampleFailed` in the run metrics, `s2fail` in provenance) and freezes format removal for that check.

## Integrity

`manifest.json` holds the SHA-256, size and counts of `av-specs.json`, rewritten with every snapshot; `generatedAt` is when the snapshot content last changed. `node snapshot-tools.mjs check` validates the snapshot contract (IMDb ids, quality and format enums, size) and the manifest; `node snapshot-tools.mjs report` prints counts, evidence status, queue sizes and IMAX gaps; `node snapshot-tools.mjs diff old.json new.json` prints a before/after report (fails if titles drop more than 5%). CI runs the check through `npm test`.

## Missing a title?

The daily missing-title check also puts up to 25 untracked popular titles on the waiting list (`state.json`), where the waiting workflows check them with the normal limits. TMDB movie/series mappings are cached in `state.json` (`map`), so a known title is not looked up again.


[Open a title request](https://github.com/Eful97/pictorium-quality-database/issues/new?template=request-title.yml) with its IMDb id. The next run checks it and answers on the issue. Movies only.

## How it stays up to date

<details>
<summary>Details</summary>

Six GitHub Actions: CI, the daily missing-title check, and four update workflows (movies, series, waiting movies, waiting series). They use TMDB, Torrentio and, for the charts, JustWatch and [fp-crawler](https://github.com/0xConstant1/fp-crawler).

**Update movies** (several times a day) checks a batch of movies on Torrentio and commits the changes.

**Update series** (three times a day, 07:17, 15:17 and 23:17 UTC, plus manual runs) does the same for TV series. It has the same limits and options as the movie one. A series is rated on S01E01 and on the premiere of its latest aired season (the best release wins; 1 extra TMDB and 1 extra Torrentio request per multi-season series). The two workflows share a concurrency group: they queue and never run together, and only one run can wait in the queue.

- **Which titles:** open requests, today's streaming charts, the waiting list, and up to 20 titles per run still below 4K, checked longest ago. The scheduled runs set `CHARTS_ONLY=1`, except one a month (movies on the 1st, series on the 2nd) that also looks for recent popular titles, backfills the most-voted of all time (up to 100 new titles) and rechecks older entries. A title is due once a day while below 4K, once a week when it is 4K without HDR, and every 90 days once it is 4K with HDR or Dolby Vision; open requests and the waiting list do not follow this rule.
- **Streaming charts:** every run reads the JustWatch and FlixPatrol charts of the countries [Pictorium](https://github.com/Eful97/Pictorium) offers. Charting titles are checked when due, up to 200 per run, never-checked titles first.
- **JustWatch lookup:** before asking Torrentio, up to 300 queued titles per run are looked up on JustWatch in bulk (25 per request, US, IT and GB). 4K offers are recorded as independent evidence, never published on their own, and a waiting title with one is checked first. If a request fails, the lookup stops and the run goes on without it.
- **New titles:** added with any real release (4K, 1080p, 720p, SD). Cinema recordings (CAM, TS, telesync) are ignored. A title with nothing else waits 8 weeks on the watch list, then is dropped, unless someone requests it again. While waiting, titles from this year or last year are checked once a day, older ones once a week (sooner if they chart or are requested).
- **Existing titles:** quality only goes up, never down on one observation. A new format is added at once, a stored one is removed after 2 checks in a row without it. IMAX is kept.
- **Old films:** before 1990 a format needs 2 separate releases declaring it, because fan upscales often carry fake labels.
- **Rate limit:** requests go one at a time. On a 429 the run pauses (3, 5, then 10 minutes, or longer if Torrentio asks, up to 10) and retries the same title. After the third pause, or on 401/403, progress is kept and the run ends red. Requests are spaced further apart after each pause. After 45 minutes (`TIME_BUDGET_MIN`) no new title is started and the progress is committed, before the 60 minute job timeout.
- **Run history:** `state.json` keeps the last 200 runs (duration, requests, pauses, blocks, new confirmed/provisional claims); `node snapshot-tools.mjs report` sums them.

**Missing-title check** (daily) writes only the waiting list: untracked popular titles, and expired ones still popular 4 weeks after being dropped. It opens or updates two issues, one for movies (label `missing-check`) and one for TV series (label `missing-check-series`), each listing popular titles not tracked yet and titles not checked for over 12 weeks. Titles in `missing-ignore.json` are skipped.

**Other files:** `provenance.json` records when each title was last observed and what it was before its last change. `state.json` holds the waiting list and the check dates.

This product uses the TMDB API but is not endorsed or certified by TMDB.

**Setup:** add the repo secret `TMDB_API_KEY`. To run by hand: Actions, pick the workflow, Run workflow. The `dry_run` of both update workflows is on by default: it makes 3 real requests and writes nothing.

</details>
