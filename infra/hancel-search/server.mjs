import http from "node:http"
import crypto from "node:crypto"

/**
 * Hancel Search API — Gateway compatible con el contrato de Serper (/news,
 * /search, /images) respaldado por SearXNG + Google News RSS + Bing News RSS.
 *
 * Cero dependencias externas (Node 22+). Disenado para correr en un namespace
 * aislado de k3s con memoria acotada, cache TTL y limite de concurrencia.
 */

const PORT = Number(process.env.PORT || 8787)
const API_KEY = (process.env.API_KEY || "").trim()
const SEARXNG_URL = (process.env.SEARXNG_URL || "http://searxng:8080").replace(/\/+$/, "")

const MAX_CACHE_ENTRIES = 1500
const TTL_NEWS_MS = 45 * 60 * 1000 // 45 min
const TTL_SEARCH_MS = 3 * 60 * 60 * 1000 // 3 h
const TTL_IMAGES_MS = 12 * 60 * 60 * 1000 // 12 h
const MAX_UPSTREAM_CONCURRENCY = 4

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

if (!API_KEY || API_KEY.length < 16) {
  console.error("[hancel-search] ERROR: API_KEY debe tener al menos 16 caracteres.")
  process.exit(1)
}

// ------------------------------------------------------------------ cache LRU/TTL

const cache = new Map()

function cacheGet(key) {
  const entry = cache.get(key)
  if (!entry) return null
  if (Date.now() > entry.expiresAt) {
    cache.delete(key)
    return null
  }
  // Renueva posicion LRU
  cache.delete(key)
  cache.set(key, entry)
  return entry.value
}

function cacheSet(key, value, ttlMs) {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, { value, expiresAt: Date.now() + ttlMs })
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    cache.delete(oldest)
  }
}

// --------------------------------------------------------------- semaforo upstream

let activeUpstream = 0
const waitQueue = []

async function withUpstreamSlot(fn) {
  if (activeUpstream >= MAX_UPSTREAM_CONCURRENCY) {
    await new Promise((resolve) => waitQueue.push(resolve))
  }
  activeUpstream++
  try {
    return await fn()
  } finally {
    activeUpstream--
    const next = waitQueue.shift()
    if (next) next()
  }
}

// ------------------------------------------------------------------ auth & http

function authOk(headerVal) {
  const provided = String(headerVal || "").trim()
  if (!provided) return false
  const a = Buffer.from(provided)
  const b = Buffer.from(API_KEY)
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 100_000) throw new Error("Payload demasiado grande")
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim()
  if (!raw) return {}
  return JSON.parse(raw)
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  })
  res.end(body)
}

// ------------------------------------------------------------------ utilidades XML / texto

const HTML_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "-",
  mdash: "-",
  hellip: "...",
  aacute: "á",
  eacute: "é",
  iacute: "í",
  oacute: "ó",
  uacute: "ú",
  ntilde: "ñ",
  uuml: "ü",
  Aacute: "Á",
  Eacute: "É",
  Iacute: "Í",
  Oacute: "Ó",
  Uacute: "Ú",
  Ntilde: "Ñ",
}

function decodeHtml(str) {
  if (!str) return ""
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, name) => HTML_ENTITIES[name] ?? m)
}

function stripTags(str) {
  return decodeHtml(str || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

function extractTag(block, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i")
  const m = block.match(re)
  return m ? m[1] : ""
}

function normalizeDate(raw) {
  if (!raw) return ""
  const str = String(raw).trim()
  if (!str) return ""
  const parsed = Date.parse(str)
  if (!Number.isNaN(parsed)) {
    return new Date(parsed).toISOString().slice(0, 10)
  }
  return str
}

function domainOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, "")
  } catch {
    return ""
  }
}

function canonicalLink(url) {
  try {
    const u = new URL(url)
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|ref|source|ocid)/i.test(k)) u.searchParams.delete(k)
    }
    return u.toString().replace(/\/$/, "")
  } catch {
    return url
  }
}

function titleFingerprint(title) {
  return (title || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 3)
    .slice(0, 8)
    .sort()
    .join(" ")
}

