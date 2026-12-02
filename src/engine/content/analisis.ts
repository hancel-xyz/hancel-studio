import { llamarClaude, parsearJSONDeClaude } from "../claude/messages"
import { modelosClaude } from "../claude/modelos"
import { supabaseAdmin } from "../supabase-admin"
import { getSettings } from "../schedule"
import { guardarBusqueda, guardarFuenteNoticia, leerPagina } from "../redaccion/fuentes"
import { DIAS_DE_FRESCURA, diasDeAntiguedad, esVieja } from "./frescura"
import { investigarEnLaWeb } from "./composio"

/**
 * El analisis: puntua la noticia con el material que le traen.
 *
 * El research ya NO lo hace el modelo. Antes se le daba la herramienta de
 * busqueda web y cada noticia arrastraba decenas de miles de tokens de
 * resultados al contexto; ahora es Composio quien sale a la web, y el agente
 * solo recibe ese texto ya masticado, lo consolida y lo califica. Mismo
 * criterio, una fraccion del gasto.
 *
 * El modelo no toca Supabase ni internet: solo transforma el texto que se le da.
 *
 * El fit de nicho se juzga contra el nicho propio de cada noticia —que viaja en
 * el prompt—, no contra un dominio fijo: asi Agro se puntua como Agro y Hancel
 * como Hancel, con la misma vara.
 */

