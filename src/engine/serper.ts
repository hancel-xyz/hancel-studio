import { secretosDe, type ProveedorBusqueda } from "./secretos"
import { RESULTS_PER_SEARCH, type SearchSpec, ventanaValida } from "./config"

const SERPER_BASE_URL = "https://google.serper.dev"

/** Forma de cada resultado en la respuesta de noticias (Serper / Hancel Search). */
export type SerperNewsItem = {
  title?: string
  link?: string
  snippet?: string
  date?: string
  source?: string
  imageUrl?: string
}

export function hancelSearchDisponible(): boolean {
  return Boolean(process.env.HANCEL_SEARCH_URL?.trim() && process.env.HANCEL_SEARCH_API_KEY?.trim())
}

type DestinoBusqueda = {
  proveedor: ProveedorBusqueda
  etiqueta: string
  baseUrl: string
  apiKey: string
}

/**
 * Resuelve contra que buscador habla una empresa:
 * - `hancel_search`: servicio propio de Hancel (URL y API key en el entorno).
 * - `serper`: clave propia de la empresa en `account_secrets`.
 */
async function destinoBusqueda(accountId: string): Promise<DestinoBusqueda> {
  const s = await secretosDe(accountId)
  if (s.search_provider === "hancel_search") {
    const baseUrl = process.env.HANCEL_SEARCH_URL?.trim().replace(/\/+$/, "")
    const key = process.env.HANCEL_SEARCH_API_KEY?.trim()
    if (!baseUrl || !key) {
      throw new Error("Falta configurar HANCEL_SEARCH_URL o HANCEL_SEARCH_API_KEY en el servidor.")
    }
    return { proveedor: "hancel_search", etiqueta: "Hancel Search", baseUrl, apiKey: key }
  }

  const key = s.serper_api_key?.trim()
  if (!key) {
    throw new Error("Falta la clave de Serper. Ponla en Configuracion, en Conexiones, o cambia a Hancel Search.")
  }
  return { proveedor: "serper", etiqueta: "Serper", baseUrl: SERPER_BASE_URL, apiKey: key }
}

/**
 * Ejecuta una busqueda de noticias en el proveedor configurado de la empresa
 * (Hancel Search o Serper).
 *
 * Lanza si la respuesta no es 2xx: quien orquesta decide si una busqueda caida
 * tumba la corrida entera o solo se salta (ver `ingest.ts`, que las aisla).
 */
export async function searchNews(
  accountId: string,
  spec: SearchSpec,
  signal?: AbortSignal
): Promise<SerperNewsItem[]> {
  const destino = await destinoBusqueda(accountId)

  // Serper corta a 5 peticiones por segundo y devuelve 429. Aun con la
  // concurrencia limitada de la ingesta, una rafaga puede rozar el limite, asi
  // que un 429 no es un fallo definitivo: se espera y se reintenta. Tres
  // intentos con espera creciente (0,6s, 1,2s, 2,4s) cubren de sobra un pico.
  for (let intento = 0; intento < 3; intento++) {
    const response = await fetch(`${destino.baseUrl}/news`, {
      method: "POST",
      headers: { "X-API-KEY": destino.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        q: spec.q,
        num: spec.num ?? RESULTS_PER_SEARCH,
        tbs: ventanaValida(spec.freshness),
        hl: spec.hl,
        gl: spec.gl,
      }),
      signal: signal ?? AbortSignal.timeout(25_000),
    })

    if (response.status === 429 && intento < 2) {
      await new Promise((r) => setTimeout(r, 600 * 2 ** intento))
      continue
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => "")
      throw new Error(
        `${destino.etiqueta} respondio ${response.status} para "${spec.q}": ${detail.slice(0, 300)}`
      )
    }

    const payload = (await response.json()) as { news?: SerperNewsItem[] }
    return payload.news ?? []
  }

  throw new Error(`${destino.etiqueta} sigue con 429 para "${spec.q}" tras 3 intentos.`)
}

// ------------------------------------------------------------------ web

export type ResultadoWeb = { titulo: string; url: string; extracto: string; fecha: string | null; medio: string | null; imagen: string | null }

/**
 * Busqueda web (resultados organicos y, si vienen, las noticias del bloque
 * "Top stories"). Usa el buscador configurado de la cuenta (Hancel Search o
 * Serper). `[]` si falla: el analisis sigue con el titular y el snippet.
 */