function mapFreshness(tbs) {
  const v = String(tbs || "qdr:d").trim().toLowerCase()
  const m = v.match(/^qdr:([hdwmy])(\d*)$/)
  if (!m) return { searx: "day", gnews: "1d", bingInterval: "7", maxDays: 2 }
  const unit = m[1]
  const n = m[2] ? Math.max(1, Number(m[2])) : 1
  if (unit === "h") return { searx: "day", gnews: `${n}h`, bingInterval: "4", maxDays: 1 }
  if (unit === "d") {
    return {
      searx: n <= 1 ? "day" : "week",
      gnews: `${n}d`,
      bingInterval: n <= 1 ? "7" : "8",
      maxDays: n + 1,
    }
  }
  if (unit === "w") return { searx: "week", gnews: `${n * 7}d`, bingInterval: "8", maxDays: n * 7 + 1 }
  if (unit === "m") return { searx: "month", gnews: `${n * 30}d`, bingInterval: "9", maxDays: n * 31 }
  return { searx: "year", gnews: `${n}y`, bingInterval: "", maxDays: 366 * n }
}

function mapSearxLanguage(hl, gl) {
  const lang = (hl || "es").toLowerCase().split("-")[0]
  const country = (gl || "").toUpperCase()
  if (lang === "es" && country) return `es-${country}`
  if (lang === "en" && country) return `en-${country}`
  return lang || "all"
}

function mapBingMarket(hl, gl) {
  const lang = (hl || "es").toLowerCase().split("-")[0]
  const country = (gl || (lang === "en" ? "US" : "CO")).toUpperCase()
  return `${lang}-${country}`
}

// ------------------------------------------------------------------ Google News URL decoder

function tryDecodeGoogleNewsOffline(gnUrl) {
  try {
    const u = new URL(gnUrl)
    if (!u.hostname.endsWith("news.google.com")) return gnUrl
    const parts = u.pathname.split("/")
    const idx = parts.findIndex((p) => p === "articles" || p === "read")
    if (idx === -1 || !parts[idx + 1]) return null
    const token = parts[idx + 1]
    const b64 = token.replace(/-/g, "+").replace(/_/g, "/")
    const buf = Buffer.from(b64, "base64")
    const str = buf.toString("latin1")
    const match = str.match(/https?:\/\/[^\s\x00-\x1f\x7f-\xff"'<>\\]+/)
    if (match && !match[0].includes("news.google.com") && match[0].length > 12) {
      // Limpia posibles bytes protobuf al final
      const cleaned = match[0].replace(/[\u0000-\u001f]+.*$/, "")
      new URL(cleaned)
      return cleaned
    }
    return null
  } catch {
    return null
  }
}

async function resolveGoogleNewsUrl(gnUrl) {
  const offline = tryDecodeGoogleNewsOffline(gnUrl)
  if (offline) return offline

  try {
    const u = new URL(gnUrl)
    const parts = u.pathname.split("/")
    const idx = parts.findIndex((p) => p === "articles" || p === "read")
    if (idx === -1 || !parts[idx + 1]) return gnUrl
    const articleId = parts[idx + 1]

    const pageRes = await fetch(`https://news.google.com/articles/${articleId}`, {
      headers: { "User-Agent": USER_AGENT, Accept: "text/html" },
      redirect: "follow",
      signal: AbortSignal.timeout(5000),
    })
    if (!pageRes.ok) return gnUrl
    // Si redirigió directo al medio, ya tenemos la URL real
    if (pageRes.url && !pageRes.url.includes("news.google.com")) return pageRes.url

    const html = await pageRes.text()
    const sigMatch = html.match(/data-n-a-sg="([^"]+)"/)
    const tsMatch = html.match(/data-n-a-ts="([^"]+)"/)
    if (!sigMatch || !tsMatch) return gnUrl

    const payload = [
      [
        [
          "Fbv4je",
          JSON.stringify([
            "garturlreq",
            [["X", "X", ["X", "X"], null, null, 1, 1, "US:en", null, 1, null, null, null, null, null, 0, 1], "X", "X", 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0],
            articleId,
            Number(tsMatch[1]),
            sigMatch[1],
          ]),
          null,
          "generic",
        ],
      ],
    ]

    const batchRes = await fetch("https://news.google.com/_/DotsSplashUi/data/batchexecute", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        "User-Agent": USER_AGENT,
        Referer: "https://news.google.com/",
      },
      body: `f.req=${encodeURIComponent(JSON.stringify(payload))}`,
      signal: AbortSignal.timeout(5000),
    })
    if (!batchRes.ok) return gnUrl
    const text = await batchRes.text()
    const urlMatch = text.match(/\\"garturlres\\",\\"(https?:\/\/[^\\"]+)\\"/)
    if (urlMatch && urlMatch[1]) {
      return urlMatch[1].replace(/\\u003d/g, "=").replace(/\\u0026/g, "&")
    }
    return gnUrl
  } catch {
    return gnUrl
  }
}

