# Data sources

Last review of terms: **not yet done** (to verify per source before relying on this file).

| Source | Role | Data used | Access | Limits / notes |
|---|---|---|---|---|
| Torrentio (addon) | Quality and format signal | Declared release labels (resolution, HDR, DV, Atmos). Labels are read, not stored or redistributed. | Public addon endpoint, one request at a time, 429/401/403 backoff | Unofficial, labels are self-declared and can be wrong |
| TMDB | Mapping and gate | TMDB id to IMDb id, movie/series type, year, votes | TMDB API (key in `TMDB_API_KEY`) | TMDB attribution required: "This product uses the TMDB API but is not endorsed or certified by TMDB." Check TMDB terms for commercial use |
| JustWatch | Candidate discovery | Chart rankings by country and 4K offer flags (video/audio technology of 4K offers) | Unofficial endpoint, best effort | Not a partner API; may change or be blocked. Regional and provider-specific, kept 90 days, used only as corroboration, nothing redistributed |
| FlixPatrol (via fp-crawler) | Candidate discovery | Streaming chart rankings by country | fp-crawler | Used only as a signal, nothing redistributed |
| IMAX (curated) | `imax` flag | Hand-curated title list | Manual | Never derived from release labels |
| GitHub issues | Title requests | IMDb id in the issue body | GitHub API | No personal data is stored |

Published output (`av-specs.json`) contains only: IMDb id, quality, formats.