export async function buscarWebSerper(accountId: string, consulta: string, signal?: AbortSignal): Promise<ResultadoWeb[]> {
  try {
    const destino = await destinoBusqueda(accountId)
    const response = await fetch(`${destino.baseUrl}/search`, {
      method: "POST",
      headers: { "X-API-KEY": destino.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ q: consulta.slice(0, 250), num: 10, gl: "co", hl: "es" }),
      signal: signal ?? AbortSignal.timeout(20_000),
    })
    if (!response.ok) return []
    const datos = (await response.json().catch(() => null)) as {
      organic?: { title?: string; link?: string; snippet?: string; date?: string }[]
      topStories?: { title?: string; link?: string; source?: string; date?: string; imageUrl?: string }[]
    } | null
    const vistos = new Set<string>()
    const salida: ResultadoWeb[] = []
    const meter = (r: ResultadoWeb) => {
      if (!/^https?:\/\//.test(r.url) || vistos.has(r.url) || !r.titulo) return
      vistos.add(r.url)
      salida.push(r)
    }
    for (const o of datos?.organic ?? []) meter({ titulo: o.title?.trim() ?? "", url: o.link?.trim() ?? "", extracto: o.snippet?.trim() ?? "", fecha: o.date?.trim() || null, medio: null, imagen: null })
    for (const t of datos?.topStories ?? []) meter({ titulo: t.title?.trim() ?? "", url: t.link?.trim() ?? "", extracto: "", fecha: t.date?.trim() || null, medio: t.source?.trim() || null, imagen: t.imageUrl?.trim() || null })
    return salida.slice(0, 10)
  } catch {
    return []
  }
}

// ------------------------------------------------------------------ imagenes

export type ImagenEncontrada = {
  url: string
  ancho: number
  alto: number
  titulo: string
}

/**
 * Busca una imagen concreta: un logo, un producto, una persona, un objeto.
 *
 * Pexels no vale para esto. Es un banco de fotos de stock: sabe de "cafetal" y
 * de "vacas", pero no de "logo de Fedegan" ni de "Decreto 1138", y ante una
 * busqueda que no entiende devuelve algo bonito y ajeno. Aqui hace falta lo
 * contrario, la cosa exacta de la que habla la noticia.
 *
 * Usa el buscador configurado de la empresa (Hancel Search o Serper). Se piden
 * varias y se filtra: las muy pequeñas se ven rotas al ampliarlas y las muy
 * apaisadas no encajan en un circulo.
 */
const BANCOS_CON_MARCA =
  /(shutterstock|istockphoto|gettyimages|alamy|dreamstime|depositphotos|123rf|adobestock|stock\.adobe|bigstockphoto|canstockphoto|agefotostock|vecteezy|freepik|colourbox|pond5|stocksy)\./i

export async function searchImage(
  accountId: string,
  consulta: string,
  signal?: AbortSignal
): Promise<ImagenEncontrada[]> {
  const destino = await destinoBusqueda(accountId)
  const response = await fetch(`${destino.baseUrl}/images`, {
    method: "POST",
    headers: {
      "X-API-KEY": destino.apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ q: consulta, num: 10 }),
    signal: signal ?? AbortSignal.timeout(15_000),
  })

  if (!response.ok) return []

  const datos = (await response.json().catch(() => null)) as {
    images?: { imageUrl?: string; imageWidth?: number; imageHeight?: number; title?: string }[]
  } | null

  return (datos?.images ?? [])
    .map((i) => ({
      url: i.imageUrl ?? "",
      ancho: i.imageWidth ?? 0,
      alto: i.imageHeight ?? 0,
      titulo: i.title ?? "",
    }))
    .filter((i) => {
      if (!/^https?:\/\//.test(i.url)) return false
      // El SVG se descarta: Satori solo dibuja mapas de bits.
      if (/\.svg($|\?)/i.test(i.url)) return false
      // Los bancos de pago sirven la vista previa con su marca de agua encima.
      if (BANCOS_CON_MARCA.test(i.url)) return false
      if (i.ancho < 200 || i.alto < 200) return false
      // Dentro de un circulo, algo mas ancho que 2:1 se recorta hasta no
      // reconocerse. Se prefiere lo cuadrado.
      const proporcion = i.ancho / i.alto
      return proporcion > 0.45 && proporcion < 2.2
    })
}