// ------------------------------------------------------------------ proveedores upstream

async function querySearxng({ q, categories, language, timeRange, pageno = 1 }) {
  const params = new URLSearchParams({
    q,
    format: "json",
    categories,
    pageno: String(pageno),
  })
  if (language) params.set("language", language)
  if (timeRange) params.set("time_range", timeRange)

  try {
    const res = await fetch(`${SEARXNG_URL}/search?${params.toString()}`, {
      headers: { Accept: "application/json", "X-Forwarded-For": "127.0.0.1" },
      signal: AbortSignal.timeout(12_000),
    })
    if (!res.ok) return []
    const json = await res.json()
    return Array.isArray(json.results) ? json.results : []
  } catch (err) {
    console.warn(`[hancel-search] SearXNG error (${categories}): ${err?.message || err}`)
    return []
  }
}

async function queryBingNewsRss({ q, hl, gl, bingInterval, limit }) {
  const mkt = mapBingMarket(hl, gl)
  const params = new URLSearchParams({
    q,
    format: "rss",
    mkt,
    setlang: (hl || "es").toLowerCase(),
  })
  if (bingInterval) params.set("qft", `interval="${bingInterval}"`)

  try {
    const res = await fetch(`https://www.bing.com/news/search?${params.toString()}`, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/rss+xml,application/xml,text/xml" },
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) return []
    const xml = await res.text()
    const items = []
    for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
      const block = match[1]
      const title = stripTags(extractTag(block, "title"))
      const rawLink = decodeHtml(extractTag(block, "link")).trim()
      if (!title || !rawLink) continue

      let realUrl = rawLink
      try {
        const parsed = new URL(rawLink)
        const embedded = parsed.searchParams.get("url")
        if (embedded && /^https?:\/\//i.test(embedded)) realUrl = embedded
      } catch {
        // mantiene rawLink
      }

      const snippet = stripTags(extractTag(block, "description"))
      const pubDate = normalizeDate(extractTag(block, "pubDate"))
      const source =
        stripTags(extractTag(block, "news:Source")) ||
        stripTags(extractTag(block, "source")) ||
        domainOf(realUrl)
      const imageUrl = decodeHtml(extractTag(block, "news:Image")).trim()

      items.push({
        title,
        link: realUrl,
        snippet,
        date: pubDate,
        source,
        imageUrl: /^https?:\/\//i.test(imageUrl) ? imageUrl : "",
        _priority: 1,
      })
      if (items.length >= limit) break
    }
    return items
  } catch (err) {
    console.warn(`[hancel-search] Bing News RSS error: ${err?.message || err}`)
    return []
  }
}