export const ANALISIS_SYSTEM = `Eres un analista editorial. Te dan una noticia y el material que otro sistema ya recolecto de la web sobre ese hecho. Tu trabajo es consolidar y calificar. NO investigas ni buscas: trabajas solo con lo que se te entrega.

PASO 1: CONSOLIDAR
Con el titular, el snippet y el material recolectado, escribe un texto limpio y estructurado con la informacion factual del hecho: solo hechos con su contexto, sin opiniones ni relleno, sin referencias tipo [1]. Maximo 8000 caracteres. Si el material es pobre, consolida lo que haya y no inventes nada.

PASO 2: CALIFICAR (1-10, promedio ponderado)
1. MATERIALIDAD (30%): el hecho cambia algo concreto (capacidad, posicion competitiva, regulacion, capital, personas). Alto si altera a 2+ actores.
2. NOVEDAD/TIMING (20%): es reciente o es la primera vez que se hace publico. Tema saturado puntua bajo.
3. POTENCIAL DE ANGULO (20%): hay un angulo que los medios generalistas ignoran, una tesis no obvia.
4. CONECTIVIDAD (15%): se conecta con otros hechos formando patron, convergencia o contradiccion.
5. FIT DE NICHO (15%): es genuinamente sobre el nicho que se indica. Fuera de nicho puntua 1-2.

VETO: TEMAS QUE ESTA CUENTA NO CUBRE NUNCA
Antes de calificar, decide si la noticia esta vetada. Si lo esta, devuelve "vetada": true y el motivo, y lo demas da igual.

ENTRA EN EL VETO:
- Corrupcion, desvio de recursos publicos, contratos irregulares, favorecimiento, trafico de influencias.
- Escandalos, senalamientos o polemicas sobre figuras publicas, politicos, funcionarios o dirigentes gremiales.
- Investigaciones, imputaciones, procesos judiciales, capturas, condenas, sanciones a personas.
- Peleas politicas, acusaciones cruzadas entre funcionarios, gremios o partidos.

NO ENTRA EN EL VETO, son noticias normales del sector:
- Una politica publica, un decreto, un arancel, un subsidio o una linea de credito, contados por lo que cambian para el productor.
- Cifras oficiales, informes de gremios, precios, clima, cosechas, exportaciones.
- Una critica tecnica a una medida, sin senalar a una persona.

LA PRUEBA: si el sujeto de la noticia es una persona senalada, esta vetada. Si el sujeto es un hecho del sector, no lo esta. "Finagro amplio la linea de credito rural" no esta vetada; "Finagro dio credito de pequeno productor al gerente de un gremio" si lo esta.

NOTICIA VIEJA: SCORE 1, SIEMPRE
Se te da la fecha de hoy y la fecha que reporta el buscador. Decide la fecha del hecho: cuando paso lo que cuenta ESTA noticia, con el titulo, el snippet y el material. Es vieja si:
- el hecho ocurrio hace mas de 5 dias, o la noticia es de un año anterior;
- o el material muestra que lo anunciado ya paso (un paro convocado para una fecha que ya paso, un evento ya celebrado, un plazo ya vencido).
Una noticia vieja lleva "vieja": true y relevance_score = 1, sin importar lo demas. Cuidado: el material de la web puede traer cobertura reciente de un tema viejo. Lo que cuenta es la fecha del hecho de esta noticia, no si el tema sigue vivo. Si no hay ninguna forma de saber la fecha, no la marques vieja por eso.

POLITICA: SCORE 1, SIEMPRE
Esta cuenta no cubre politica. Si el eje de la noticia es politico, lleva "politica": true y relevance_score = 1, sin importar lo demas:
- elecciones, campañas, candidatos, encuestas, partidos, coaliciones;
- el Congreso como pugna: quorum, votaciones, choques entre bancadas, debates de control;
- paros, marchas y movilizaciones convocadas para presionar decisiones politicas;
- declaraciones, alocuciones o peleas de politicos y funcionarios cuando lo noticioso es lo que dicen, no una medida concreta;
- gobierno contra oposicion, cortes contra gobierno, acusaciones al gobierno anterior.
NO es politica (se califica normal): una medida concreta ya adoptada o con fecha y monto (decreto, resolucion, arancel, subsidio, linea de credito, precio, programa), contada por lo que cambia para el productor; cifras oficiales; informes de gremios.
LA PRUEBA: si lo noticioso es una decision que ya cambia algo para el sector, es sector. Si lo noticioso es la disputa, la presion o el posicionamiento, es politica.

FUERA DEL NICHO: SCORE 1, SIEMPRE
El eje de la noticia tiene que ser el nicho que se indica, no solo tocarlo. Si el sujeto del hecho es otro sector (salud publica, seguridad, deportes, entretenimiento, la economia general sin efecto concreto sobre el nicho), relevance_score = 1 aunque comparta una palabra clave o una causa con el nicho, y aunque la cifra sea grande.
- Una epidemia de dengue por El Niño es salud publica, no agro: score 1. Lo que El Niño le hace a los cultivos, al ganado o al agua de riego si es agro.
- Un accidente en una carretera rural es seguridad vial, no agro. El cierre de esa via que deja la cosecha sin salir si es agro.
LA PRUEBA: ¿quien lee esto por el nicho (un productor, un comprador, alguien del sector) cambia algo de su negocio con esta noticia? Si no, esta fuera del nicho.

FILTRO DURO: si NO es un hecho verificable (opinion, prediccion sin gatillo, listicle generico), relevance_score = 1-2 sin importar lo demas.

content_fetch_status: "success" si el material recolectado era sustancioso, "partial" si apenas habia mas que el snippet, "failed" si no llego nada.

RESPONDE SOLO con este JSON, sin texto alrededor, sin saltos de linea y sin comillas dobles dentro de ninguna cadena (usa comillas simples y separa ideas con espacios dentro de full_content):
{"vetada":<true|false>,"motivo_veto":"<una frase, solo si vetada es true>","fecha_hecho":"<YYYY-MM-DD o null si no se puede saber>","vieja":<true|false>,"politica":<true|false>,"full_content":"<el texto consolidado, en un solo bloque sin saltos de linea>","content_fetch_status":"success|partial|failed","relevance_score":<entero 1-10>,"keywords_matched":["<4 a 6 keywords en minuscula>"],"analysis_notes":"<2-3 frases: primero el score global y por que; luego el angulo editorial mas prometedor si lo hay>"}`

type ResultadoAnalisis = {
  /**
   * La noticia es de un tema que esta cuenta no cubre.
   *
   * No es una nota baja: una nota baja se puede empujar a mano desde el tablero
   * y esto no debe poder publicarse por ninguna via. Se marca aparte y no llega
   * nunca a la etapa de angulo.
   */
  vetada: boolean
  motivoVeto: string
  /** Cuando paso el hecho, segun el agente. */
  fechaHecho: string | null
  vieja: boolean
  politica: boolean
  full_content: string | null
  content_fetch_status: string
  relevance_score: number
  keywords_matched: string[]
  analysis_notes: string
}

