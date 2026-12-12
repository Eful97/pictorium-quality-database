// Daily streaming charts, the same two sources and countries Pictorium shows
// (its src/lib/regions.ts, justwatch.ts and flixpatrol.ts). Keep them in step.
const JW_API = "https://apis.justwatch.com/graphql"
const FP_BASE = "https://raw.githubusercontent.com/0xConstant1/fp-crawler/main/catalogs"

// Home countries first: their titles win when the per-run cap cuts the list.
const REGIONS = [
  ["IT", "italy"], ["US", "united-states"], ["GB", "united-kingdom"], ["FR", "france"], ["DE", "germany"],
  ["ES", "spain"], ["PL", "poland"], ["MX", "mexico"], ["IL", "israel"], ["JP", "japan"], ["KR", "south-korea"],
  ["PT", "portugal"], ["BR", "brazil"], ["IN", "india"], ["CA", "canada"], ["AU", "australia"],
  ["CZ", "czech-republic"], ["RO", "romania"], ["SA", "saudi-arabia"], ["TR", "turkey"], ["NL", "netherlands"],
  ["SE", "sweden"], ["MY", "malaysia"],
]
// Overall chart plus one per platform Pictorium offers.
const PACKAGES = [null, ["nfx"], ["prv", "amp"], ["dnp"], ["ntv", "skg", "pct", "pcp"], ["atp"], ["mxx"], ["pmp", "sst"], ["cru"]]
const JW_TYPES = { movie: "MOVIE", tv: "SHOW" }
const TOP = 20

/** One GraphQL request per country: every chart is an aliased field. */
function jwQuery(types) {
  const fields = types.flatMap((type) => PACKAGES.map((packages, i) => {
    const filter = `objectType:${JW_TYPES[type]},category:DAILY_POPULARITY_SAME_CONTENT_TYPE${packages ? `,packages:${JSON.stringify(packages)}` : ""}`
    return `${type}${i}:streamingCharts(country:$country,first:${TOP},filter:{${filter}}){edges{node{... on MovieOrShowOrSeason{content(country:$country,language:"en"){externalIds{imdbId}}}}}}`
  }))
  return `query Charts($country:Country!){${fields.join(" ")}}`
}

/**
 * Titles on today's charts, home countries first: `{type, imdb}` from JustWatch,
 * `{type, tmdb}` from FlixPatrol. Never throws: a failed source only logs.
 */
export async function fetchCharts(fetchImpl, types, log) {
  const query = jwQuery(types)
  const out = []
  let jw = 0
  let fp = 0
  let failed = 0
  const json = async (url, init) => {
    try {
      const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(15000) })
      if (res.ok) return await res.json()
    } catch { /* counted below */ }
    failed += 1
    return null
  }
  for (const [code, slug] of [...REGIONS, [null, "global"]]) {
    if (code) {
      const body = await json(JW_API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query, variables: { country: code } }) })
      for (const [alias, chart] of Object.entries(body?.data ?? {})) {
        for (const edge of chart?.edges ?? []) {
          const imdb = edge?.node?.content?.externalIds?.imdbId
          if (imdb) { out.push({ type: alias.replace(/\d+$/, ""), imdb }); jw += 1 }
        }
      }
    }
    const doc = await json(`${FP_BASE}/${slug}.json`)
    for (const chart of doc?.charts ?? []) {
      for (const { tmdb } of chart?.entries ?? []) {
        if (Number.isInteger(tmdb?.id) && types.includes(tmdb.media_type)) { out.push({ type: tmdb.media_type, tmdb: tmdb.id }); fp += 1 }
      }
    }
  }
  log(`charts: jw ${jw} entries, fp ${fp} entries, ${failed} failed requests`)
  return out
}