async function queryGoogleNewsRss({ q, hl, gl, gnewsWhen, limit }) {
  const lang = (hl || "es").toLowerCase().split("-")[0]
  const country = (gl || (lang === "en" ? "US" : "CO")).toUpperCase()
  const hlParam = lang === "es" ? "es-419" : lang
  const queryWithTime = gnewsWhen && !/\bwhen:\S+/i.test(q) ? `${q} when:${gnewsWhen}` : q
  const params = new URLSearchParams({
    q: queryWithTime,
    hl: hlParam,
    gl: country,
    ceid: `${country}:${hlParam}`,
  })

  try {
    const res = await fetch(`https://news.google.com/rss/search?${params.toString()}`, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/rss+xml,application/xml,text/xml" },
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) return []
    const xml = await res.text()
    const rawItems = []
    for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
      const block = match[1]
      const rawTitle = stripTags(extractTag(block, "title"))
      const gnLink = decodeHtml(extractTag(block, "link")).trim()
      if (!rawTitle || !gnLink) continue

      const source = stripTags(extractTag(block, "source"))
      // Google News suele pegar " - NombreDelMedio" al final del titulo
      const title =
        source && rawTitle.endsWith(` - ${source}`)
          ? rawTitle.slice(0, -(source.length + 3)).trim()
          : rawTitle
      const pubDate = normalizeDate(extractTag(block, "pubDate"))
      const descText = stripTags(extractTag(block, "description"))
      const snippet = descText && descText !== rawTitle ? descText : ""

      rawItems.push({
        title,
        gnLink,
        snippet,
        date: pubDate,
        source: source || "",
        imageUrl: "",
      })
      if (rawItems.length >= limit) break
    }
    return rawItems
  } catch (err) {
    console.warn(`[hancel-search] Google News RSS error: ${err?.message || err}`)
    return []
  }
}

// ------------------------------------------------------------------ handlers