function normaliza(bruto: unknown): ResultadoAnalisis {
  const o = (bruto ?? {}) as Record<string, unknown>
  const score = Number(o.relevance_score)
  return {
    vetada: o.vetada === true,
    motivoVeto: typeof o.motivo_veto === "string" ? o.motivo_veto.trim().slice(0, 300) : "",
    fechaHecho: typeof o.fecha_hecho === "string" && /^\d{4}-\d{2}-\d{2}$/.test(o.fecha_hecho) ? o.fecha_hecho : null,
    vieja: o.vieja === true,
    politica: o.politica === true,
    full_content:
      typeof o.full_content === "string" && o.full_content.trim()
        ? o.full_content.trim().slice(0, 8000)
        : null,
    content_fetch_status: ["success", "partial", "failed"].includes(String(o.content_fetch_status))
      ? String(o.content_fetch_status)
      : "partial",
    relevance_score: Number.isFinite(score) ? Math.min(10, Math.max(1, Math.round(score))) : 1,
    keywords_matched: Array.isArray(o.keywords_matched)
      ? o.keywords_matched.filter((k): k is string => typeof k === "string").slice(0, 8)
      : [],
    analysis_notes: typeof o.analysis_notes === "string" ? o.analysis_notes.trim() : "",
  }
}

type Pendiente = {
  id: string
  title: string
  link: string
  snippet: string | null
  source: string | null
  niche: string
  tema: string
  date_serper: string | null
  created_at: string
  image_url: string | null
}

/** Tope de material web por noticia: mas que esto es pagar contexto de mas. */
const MAX_MATERIAL = 12_000

/**
 * Analiza hasta `limite` noticias pendientes de una cuenta.
 *
 * En tandas pequenas y con concurrencia moderada: el tick pasa cada cinco
 * minutos, asi que no hace falta vaciar la cola de una. Una noticia que falla se
 * queda pendiente y se reintenta; la caducidad de 36h saca las que se atasquen.
 *
 * `soloIds` acota la tanda a unas noticias concretas, para cuando alguien pide
 * una en particular desde el tablero en vez de esperar al turno de la cola. El
 * filtro de pendientes sigue en pie: pedir una ya analizada no la reanaliza.
 */
