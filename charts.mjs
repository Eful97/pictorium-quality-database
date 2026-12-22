// SPDX-License-Identifier: MIT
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
function jwQuery(types, withOffers = true) {
  const fields = types.flatMap((type) => PACKAGES.map((packages, i) => {
    const filter = `objectType:${JW_TYPES[type]},category:DAILY_POPULARITY_SAME_CONTENT_TYPE${packages ? `,packages:${JSON.stringify(packages)}` : ""}`
    return `${type}${i}:streamingCharts(country:$country,first:${TOP},filter:{${filter}}){edges{node{... on MovieOrShowOrSeason{content(country:$country,language:"en"){externalIds{imdbId}}${withOffers ? " offers(country:$country,platform:WEB){presentationType videoTechnology audioTechnology}" : ""}}}}}`
  }))
  return `query Charts($country:Country!){${fields.join(" ")}}`
}

const JW_TECH = { DOLBY_VISION: "dv", HDR: "hdr", HDR10: "hdr", HDR10_PLUS: "hdr10plus", DOLBY_ATMOS: "atmos" }

/** Independent evidence from JustWatch offers: 4K availability and the formats declared by 4K offers only. */
export function offersEvidence(offers) {
  let q4k = false
  const f = new Set()
  for (const o of Array.isArray(offers) ? offers : []) {
    if (o?.presentationType !== "_4K") continue
    q4k = true
    for (const t of [...(o.videoTechnology ?? []), ...(o.audioTechnology ?? [])]) if (JW_TECH[t]) f.add(JW_TECH[t])
  }
  return { q4k, f: [...f] }
}

/**
 * Titles on today's charts, home countries first: `{type, imdb}` from JustWatch,
 * `{type, tmdb}` from FlixPatrol. Never throws: a failed source only logs.
 */
export async function fetchCharts(fetchImpl, types, log) {
  let withOffers = true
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
      const ask = () => json(JW_API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: jwQuery(types, withOffers), variables: { country: code } }) })
      let body = await ask()
      // Offers are optional evidence: if JustWatch rejects them, fall back to the plain chart for good.
      if (withOffers && (!body?.data || body.errors)) { withOffers = false; body = await ask() }
      for (const [alias, chart] of Object.entries(body?.data ?? {})) {
        for (const edge of chart?.edges ?? []) {
          const imdb = edge?.node?.content?.externalIds?.imdbId
          if (imdb) {
            const entry = { type: alias.replace(/\d+$/, ""), imdb }
            if (withOffers && Array.isArray(edge.node.offers)) entry.jw = { ...offersEvidence(edge.node.offers), c: code }
            out.push(entry); jw += 1
          }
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

const LOOKUP_COUNTRIES = ["US", "IT", "GB"]
const LOOKUP_BATCH = 25 // titles per GraphQL request

/**
 * Offers of given titles (`[{id, title}]`), 25 per request and country: Map of IMDb id -> { q4k, f:Set, c:Set }.
 * JustWatch searches by title only, so a result counts only when its IMDb id matches; titles not found are left
 * out. Never throws. The first failed request ends the lookup (JustWatch sometimes refuses a whole run), and a
 * batch counts only once every country answered.
 */
export async function lookupOffers(fetchImpl, titles, log, expired = () => false) {
  const found = new Map()
  let asked = 0
  let failed = false
  for (let i = 0; i < titles.length && !failed && !expired(); i += LOOKUP_BATCH) {
    const batch = titles.slice(i, i + LOOKUP_BATCH)
    const fields = batch.map(({ title }, n) => `t${n}:popularTitles(country:$country,first:5,filter:{searchQuery:${JSON.stringify(title)}}){edges{node{content(country:$country,language:"en"){externalIds{imdbId}} offers(country:$country,platform:WEB){presentationType videoTechnology audioTechnology}}}}`)
    const seen = new Map()
    for (const country of LOOKUP_COUNTRIES) {
      let data = null
      try {
        const res = await fetchImpl(JW_API, {
          method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(15000),
          body: JSON.stringify({ query: `query Lookup($country:Country!){${fields.join(" ")}}`, variables: { country } }),
        })
        const body = res.ok ? await res.json() : null
        if (!body?.errors) data = body?.data
      } catch { /* handled below */ }
      if (!data) { failed = true; break }
      batch.forEach(({ id }, n) => {
        const node = data[`t${n}`]?.edges?.find((e) => e?.node?.content?.externalIds?.imdbId === id)?.node
        if (!node) return
        const { q4k, f } = offersEvidence(node.offers)
        const j = seen.get(id) ?? { q4k: false, f: new Set(), c: new Set() }
        j.q4k ||= q4k
        for (const x of f) j.f.add(x)
        if (q4k) j.c.add(country)
        seen.set(id, j)
      })
    }
    if (failed) break
    asked += batch.length
    for (const [id, j] of seen) found.set(id, j)
  }
  log(`justwatch lookup: ${asked}/${titles.length} titles asked, ${found.size} found, ${[...found.values()].filter((j) => j.q4k).length} with 4K offers${failed ? ", stopped on a failed request" : ""}`)
  return found
}