async function handleNews(body) {
  const q = String(body.q || "").trim()
  if (!q) return { news: [] }
  const num = Math.min(Math.max(Number(body.num || 15), 1), 30)
  const hl = String(body.hl || "es").trim()
  const gl = String(body.gl || "co").trim()
  const tbs = String(body.tbs || "qdr:d").trim()

  const cacheKey = `news|${q.toLowerCase()}|${num}|${hl}|${gl}|${tbs}`
  const cached = cacheGet(cacheKey)
  if (cached) return cached

  const freshness = mapFreshness(tbs)
  const searxLang = mapSearxLanguage(hl, gl)

  const [searxResults, bingItems, gnewsRaw] = await withUpstreamSlot(() =>
    Promise.all([
      querySearxng({ q, categories: "news", language: searxLang, timeRange: freshness.searx }),
      queryBingNewsRss({ q, hl, gl, bingInterval: freshness.bingInterval, limit: num }),
      queryGoogleNewsRss({ q, hl, gl, gnewsWhen: freshness.gnews, limit: num }),
    ])
  )

  const combined = []
  const seenUrls = new Set()
  const seenTitles = new Set()

  const pushItem = (item) => {
    if (!item.link || !/^https?:\/\//i.test(item.link) || !item.title) return false
    const canon = canonicalLink(item.link)
    const fp = titleFingerprint(item.title)
    if (seenUrls.has(canon)) return false
    if (fp && fp.length > 10 && seenTitles.has(fp)) return false
    seenUrls.add(canon)
    if (fp) seenTitles.add(fp)
    combined.push({
      title: item.title,
      link: item.link,
      snippet: item.snippet || "",
      date: item.date || "",
      source: item.source || domainOf(item.link),
      imageUrl: item.imageUrl || "",
    })
    return true
  }

  // 1. Primero SearXNG (trae URL real, snippet e imagen frecuentemente)
  for (const r of searxResults) {
    const link = String(r.url || "").trim()
    if (!link || link.includes("news.google.com/rss/articles")) continue
    pushItem({
      title: stripTags(r.title || ""),
      link,
      snippet: stripTags(r.content || ""),
      date: normalizeDate(r.publishedDate || r.pubdate || ""),
      source: r.source || r.author || domainOf(link),
      imageUrl: r.img_src || r.thumbnail || "",
    })
  }

  // 2. Luego Bing News RSS (URLs directas + fecha exacta + snippet)
  for (const b of bingItems) {
    pushItem(b)
  }

  // 3. Finalmente Google News RSS para completar lo que falte (resolviendo solo los faltantes)
  const needed = Math.max(0, num - combined.length)
  if (needed > 0 && gnewsRaw.length > 0) {
    const candidates = gnewsRaw
      .filter((g) => {
        const fp = titleFingerprint(g.title)
        return !(fp && fp.length > 10 && seenTitles.has(fp))
      })
      .slice(0, Math.min(needed + 4, 12))

    const resolved = await Promise.all(
      candidates.map(async (g) => {
        const realLink = await resolveGoogleNewsUrl(g.gnLink)
        return {
          title: g.title,
          link: realLink,
          snippet: g.snippet,
          date: g.date,
          source: g.source || domainOf(realLink),
          imageUrl: "",
        }
      })
    )

    for (const item of resolved) {
      // Evita meter links sin resolver de news.google.com si ya tenemos buenos resultados,
      // pero los acepta como respaldo si no hay otra cosa.
      if (item.link.includes("news.google.com") && combined.length >= Math.min(5, num)) continue
      pushItem(item)
      if (combined.length >= num) break
    }
  }

  const out = { news: combined.slice(0, num) }
  if (out.news.length > 0) cacheSet(cacheKey, out, TTL_NEWS_MS)
  return out
}

const STOPWORDS = new Set([
  "el", "la", "los", "las", "un", "una", "unos", "unas", "de", "del", "al", "a",
  "en", "por", "para", "con", "sin", "sobre", "entre", "hasta", "desde", "hacia",
  "que", "como", "cuando", "donde", "quien", "cual", "segun", "ante", "tras",
  "pero", "mas", "muy", "este", "esta", "estos", "estas", "ese", "esa", "eso",
  "su", "sus", "se", "le", "les", "lo", "no", "si", "ya", "ser", "fue", "son",
  "esta", "estan", "hay", "ha", "han", "puede", "pueden", "tambien", "todo",
  "toda", "todos", "todas", "otro", "otra", "otros", "otras", "nuevo", "nueva",
  "the", "and", "for", "with", "from", "that", "this", "are", "was", "were",
  "has", "have", "had", "into", "over", "after", "about", "its", "their",
])

function extractKeywords(text) {
  const clean = (text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .toLowerCase()
  const words = []
  const seen = new Set()
  for (const w of clean.split(/\s+/)) {
    if (w.length < 3 || STOPWORDS.has(w) || seen.has(w)) continue
    seen.add(w)
    words.push(w)
  }
  return words
}

/**
 * Acorta un titular largo ("El PIB agropecuario de Colombia cayo 6,7% ...")
 * a una consulta de 5-7 terminos clave para que Bing News / Google News /
 * SearXNG encuentren otros medios cubriendo el mismo hecho.
 */
function buildFocusedQuery(q, maxWords = 6) {
  const tokens = (q || "")
    .replace(/["""'‘’«»()[\]:;!?¡¿—–-]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
  const kept = []
  const seen = new Set()
  for (const raw of tokens) {
    const norm = raw
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9%]/g, "")
    if (norm.length < 3 || STOPWORDS.has(norm) || seen.has(norm)) continue
    seen.add(norm)
    kept.push(raw.replace(/^[,.:;]+|[,.:;]+$/g, ""))
    if (kept.length >= maxWords) break
  }
  return kept.length > 0 ? kept.join(" ") : q.slice(0, 80)
}

/**
 * Verifica que un resultado realmente tenga relacion con la consulta
 * (evita basura de motores que devuelven resultados por defecto como dafont o foros).
 */
function matchesQuery(keywords, title, snippet, url) {
  if (keywords.length === 0) return true
  const haystack = `${title || ""} ${snippet || ""} ${url || ""}`
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
  let hits = 0
  for (const kw of keywords) {
    if (haystack.includes(kw)) hits++
  }
  const minHits = keywords.length >= 4 ? 2 : 1
  return hits >= minHits
}

async function handleSearch(body) {
  const q = String(body.q || "").trim()
  if (!q) return { organic: [], topStories: [] }
  const num = Math.min(Math.max(Number(body.num || 10), 1), 20)
  const hl = String(body.hl || "es").trim()
  const gl = String(body.gl || "co").trim()

  const cacheKey = `search|v2|${q.toLowerCase()}|${num}|${hl}|${gl}`
  const cached = cacheGet(cacheKey)
  if (cached) return cached

  const focusedQ = buildFocusedQuery(q, 6)
  const broaderQ = buildFocusedQuery(q, 4)
  const keywords = extractKeywords(focusedQ)
  const searxLang = mapSearxLanguage(hl, gl)

  // Para investigacion de noticias: primero cobertura de otros medios (Bing News RSS,
  // Google News RSS y SearXNG News) con consulta enfocada, y luego web general
  // estrictamente filtrada por relevancia (para fuentes primarias .gov / gremios).
  const [bingNewsItems, gnewsRaw, searxNews, generalResults] = await withUpstreamSlot(() =>
    Promise.all([
      queryBingNewsRss({ q: focusedQ, hl, gl, bingInterval: "", limit: num }),
      queryGoogleNewsRss({ q: focusedQ, hl, gl, gnewsWhen: "14d", limit: num }),
      querySearxng({ q: focusedQ, categories: "news", language: searxLang, timeRange: "month" }),
      querySearxng({ q: focusedQ, categories: "general", language: searxLang }),
    ])
  )

  // Si la consulta de 6 palabras fue muy especifica para noticias, ampliamos a 4 palabras.
  let extraBing = []
  let extraGnews = []
  if (bingNewsItems.length + gnewsRaw.length < 4 && broaderQ !== focusedQ) {
    ;[extraBing, extraGnews] = await withUpstreamSlot(() =>
      Promise.all([
        queryBingNewsRss({ q: broaderQ, hl, gl, bingInterval: "", limit: 8 }),
        queryGoogleNewsRss({ q: broaderQ, hl, gl, gnewsWhen: "14d", limit: 8 }),
      ])
    )
  }

  const seen = new Set()
  const seenTitles = new Set()
  const organic = []
  const topStories = []

  const accept = (link, title, snippet, requireStrict = true) => {
    if (!/^https?:\/\//i.test(link) || !title) return false
    if (link.includes("news.google.com/rss/articles")) return false
    const canon = canonicalLink(link)
    const fp = titleFingerprint(title)
    if (seen.has(canon)) return false
    if (fp && fp.length > 12 && seenTitles.has(fp)) return false
    if (requireStrict && !matchesQuery(keywords, title, snippet, link)) return false
    seen.add(canon)
    if (fp) seenTitles.add(fp)
    return true
  }

  // 1. Bing News RSS (otros medios cubriendo el mismo hecho, URLs directas + snippet)
  for (const b of [...bingNewsItems, ...extraBing]) {
    if (!accept(b.link, b.title, b.snippet, true)) continue
    organic.push({
      title: b.title,
      link: b.link,
      snippet: b.snippet || "",
      date: b.date || undefined,
    })
    if (topStories.length < 5) {
      topStories.push({
        title: b.title,
        link: b.link,
        source: b.source || domainOf(b.link),
        date: b.date || undefined,
        imageUrl: b.imageUrl || undefined,
      })
    }
    if (organic.length >= num) break
  }

  // 2. SearXNG News (bing news / yahoo news)
  for (const r of searxNews) {
    if (organic.length >= num) break
    const link = String(r.url || "").trim()
    const title = stripTags(r.title || "")
    const snippet = stripTags(r.content || "")
    if (!accept(link, title, snippet, true)) continue
    organic.push({
      title,
      link,
      snippet,
      date: normalizeDate(r.publishedDate || r.pubdate || "") || undefined,
    })
  }

  // 3. Google News RSS (resuelve URLs reales de medios que faltan)
  const gnewsAll = [...gnewsRaw, ...extraGnews]
  const remaining = Math.max(0, num - organic.length)
  if (remaining > 0 && gnewsAll.length > 0) {
    const candidates = gnewsAll
      .filter((g) => {
        const fp = titleFingerprint(g.title)
        if (fp && fp.length > 12 && seenTitles.has(fp)) return false
        return matchesQuery(keywords, g.title, g.snippet, "")
      })
      .slice(0, Math.min(remaining + 4, 10))

    const resolved = await Promise.all(
      candidates.map(async (g) => {
        const realLink = await resolveGoogleNewsUrl(g.gnLink)
        return { ...g, link: realLink }
      })
    )

    for (const g of resolved) {
      if (organic.length >= num) break
      if (g.link.includes("news.google.com")) continue
      if (!accept(g.link, g.title, g.snippet, false)) continue
      organic.push({
        title: g.title,
        link: g.link,
        snippet: g.snippet || "",
        date: g.date || undefined,
      })
    }
  }

  // 4. SearXNG General (solo resultados que realmente coincidan con >=2 keywords:
  //    sirve para fuentes primarias como DANE, MinAgricultura, Fedegan, gremios)
  for (const r of generalResults) {
    if (organic.length >= num) break
    const link = String(r.url || "").trim()
    const title = stripTags(r.title || "")
    const snippet = stripTags(r.content || "")
    if (!accept(link, title, snippet, true)) continue
    organic.push({
      title,
      link,
      snippet,
      date: normalizeDate(r.publishedDate || r.pubdate || "") || undefined,
    })
  }

  const out = { organic: organic.slice(0, num), topStories }
  if (out.organic.length > 0 || out.topStories.length > 0) cacheSet(cacheKey, out, TTL_SEARCH_MS)
  return out
}

function parseResolution(resStr) {
  if (!resStr) return { width: 0, height: 0 }
  const m = String(resStr).match(/(\d+)\s*[x×]\s*(\d+)/i)
  if (!m) return { width: 0, height: 0 }
  return { width: Number(m[1]) || 0, height: Number(m[2]) || 0 }
}

async function handleImages(body) {
  const q = String(body.q || "").trim()
  if (!q) return { images: [] }
  const num = Math.min(Math.max(Number(body.num || 10), 1), 25)

  const cacheKey = `images|${q.toLowerCase()}|${num}`
  const cached = cacheGet(cacheKey)
  if (cached) return cached

  const results = await withUpstreamSlot(() =>
    querySearxng({ q, categories: "images", language: "all" })
  )

  const seen = new Set()
  const images = []
  for (const r of results) {
    const imageUrl = String(r.img_src || "").trim()
    if (!/^https?:\/\//i.test(imageUrl) || seen.has(imageUrl)) continue
    if (/\.svg($|\?)/i.test(imageUrl)) continue
    seen.add(imageUrl)

    let { width, height } = parseResolution(r.resolution)
    // Algunos motores (ej. DDG images / Qwant) no siempre rellenan `resolution`;
    // si viene ausente se estima 600x600 para que el filtro de carousel.ts
    // pueda descargarla y validarla con sharp/modelo multimodal.
    if (width === 0 || height === 0) {
      width = 600
      height = 600
    }

    images.push({
      imageUrl,
      imageWidth: width,
      imageHeight: height,
      title: stripTags(r.title || ""),
    })
    if (images.length >= num) break
  }

  const out = { images }
  if (images.length > 0) cacheSet(cacheKey, out, TTL_IMAGES_MS)
  return out
}

// ------------------------------------------------------------------ server

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`)

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, { ok: true, service: "hancel-search", cacheSize: cache.size })
  }

  if (!authOk(req.headers["x-api-key"])) {
    return sendJson(res, 401, { error: "Unauthorized" })
  }

  if (req.method !== "POST") {
    return sendJson(res, 405, { error: "Method Not Allowed" })
  }

  try {
    const body = await readJsonBody(req)
    if (url.pathname === "/news") {
      return sendJson(res, 200, await handleNews(body))
    }
    if (url.pathname === "/search") {
      return sendJson(res, 200, await handleSearch(body))
    }
    if (url.pathname === "/images") {
      return sendJson(res, 200, await handleImages(body))
    }
    return sendJson(res, 404, { error: "Not Found" })
  } catch (err) {
    console.error(`[hancel-search] Error en ${url.pathname}:`, err)
    return sendJson(res, 500, { error: err instanceof Error ? err.message : "Internal error" })
  }
})

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[hancel-search] Escuchando en :${PORT} -> SearXNG en ${SEARXNG_URL}`)
})
