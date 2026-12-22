# Data sources

Last review of terms: **not yet done** (to verify per source before relying on this file).

| Source | Role | Data used | Access | Limits / notes | Frequency | Redistribution |
|---|---|---|---|---|---|---|
| Torrentio (addon) | Quality and format signal | Declared release labels (resolution, HDR, DV, Atmos). Labels are read, not stored or redistributed. | Public addon endpoint, one request at a time, 429/401/403 backoff | Unofficial, labels are self-declared and can be wrong | Each update/waiting run (about 3 per day per workflow), serial, spaced at least 3 s | Transformed only: labels become quality/format flags; no label text is published |
| TMDB | Mapping and gate | TMDB id to IMDb id, movie/series type, year, votes | TMDB API (key in `TMDB_API_KEY`) | TMDB attribution required: "This product uses the TMDB API but is not endorsed or certified by TMDB." Check TMDB terms for commercial use | Each run, plus the daily missing-title check | Not redistributed; only the IMDb id key is published |
| JustWatch | Candidate discovery and corroboration | Chart rankings by country and 4K offer flags (video/audio technology of 4K offers), for charting and queued titles | Unofficial endpoint, best effort | Not a partner API; may change or be blocked. Regional and provider-specific, kept 90 days, used only as corroboration, nothing redistributed | Each update/waiting run (charts, bulk lookup of up to 300 queued titles) | Not redistributed; used as a signal and corroboration (4K offer flags kept 90 days in provenance) |
| FlixPatrol (via fp-crawler) | Candidate discovery | Streaming chart rankings by country | fp-crawler | Used only as a signal, nothing redistributed | Each update run (charts) | Not redistributed; used only as a signal |
| IMAX (curated) | `imax` flag | Hand-curated title list | Manual | Never derived from release labels | Manual | Published as the `imax` flag; sources go in `imax-curated.json` |
| GitHub issues | Title requests | IMDb id in the issue body | GitHub API | No personal data is stored | Each update run | Not redistributed |

Published output (`av-specs.json`) contains only: IMDb id, quality, formats.
