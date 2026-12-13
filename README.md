# Pictorium Quality Database

A free, open database of video and audio quality for movies: **4K / Full HD / HD**, plus **Dolby Vision, HDR, HDR10+, Dolby Atmos and IMAX** flags. It feeds the quality badges of [Pictorium](https://github.com/Eful97/Pictorium), and anyone can use it.

## Titles now

<!-- stats:start -->
### Movies
- Total: 10679
- 4K: 6102
- Full HD: 4533
- HD: 19
- Waiting: 100

### TV series
- Total: 4721
- 4K: 1329
- Full HD: 2980
- HD: 249
- Waiting: 398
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

**Update series** (three times a day, 07:17, 15:17 and 23:17 UTC, plus manual runs) does the same for TV series. It has the same limits and options as the movie one. A series is rated on episode 1 of its middle season (4 seasons: the 2nd). The two workflows share a concurrency group: they queue and never run together, and only one run can wait in the queue.

- **Which titles:** open requests, today's streaming charts, the waiting list, and up to 20 titles per run still below 4K, checked longest ago. The update workflows set `CHARTS_ONLY=1`; without it they also look for recent popular titles, backfill the most-voted of all time and recheck every title. A title is due once a day while below 4K, once a week when it is 4K without HDR, and every 90 days once it is 4K with HDR or Dolby Vision; open requests and the waiting list do not follow this rule.
- **Streaming charts:** every run reads the JustWatch and FlixPatrol charts of the countries [Pictorium](https://github.com/Eful97/Pictorium) offers. Charting titles are checked when due, up to 200 per run, never-checked titles first.
- **New titles:** added with any real release (4K, 1080p, 720p, SD). Cinema recordings (CAM, TS, telesync) are ignored. A title with nothing else waits 8 weeks on the watch list, then is dropped, unless someone requests it again.
- **Existing titles:** quality only goes up, never down on one observation. A new format is added at once, a stored one is removed after 2 checks in a row without it. IMAX is kept.
- **Old films:** before 1990 a format needs 2 separate releases declaring it, because fan upscales often carry fake labels.
- **Rate limit:** requests go one at a time. On a 429 the run pauses (1, 3, then 5 minutes, or longer if Torrentio asks, up to 10) and retries the same title. After the third pause, or on 401/403, progress is kept and the run ends red.

**Missing-title check** (daily) writes no data. It opens or updates two issues, one for movies (label `missing-check`) and one for TV series (label `missing-check-series`), each listing popular titles not tracked yet and titles not checked for over 12 weeks. Titles in `missing-ignore.json` are skipped.

**Other files:** `provenance.json` records when each title was last observed and what it was before its last change. `state.json` holds the waiting list and the check dates.

**Setup:** add the repo secret `TMDB_API_KEY`. To run by hand: Actions, pick the workflow, Run workflow. The `dry_run` of both update workflows is on by default: it makes 3 real requests and writes nothing.

</details>