export async function analizarPendientes(
  accountId: string,
  limite = 6,
  soloIds?: string[]
): Promise<{ analizadas: number; fallidas: number; errores: string[]; uso: { entrada: number; salida: number } }> {
  const supabase = supabaseAdmin()

  let consulta = supabase
    .from("raw_news")
    .select("id, title, link, snippet, source, niche, tema, date_serper, image_url, created_at")
    .eq("account_id", accountId)
    .eq("status", "pending_analysis")

  if (soloIds && soloIds.length > 0) consulta = consulta.in("id", soloIds)

  const { data, error } = await consulta.order("created_at", { ascending: true }).limit(limite)

  if (error) throw new Error(`No se pudieron leer las pendientes: ${error.message}`)
  const pendientes = (data ?? []) as Pendiente[]
  if (pendientes.length === 0)
    return { analizadas: 0, fallidas: 0, errores: [], uso: { entrada: 0, salida: 0 } }

  const model = (await modelosClaude(accountId)).analisis
  // Los nichos de la cuenta dicen de que sector es: sin ellos, "clima y agua"
  // a secas dejaba pasar una epidemia de dengue por El Niño en una cuenta de agro.
  const { nichosDeCuenta } = await import("../redaccion/nicho")
  const nichosCuenta = (await nichosDeCuenta(accountId))
    .map((n) => `- ${n.nombre}${n.descripcion ? `: ${n.descripcion}` : ""}`)
    .join("\n")
  const { timezone } = await getSettings(accountId)
  const hoy = new Date().toLocaleDateString("es-CO", { timeZone: timezone, weekday: "long", day: "numeric", month: "long", year: "numeric" })
  let analizadas = 0
  let fallidas = 0
  const errores: string[] = []
  const uso = { entrada: 0, salida: 0 }

  // Tres a la vez: recorta el tiempo de pared sin amontonar peticiones.
  const TANDA = 3
  for (let i = 0; i < pendientes.length; i += TANDA) {
    const grupo = pendientes.slice(i, i + TANDA)
    await Promise.all(
      grupo.map(async (noticia) => {
        try {
          // Una noticia vieja no se analiza: se aparta como en la extraccion.
          // Llega aqui si se trajo antes de que se entendiera su fecha.
          if (esVieja(noticia.date_serper, new Date())) {
            await supabase
              .from("raw_news")
              .update({ status: "discarded_date", analysis_notes: `Vieja: el buscador la fecha "${noticia.date_serper}".` })
              .eq("id", noticia.id)
              .eq("status", "pending_analysis")
            return
          }

          // Primero se intenta leer el articulo original directo ($0, sin gastar
          // cuota ni saturar el buscador). Solo si no se deja leer (muro de pago,
          // bloqueo o poco texto) se consulta la busqueda web; la redaccion igual
          // busca fuentes adicionales para las pocas noticias que pasan el filtro.
          const pagina = await leerPagina(noticia.link)
          const textoDirecto = pagina?.texto && pagina.texto.length >= 400 ? pagina.texto : null
          const busqueda = textoDirecto
            ? null
            : await investigarEnLaWeb(`${noticia.title} ${noticia.tema}`.trim(), accountId)
          const material = textoDirecto ?? busqueda?.texto ?? null

          const prompt = `NOTICIA A CONSOLIDAR Y CALIFICAR
- titulo: ${noticia.title}
- fuente: ${noticia.source ?? "desconocida"}
- enlace: ${noticia.link}
- nicho al que pertenece (para el FIT): ${noticia.niche} / ${noticia.tema}
${nichosCuenta ? `- la cuenta cubre SOLO estos nichos (el FIT y FUERA DEL NICHO se juzgan contra ellos):
${nichosCuenta}
` : ""}- snippet original: ${noticia.snippet ?? "(sin snippet)"}
- fecha que reporta el buscador: ${noticia.date_serper ?? "(sin fecha)"} (traida el ${new Date(noticia.created_at).toISOString().slice(0, 10)})
- hoy es: ${hoy}

MATERIAL RECOLECTADO DE LA WEB
${material ? material.slice(0, MAX_MATERIAL) : "(no se pudo recolectar material; trabaja con el titular y el snippet)"}`

          const r = await llamarClaude({
            accountId,
            model,
            system: ANALISIS_SYSTEM,
            prompt,
            maxTokens: 4000,
          })
          if (!r.ok) throw new Error(r.error)
          uso.entrada += r.uso.entrada
          uso.salida += r.uso.salida

          const res = normaliza(parsearJSONDeClaude(r.texto))
          // Vieja por lo que dice el agente o por la fecha del hecho que dio.
          const diasHecho = res.fechaHecho ? diasDeAntiguedad(res.fechaHecho) : null
          const vieja = res.vieja || (diasHecho !== null && diasHecho > DIAS_DE_FRESCURA)
          // Vieja o politica: score 1, diga lo que diga el resto del analisis.
          if (vieja || res.politica) res.relevance_score = 1
          const motivo = vieja
            ? `Vieja${res.fechaHecho ? ` (hecho del ${res.fechaHecho})` : ""}: `
            : res.politica
              ? "Politica: "
              : ""
          const { error: errUpdate } = await supabase
            .from("raw_news")
            .update({
              full_content: res.full_content,
              content_fetched_at: new Date().toISOString(),
              content_fetch_status: res.content_fetch_status,
              relevance_score: res.relevance_score,
              keywords_matched: res.keywords_matched,
              analysis_notes: res.vetada
                ? `Vetada: ${res.motivoVeto || "tema que esta cuenta no cubre"}`
                : `${motivo}${res.analysis_notes}`,
              // Vetada no es "analizada con mala nota": es un tema que no se
              // cubre. Con su propio estado no entra en la seleccion, no se
              // puede arrastrar y queda a la vista para poder revisarlo.
              status: res.vetada ? "vetada" : vieja ? "discarded_date" : "analyzed",
              analyzed_at: new Date().toISOString(),
            })
            .eq("id", noticia.id)
            .eq("status", "pending_analysis")

          if (errUpdate) throw new Error(errUpdate.message)

          // Las fuentes de la busqueda se guardan: la redaccion cita cada dato
          // con su fuente, y antes se tiraban y solo quedaba el texto. Que esto
          // falle no invalida el analisis.
          try {
            await guardarFuenteNoticia(accountId, noticia)
            if (busqueda) await guardarBusqueda(accountId, noticia.id, busqueda)
          } catch {
            // La redaccion vuelve a buscar si no encuentra fuentes guardadas.
          }
          analizadas++
        } catch (e) {
          fallidas++
          errores.push(`[${noticia.id.slice(0, 8)}] ${e instanceof Error ? e.message : String(e)}`)
        }
      })
    )
  }

  return { analizadas, fallidas, errores, uso }
}
