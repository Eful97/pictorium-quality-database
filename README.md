# Pictorium Quality Database

A/V quality data for [Pictorium](https://github.com/Eful97/Pictorium) quality badges.

`av-specs.json` maps an IMDb id to the best known quality and A/V formats:

```json
{ "tt15239678": { "quality": "4K", "formats": ["dv", "atmos", "hdr"] } }
```

- `quality`: `4K` | `FHD` | `HD` | `SD`
- `formats`: any of `dv`, `hdr`, `hdr10plus`, `atmos`, `imax`

The file is one line per title (valid JSON, about 40% smaller than indented, one-line diffs). It means "this title exists in that quality/format somewhere", not what a given stream delivers.
Pictorium downloads this file every 24 h and falls back to its bundled copy when unreachable.

## Titles now

Updated by every run that changes data.

<!-- stats:start -->
- Total: 2262
- 4K: 2159
- Full HD: 103
- HD: 0
- Waiting: 6
<!-- stats:end -->

## How it stays up to date

Two GitHub Actions do the work. Both only use TMDB and Torrentio, and only look at movies.

**Update** (3 times a day) checks a batch of titles on Torrentio and commits the changes:

- Titles come from open `title-request` issues, the watch list, recent popular movies (including the ones found by the missing check below), a rotating backfill of the most-voted movies of all time (10 TMDB pages per run, cursor in `state.json`) and the titles checked longest ago, so every title is looked at again about every 12 weeks.
- A new title is added with any real release (4K, 1080p, 720p, SD). Formats are stored only for 1080p and 4K. CAM/TS/telesync releases are ignored, so a title with only those (or nothing) waits on a watch list for 8 weeks, then is dropped. A new issue for it lifts that.
- An existing title is updated to what Torrentio declares. New formats are added at once; a stored format is removed only after 2 consecutive checks without it. Quality never goes down because of one observation, and IMAX is kept.
- Films released before 1990 need 2 separate releases declaring a format before it is stored, because old films often get fake labels from fan upscales.
- Requests go one at a time. If Torrentio blocks the run (401/403/429), progress is kept and the run ends red, so you get an email.

**Missing-title check** (daily, before the first update run) writes no data. It opens or updates one issue with the label `missing-check`, listing popular movies not tracked yet and titles not checked for over 12 weeks. Titles listed in `missing-ignore.json` are skipped.

Other files: `provenance.json` says when each title was last observed, how it was found, and what its value was before the last change (every value is a label declared by a Torrentio release). `state.json` keeps the watch list and the last check dates.

## Setup

Add the repo secret `TMDB_API_KEY`.

To run a workflow by hand: Actions → pick the workflow → Run workflow. For Update, the default `dry_run` does 3 real requests and writes nothing.
