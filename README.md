# Pictorium Quality Database

A free, open database of video and audio quality for movies: **4K / Full HD / HD**, plus **Dolby Vision, HDR, HDR10+, Dolby Atmos and IMAX** flags. It feeds the quality badges of [Pictorium](https://github.com/Eful97/Pictorium), and anyone can use it.

## Titles now

<!-- stats:start -->
### Movies
- Total: 10331
- 4K: 5992
- Full HD: 4305
- HD: 15
- Waiting: 36

### TV series
- Total: 4295
- 4K: 1241
- Full HD: 2692
- HD: 209
- Waiting: 204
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

Free to use for any purpose, including commercial, under [CC BY 4.0](LICENSE). **You must credit the source** and link to this repository:

> Data from [Pictorium Quality Database](https://github.com/Eful97/pictorium-quality-database), CC BY 4.0

If you changed the data, say so.

## Missing a title?

[Open a title request](https://github.com/Eful97/pictorium-quality-database/issues/new?template=request-title.yml) with its IMDb id. The next run checks it and answers on the issue. Movies only.

## How it stays up to date

<details>
<summary>Details</summary>

Three GitHub Actions do the work, using TMDB, Torrentio and, for the charts, JustWatch and [fp-crawler](https://github.com/0xConstant1/fp-crawler).

**Update movies** (several times a day) checks a batch of movies on Torrentio and commits the changes.

**Update series** (three times a day, 07:17, 15:17 and 23:17 UTC, plus manual runs) does the same for TV series. A scheduled run checks up to 600 titles; a manual run can add many at once with the inputs `max_titles` (default 1000) and `boost` (default 3, a multiplier for the discovery cap and the catalog pages). A series is rated on episode 1 of its middle season (4 seasons: the 2nd); if that has no real release, episode 1 of season 1 is tried too. The two workflows share a concurrency group: they queue and never run together, and only one run can wait in the queue.

- **Which titles:** open requests, today's streaming charts, the waiting list, recent popular movies, a rotating backfill of the most-voted movies of all time, and the titles checked longest ago (every title is rechecked about every 12 weeks).
- **Streaming charts:** every run reads the JustWatch and FlixPatrol charts of the countries [Pictorium](https://github.com/Eful97/Pictorium) offers. Each charting title is checked once a day (weekly when already 4K), up to 200 per run, never-checked titles first.
- **New titles:** added with any real release (4K, 1080p, 720p, SD). Cinema recordings (CAM, TS, telesync) are ignored. A title with nothing else waits 8 weeks on the watch list, then is dropped, unless someone requests it again.
- **Existing titles:** quality only goes up, never down on one observation. A new format is added at once, a stored one is removed after 2 checks in a row without it. IMAX is kept.
- **Old films:** before 1990 a format needs 2 separate releases declaring it, because fan upscales often carry fake labels.
- **Rate limit:** requests go one at a time. If Torrentio blocks the run (401/403/429) progress is kept and the run ends red.

**Missing-title check** (daily) writes no data. It opens or updates two issues, one for movies (label `missing-check`) and one for TV series (label `missing-check-series`), each listing popular titles not tracked yet and titles not checked for over 12 weeks. Titles in `missing-ignore.json` are skipped.

**Other files:** `provenance.json` records when each title was last observed and what it was before its last change. `state.json` holds the waiting list and the check dates.

**Setup:** add the repo secret `TMDB_API_KEY`. To run by hand: Actions, pick the workflow, Run workflow. The `dry_run` of Update movies is on by default and makes 3 real requests and writes nothing; for Update series it is off by default.

</details>
