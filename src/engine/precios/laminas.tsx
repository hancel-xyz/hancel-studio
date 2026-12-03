import { readFile } from "node:fs/promises"
import path from "node:path"
import { ImageResponse } from "next/og"

import { cargarFuente } from "../render/fonts"
import { ALTO, ANCHO } from "../render/theme"
import type { ListaPrecios, PrecioProducto } from "./sandia"
import { FUENTE, fechaEtiqueta, nombreCentral, pesos, porcentajeAbs, rangoSemana, titular } from "./textos"

/**
 * Las laminas de los carruseles de precios de una central.
 *
 * Minimalistas: fondo blanco, tipografia grotesca grande en dos tonos (negro y
 * gris), etiquetas en monoespaciada y lineas finas. Nada de tarjetas ni
 * botones. El unico color es el verde de "¡Atención!" y el de los indicadores
 * (verde si subio, rojo si bajo).
 *
 *   portada  la central y su ciudad en grande, y los dos que mas subieron y
 *            los dos que mas bajaron.
 *   lista    todos los productos, en orden alfabetico, como mucho
 *            `POR_LAMINA` por lamina: foto, nombre, central, precio por kilo
 *            y cuanto subio o bajo.
 *   cierre   la invitacion al portal de precios. Cambia segun la red: en
 *            Instagram el link va en la descripcion; en Facebook, en el
 *            primer comentario.
 *
 * Satori solo entiende flexbox: todo div con hijos lleva `display: flex`.
 */

/** Productos en cada lamina de lista, como mucho. */
export const POR_LAMINA = 8
/** Instagram admite hasta 20 laminas: portada + 18 de lista + cierre. */
const MAX_LISTAS = 18
/** Con muchisimos productos se aprietan hasta este numero por lamina. */
const MAX_POR_LAMINA = 10

const BLANCO = "#FFFFFF"
const TINTA = "#0A0A0A"
const GRIS = "#8A8A8A"
const GRIS_CLARO = "#BDBDBD"
const LINEA = "#E8E8E8"
const VERDE = "#15A04A"
const ROJO = "#DB3A2E"

/** Paleta de la portada estilo noticias (Impacto). */
const NOTI = {
  fondo: "#0B0B0B",
  acento: "#2BB673",
  sube: "#34D387",
  baja: "#FF5A4F",
  suave: "#CFCFCF",
  gris: "#9A9A9A",
  titulo: "Oswald",
} as const

const SANS = "Inter"
const MONO = "JetBrains Mono"
const M = 72

export type Red = "instagram" | "facebook"

/**
 * Formatos de la primera lamina (portada). Las laminas de lista y el cierre
 * son identicos en los dos formatos.
 *
 *   minimalista  portada blanca original con tipografia grotesca.
 *   noticias     portada estilo noticias (Impacto): foto fija de mercado con
 *                degradado, sello blanco, titular con central y ciudad, y
 *                pizarra inferior con los que mas subieron y bajaron.
 */
export const FORMATOS_PORTADA = ["noticias", "minimalista"] as const
export type FormatoPortada = (typeof FORMATOS_PORTADA)[number]

export type DatosLaminas = {
  lista: ListaPrecios
  /** Logo oscuro de la cuenta (para fondo claro), ya descargado (data URI). */
  logo: string | null
  /** Logo claro/blanco de la cuenta (para portada oscura estilo noticias). */
  logoClaro?: string | null
  /** Formato de la portada; las demas laminas no cambian. */
  formatoPortada?: FormatoPortada
  /** Fondo de la portada estilo noticias; si falta, se carga el fijo del disco. */
  fondoPortada?: string | null
  /** Imagen de cada producto, ya reducida (data URI), por slug. */
  imagenes: Record<string, string | null>
  /** El portal de precios, sin protocolo: "usesandia.com". */
  dominio: string
}

let fondoPortadaCache: string | null = null

async function cargarFondoPortada(): Promise<string | null> {
  if (fondoPortadaCache) return fondoPortadaCache
  try {
    const ruta = path.join(process.cwd(), "src", "engine", "precios", "assets", "fondo-portada.jpg")
    const bytes = await readFile(ruta)
    fondoPortadaCache = `data:image/jpeg;base64,${bytes.toString("base64")}`
    return fondoPortadaCache
  } catch {
    return null
  }
}

/**
 * Reparte los productos en laminas de lista, como mucho `POR_LAMINA` en cada
 * una y parejas: 35 productos son 5 laminas de 7, no 4 de 8 y una de 3.
 */
export function repartir(productos: PrecioProducto[]): PrecioProducto[][] {
  let por = POR_LAMINA
  if (Math.ceil(productos.length / por) > MAX_LISTAS) por = Math.min(MAX_POR_LAMINA, Math.ceil(productos.length / MAX_LISTAS))
  const todos = productos.slice(0, por * MAX_LISTAS)
  const laminas = Math.ceil(todos.length / por)
  const grupos: PrecioProducto[][] = []
  let desde = 0
  for (let i = 0; i < laminas; i++) {
    const cuantos = Math.ceil((todos.length - desde) / (laminas - i))
    grupos.push(todos.slice(desde, desde + cuantos))
    desde += cuantos
  }
  return grupos
}

/** Cuantas laminas tiene el carrusel: portada, las de lista y el cierre. */
export const totalLaminas = (l: ListaPrecios) => repartir(l.productos).length + 2

// ------------------------------------------------------------------ piezas

function Triangulo({ sube, lado, color }: { sube: boolean; lado: number; color: string }) {
  return (
    <svg width={lado} height={lado} viewBox="0 0 10 10">
      <path d={sube ? "M5 1 L9.5 9 L0.5 9 Z" : "M5 9 L9.5 1 L0.5 1 Z"} fill={color} />
    </svg>
  )
}

function Foto({ src, nombre, lado }: { src: string | null | undefined; nombre: string; lado: number }) {
  if (!src) return <div style={{ display: "flex", width: lado, height: lado, alignItems: "center", justifyContent: "center", fontFamily: SANS, fontWeight: 600, fontSize: lado * 0.45, color: GRIS_CLARO, flexShrink: 0 }}>{nombre.slice(0, 1)}</div>
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt="" width={lado} height={lado} style={{ width: lado, height: lado, objectFit: "contain", flexShrink: 0 }} />
}

function Logo({ src, alto }: { src: string | null; alto: number }) {
  // El logo de Indice Agro es apaisado (2,08:1).
  const ancho = Math.round(alto * 2.08)
  if (!src) return <div style={{ display: "flex", fontFamily: SANS, fontWeight: 700, fontSize: alto * 0.42, lineHeight: 1, color: TINTA }}>ÍNDICE AGRO</div>
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt="" width={ancho} height={alto} style={{ width: ancho, height: alto, objectFit: "contain", objectPosition: "left center" }} />
}

/** Etiquetas en monoespaciada: "[CORABASTOS][25 NOV 2026]". */
function Mono({ children, tam = 20, color = GRIS }: { children: string; tam?: number; color?: string }) {
  return <div style={{ display: "flex", fontFamily: MONO, fontWeight: 400, fontSize: tam, letterSpacing: 1, color, textTransform: "uppercase" }}>{children}</div>
}

function Lamina({ children }: { children: React.ReactNode }) {
  return <div style={{ display: "flex", flexDirection: "column", position: "relative", width: ANCHO, height: ALTO, background: BLANCO, color: TINTA, fontFamily: SANS, overflow: "hidden" }}>{children}</div>
}

/** Arriba: el logo a la izquierda y etiquetas a la derecha. */
function Cabeza({ logo, derecha, alto = 46 }: { logo: string | null; derecha: string[]; alto?: number }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", padding: `60px ${M}px 0` }}>
      <Logo src={logo} alto={alto} />
      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end" }}>
        {derecha.map((t) => (
          <Mono key={t}>{t}</Mono>
        ))}
      </div>
    </div>
  )
}

/** Abajo: la fuente y la pagina. */
function Pie({ n, total, extra }: { n: number; total: number; extra?: string }) {
  return (
    <div style={{ display: "flex", position: "absolute", left: M, right: M, bottom: 54, justifyContent: "space-between", alignItems: "center" }}>
      <Mono tam={18}>{`Fuente: ${FUENTE}`}</Mono>
      <Mono tam={18} color={TINTA}>{`${extra ? `${extra}   ` : ""}${String(n).padStart(2, "0")}/${String(total).padStart(2, "0")}`}</Mono>
    </div>
  )
}

/** Cuanto cambio un precio: "▲ 23,6 %" en verde, "▼ 20,3 %" en rojo o "Sin cambio". */
function Cambio({ p, tam }: { p: number | null; tam: number }) {
  if (p === null) return <div style={{ display: "flex", fontWeight: 400, fontSize: tam, color: GRIS_CLARO }}>Sin dato anterior</div>
  if (Math.abs(p) < 0.05) return <div style={{ display: "flex", fontWeight: 400, fontSize: tam, color: GRIS }}>Sin cambio</div>
  const sube = p > 0
  const color = sube ? VERDE : ROJO
  return (
    <div style={{ display: "flex", alignItems: "center", fontWeight: 600, fontSize: tam, color }}>
      <div style={{ display: "flex", marginRight: 8 }}>
        <Triangulo sube={sube} lado={Math.round(tam * 0.55)} color={color} />
      </div>
      {porcentajeAbs(p)}
    </div>
  )
}

/** El tamano de un texto para que quepa en `ancho` (aproximado: ~0,58 em por letra en Inter). */
const ajustar = (texto: string, ancho: number, max: number) => Math.min(max, Math.floor(ancho / (texto.length * 0.58)))

// ------------------------------------------------------------------ portada

function Portada({ d, total }: { d: DatosLaminas; total: number }) {
  const l = d.lista
  const c = nombreCentral(l.central)
  const tam = ajustar(c.titulo, ANCHO - 2 * M, 176)
  const hoy = l.periodo === "dia"
  const columna = (ANCHO - 2 * M - 56) / 2
  return (
    <Lamina>
      <Cabeza logo={d.logo} derecha={["[Precios][Mayoristas]", "[Por kilo][COP]"]} alto={60} />

      <div style={{ display: "flex", alignItems: "center", padding: `150px ${M}px 0`, fontSize: 30, fontWeight: 600 }}>
        <div style={{ display: "flex", color: VERDE }}>¡Atención!</div>
        <div style={{ display: "flex", marginLeft: 12 }}>{titular(l)}</div>
        <div style={{ display: "flex", marginLeft: 12, fontWeight: 400, color: GRIS }}>{`· ${hoy ? fechaEtiqueta(l.referencia).toLowerCase() : "lunes a viernes"}`}</div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", padding: `18px ${M}px 0` }}>
        <div style={{ display: "flex", fontWeight: 600, fontSize: tam, lineHeight: 1, letterSpacing: -tam * 0.05 }}>{c.titulo}</div>
        <div style={{ display: "flex", fontWeight: 600, fontSize: tam, lineHeight: 1.04, letterSpacing: -tam * 0.05, color: GRIS_CLARO }}>{`${l.central.ciudad}.`}</div>
      </div>

      <div style={{ display: "flex", justifyContent: "flex-end", padding: `40px ${M}px 0` }}>
        <div style={{ display: "flex", width: 420, fontSize: 27, lineHeight: 1.4, color: TINTA }}>
          {`¿Subió o bajó lo suyo? Busque su producto entre los ${l.productos.length} precios por kilo de hoy.`}
        </div>
      </div>

      <div style={{ display: "flex", justifyContent: "space-between", position: "absolute", left: M, right: M, top: 880 }}>
        <Movidos titulo="Más subieron" productos={l.subieron} imagenes={d.imagenes} ancho={columna} />
        <Movidos titulo="Más bajaron" productos={l.bajaron} imagenes={d.imagenes} ancho={columna} />
      </div>

      <Pie n={1} total={total} extra="Desliza →" />
    </Lamina>
  )
}

function Movidos({ titulo, productos, imagenes, ancho }: { titulo: string; productos: PrecioProducto[]; imagenes: Record<string, string | null>; ancho: number }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", width: ancho }}>
      <div style={{ display: "flex", paddingBottom: 14, borderBottom: `2px solid ${TINTA}` }}>
        <Mono tam={19} color={TINTA}>{titulo}</Mono>
      </div>
      {productos.length === 0 ? (
        <div style={{ display: "flex", paddingTop: 24, fontSize: 24, color: GRIS }}>Ninguno hoy</div>
      ) : (
        productos.map((p) => (
          <div key={p.producto} style={{ display: "flex", alignItems: "center", height: 132, borderBottom: `1px solid ${LINEA}` }}>
            <Foto src={imagenes[p.producto]} nombre={p.nombre} lado={84} />
            <div style={{ display: "flex", flexDirection: "column", marginLeft: 18, flex: 1 }}>
              <div style={{ display: "flex", fontWeight: 600, fontSize: p.nombre.length > 16 ? 24 : 28, letterSpacing: -0.4, lineHeight: 1.15 }}>{p.nombre}</div>
              <div style={{ display: "flex", marginTop: 4, fontSize: 23, color: GRIS }}>{`${pesos(p.precio)} /kg`}</div>
            </div>
            <Cambio p={p.porcentaje} tam={28} />
          </div>
        ))
      )}
    </div>
  )
}

// --------------------------------------------------------- portada noticias

function tamanoTitularNoticias(t: string): number {
  if (t.length <= 32) return 80
  if (t.length <= 40) return 72
  if (t.length <= 46) return 64
  return 58
}

function FilaNoticia({ p, src, borde }: { p: PrecioProducto; src: string | null | undefined; borde: boolean }) {
  const sube = (p.porcentaje ?? 0) >= 0
  const color = p.porcentaje === null ? NOTI.gris : sube ? NOTI.sube : NOTI.baja
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        height: 98,
        borderBottom: borde ? "1px solid rgba(255,255,255,0.14)" : "none",
      }}
    >
      <div
        style={{
          display: "flex",
          width: 66,
          height: 66,
          borderRadius: 14,
          background: "rgba(255,255,255,0.94)",
          alignItems: "center",
          justifyContent: "center",
          padding: 5,
          flexShrink: 0,
        }}
      >
        {src ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={src} alt="" width={56} height={56} style={{ width: 56, height: 56, objectFit: "contain" }} />
        ) : (
          <div style={{ display: "flex", fontFamily: SANS, fontWeight: 700, fontSize: 26, color: "#444" }}>{p.nombre.slice(0, 1)}</div>
        )}
      </div>
      <div style={{ display: "flex", flexDirection: "column", marginLeft: 14, flex: 1 }}>
        <div style={{ display: "flex", fontFamily: SANS, fontWeight: 600, fontSize: p.nombre.length > 16 ? 21 : 23, color: BLANCO, lineHeight: 1.15 }}>
          {p.nombre}
        </div>
        <div style={{ display: "flex", marginTop: 4, fontFamily: SANS, fontSize: 20, color: NOTI.suave }}>{`${pesos(p.precio)} /kg`}</div>
      </div>
      {p.porcentaje === null ? (
        <div style={{ display: "flex", fontFamily: SANS, fontSize: 21, color: NOTI.gris }}>—</div>
      ) : (
        <div style={{ display: "flex", alignItems: "center", fontFamily: SANS, fontWeight: 700, fontSize: 22, color, flexShrink: 0, marginLeft: 10 }}>
          <div style={{ display: "flex", marginRight: 7 }}>
            <Triangulo sube={sube} lado={12} color={color} />
          </div>
          {porcentajeAbs(p.porcentaje)}
        </div>
      )}
    </div>
  )
}

function ColumnaNoticias({
  titulo,
  productos,
  imagenes,
  ancho,
}: {
  titulo: string
  productos: PrecioProducto[]
  imagenes: Record<string, string | null>
  ancho: number
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", width: ancho }}>
      <div style={{ display: "flex", alignItems: "center", paddingBottom: 8 }}>
        <div style={{ display: "flex", fontFamily: NOTI.titulo, fontSize: 22, fontWeight: 600, letterSpacing: 3, textTransform: "uppercase", color: BLANCO }}>
          {titulo}
        </div>
      </div>
      {productos.length === 0 ? (
        <div style={{ display: "flex", paddingTop: 18, fontFamily: SANS, fontSize: 21, color: NOTI.gris }}>Ninguno hoy</div>
      ) : (
        productos.map((p, idx) => <FilaNoticia key={p.producto} p={p} src={imagenes[p.producto]} borde={idx < productos.length - 1} />)
      )}
    </div>
  )
}

/**
 * Portada estilo noticias (Impacto): foto fija de mercado a sangre completa
 * con degradado oscuro, logo blanco, barra verde, titular con central y
 * ciudad, y tabla limpia de los que mas subieron y bajaron. Las laminas de
 * lista y el cierre siguen iguales.
 */
function PortadaNoticias({ d, total, fondo }: { d: DatosLaminas; total: number; fondo: string | null }) {
  const l = d.lista
  const c = nombreCentral(l.central)
  const hoy = l.periodo === "dia"
  const etiqueta = hoy ? `${l.central.ciudad} · ${fechaEtiqueta(l.referencia)}` : `${l.central.ciudad} · ${rangoSemana(l)}`
  const tituloTexto = `${titular(l)} en ${c.titulo}, ${l.central.ciudad}`.toUpperCase()
  const logo = d.logoClaro ?? d.logo ?? null
  const colW = (ANCHO - 120 - 44) / 2

  return (
    <div style={{ display: "flex", flexDirection: "column", position: "relative", width: ANCHO, height: ALTO, background: NOTI.fondo, color: BLANCO, fontFamily: SANS, overflow: "hidden" }}>
      {fondo ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={fondo} alt="" width={ANCHO} height={ALTO} style={{ position: "absolute", top: 0, left: 0, width: ANCHO, height: ALTO, objectFit: "cover" }} />
      ) : null}
      <div
        style={{
          display: "flex",
          position: "absolute",
          top: 0,
          left: 0,
          width: ANCHO,
          height: ALTO,
          backgroundImage:
            "linear-gradient(180deg, rgba(0,0,0,0.56) 0%, rgba(0,0,0,0.06) 22%, rgba(0,0,0,0.18) 36%, rgba(11,11,11,0.88) 54%, rgba(11,11,11,0.98) 74%, #0B0B0B 100%)",
        }}
      />

      <div
        style={{
          display: "flex",
          position: "absolute",
          top: 54,
          left: 60,
          fontFamily: MONO,
          fontSize: 18,
          letterSpacing: 1.5,
          color: "rgba(255,255,255,0.85)",
          textTransform: "uppercase",
        }}
      >
        PRECIOS MAYORISTAS · POR KILO COP
      </div>
      <div
        style={{
          display: "flex",
          position: "absolute",
          top: 52,
          right: 60,
          fontFamily: NOTI.titulo,
          fontSize: 28,
          fontWeight: 500,
          letterSpacing: 2,
          color: BLANCO,
        }}
      >
        {`01 / ${String(total).padStart(2, "0")}`}
      </div>

      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", marginTop: "auto", padding: "0 60px 44px" }}>
        {logo ? (
          <div style={{ display: "flex", width: 212, height: 92, alignItems: "center", justifyContent: "center" }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={logo} alt="" width={212} height={101} style={{ width: 212, height: 101, objectFit: "contain" }} />
          </div>
        ) : (
          <div style={{ display: "flex", fontFamily: SANS, fontWeight: 700, fontSize: 42, letterSpacing: 2, color: BLANCO }}>ÍNDICE AGRO</div>
        )}
        <div style={{ display: "flex", marginTop: 22, fontFamily: NOTI.titulo, fontSize: 26, fontWeight: 500, letterSpacing: 5, textTransform: "uppercase", color: NOTI.acento }}>
          {etiqueta}
        </div>
        <div style={{ display: "flex", width: 420, height: 7, background: NOTI.acento, marginTop: 18, marginBottom: 22 }} />
        <div
          style={{
            display: "flex",
            textAlign: "center",
            justifyContent: "center",
            fontFamily: NOTI.titulo,
            fontWeight: 700,
            fontSize: tamanoTitularNoticias(tituloTexto),
            lineHeight: 1.06,
            letterSpacing: 0.5,
            padding: "0 16px",
          }}
        >
          {tituloTexto}
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", width: ANCHO - 120, marginTop: 42 }}>
          <ColumnaNoticias titulo="Más subieron" productos={l.subieron} imagenes={d.imagenes} ancho={colW} />
          <ColumnaNoticias titulo="Más bajaron" productos={l.bajaron} imagenes={d.imagenes} ancho={colW} />
        </div>

        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            width: ANCHO - 120,
            marginTop: 22,
            paddingTop: 16,
            borderTop: "1px solid rgba(255,255,255,0.12)",
          }}
        >
          <div style={{ display: "flex", fontFamily: MONO, fontSize: 17, letterSpacing: 1, color: NOTI.gris, textTransform: "uppercase" }}>
            {`Fuente: ${FUENTE} · ${l.productos.length} productos`}
          </div>
          <div style={{ display: "flex", fontFamily: NOTI.titulo, fontSize: 22, fontWeight: 500, letterSpacing: 2, color: BLANCO, textTransform: "uppercase" }}>
            DESLIZA PARA VER TODOS →
          </div>
        </div>
      </div>
    </div>
  )
}

// -------------------------------------------------------------------- lista

function Lista({ d, grupo, n, total }: { d: DatosLaminas; grupo: PrecioProducto[]; n: number; total: number }) {
  const l = d.lista
  const c = nombreCentral(l.central)
  // Las filas llenan el alto disponible (con pocos productos, sin pasar de 124 px).
  const alto = Math.min(124, Math.floor(880 / grupo.length))
  const lado = Math.min(84, alto - 30)
  const primero = grupo[0]?.nombre ?? ""
  const ultimo = grupo[grupo.length - 1]?.nombre ?? ""
  return (
    <Lamina>
      <Cabeza logo={d.logo} derecha={[`[${c.titulo}][${fechaEtiqueta(l.referencia)}]`]} />

      <div style={{ display: "flex", flexDirection: "column", padding: `52px ${M}px 0` }}>
        <div style={{ display: "flex", fontWeight: 600, fontSize: 64, letterSpacing: -2.6, lineHeight: 1.02 }}>{titular(l)}</div>
        <div style={{ display: "flex", fontWeight: 600, fontSize: 64, letterSpacing: -2.6, lineHeight: 1.02, color: GRIS_CLARO }}>{`${primero} — ${ultimo}`}</div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", padding: `34px ${M}px 0` }}>
        <div style={{ display: "flex", justifyContent: "space-between", paddingBottom: 12, borderBottom: `2px solid ${TINTA}` }}>
          <Mono tam={18}>Producto</Mono>
          <Mono tam={18}>Precio por kilo · cambio</Mono>
        </div>
        {grupo.map((p) => (
          <div key={p.producto} style={{ display: "flex", alignItems: "center", height: alto, borderBottom: `1px solid ${LINEA}` }}>
            <Foto src={d.imagenes[p.producto]} nombre={p.nombre} lado={lado} />
            <div style={{ display: "flex", flexDirection: "column", marginLeft: 22, flex: 1 }}>
              <div style={{ display: "flex", fontWeight: 600, fontSize: p.nombre.length > 22 ? 30 : 34, letterSpacing: -0.6, lineHeight: 1.1 }}>{p.nombre}</div>
              <div style={{ display: "flex", marginTop: 4, fontSize: 22, color: GRIS }}>{`${c.titulo} · ${l.central.ciudad}`}</div>
            </div>
            <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end" }}>
              <div style={{ display: "flex", fontWeight: 600, fontSize: 36, letterSpacing: -0.8 }}>{pesos(p.precio)}</div>
              <div style={{ display: "flex", marginTop: 2 }}>
                <Cambio p={p.porcentaje} tam={24} />
              </div>
            </div>
          </div>
        ))}
      </div>

      <Pie n={n} total={total} />
    </Lamina>
  )
}

// ------------------------------------------------------------------- cierre

function Cierre({ d, total, red }: { d: DatosLaminas; total: number; red: Red }) {
  const l = d.lista
  const c = nombreCentral(l.central)
  const tamDominio = ajustar(d.dominio, ANCHO - 2 * M, 88)
  return (
    <Lamina>
      <Cabeza logo={d.logo} derecha={["[Portal][De precios]", "[Todas las centrales]"]} />

      <div style={{ display: "flex", flexDirection: "column", padding: `250px ${M}px 0` }}>
        <div style={{ display: "flex", fontWeight: 600, fontSize: 104, letterSpacing: -5, lineHeight: 1.02 }}>¿Y el precio de</div>
        <div style={{ display: "flex", fontWeight: 600, fontSize: 104, letterSpacing: -5, lineHeight: 1.02 }}>lo que usted</div>
        <div style={{ display: "flex", fontWeight: 600, fontSize: 104, letterSpacing: -5, lineHeight: 1.02, color: GRIS_CLARO }}>compra o vende?</div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", padding: `70px ${M}px 0` }}>
        <Mono tam={20}>Consúltelo en el portal de precios</Mono>
        <div style={{ display: "flex", alignSelf: "flex-start", marginTop: 14, paddingBottom: 6, borderBottom: `4px solid ${TINTA}`, fontWeight: 600, fontSize: tamDominio, letterSpacing: -tamDominio * 0.04, lineHeight: 1.05 }}>{d.dominio}</div>
        <div style={{ display: "flex", marginTop: 22 }}>
          <Mono tam={22} color={TINTA}>{red === "instagram" ? "[↓ Link en la descripción]" : "[↓ Link en el primer comentario]"}</Mono>
        </div>
      </div>

      <div style={{ display: "flex", justifyContent: "flex-end", padding: `70px ${M}px 0` }}>
        <div style={{ display: "flex", flexDirection: "column", width: 440, fontSize: 26, lineHeight: 1.4 }}>
          <div style={{ display: "flex" }}>{`Publicamos los precios de ${c.texto} cada día. Síganos y guarde este post.`}</div>
          <div style={{ display: "flex", marginTop: 16, color: GRIS }}>¿Qué precio quiere que revisemos? Escríbanos.</div>
        </div>
      </div>

      <Pie n={total} total={total} />
    </Lamina>
  )
}

// ------------------------------------------------------------------- render

async function dibujar(vista: React.ReactElement, conOswald = false): Promise<Buffer> {
  const fuentes = [
    ...(await cargarFuente("Inter")),
    ...(await cargarFuente("JetBrainsMono")),
    ...(conOswald ? await cargarFuente("Oswald") : []),
  ]
  const r = new ImageResponse(vista, { width: ANCHO, height: ALTO, fonts: fuentes })
  return Buffer.from(await r.arrayBuffer())
}

/** Dibuja solo la primera lamina (portada), segun el formato elegido. */
export async function dibujarPortada(d: DatosLaminas, total?: number): Promise<Buffer> {
  const nTotal = total ?? totalLaminas(d.lista)
  const formato = d.formatoPortada ?? "noticias"
  if (formato === "minimalista") {
    return dibujar(<Portada d={d} total={nTotal} />)
  }
  const fondo = d.fondoPortada ?? (await cargarFondoPortada())
  return dibujar(<PortadaNoticias d={d} total={nTotal} fondo={fondo} />, true)
}

/**
 * Todas las laminas. La ultima cambia segun la red (el link esta en la
 * descripcion en Instagram y en el primer comentario en Facebook), asi que se
 * dibuja dos veces; las demas son las mismas para las dos.
 */
export async function dibujarCarrusel(d: DatosLaminas): Promise<{ comunes: Buffer[]; cierreInstagram: Buffer; cierreFacebook: Buffer }> {
  const grupos = repartir(d.lista.productos)
  const total = grupos.length + 2
  const comunes: Buffer[] = [await dibujarPortada(d, total)]
  for (const [i, g] of grupos.entries()) comunes.push(await dibujar(<Lista d={d} grupo={g} n={i + 2} total={total} />))
  return {
    comunes,
    cierreInstagram: await dibujar(<Cierre d={d} total={total} red="instagram" />),
    cierreFacebook: await dibujar(<Cierre d={d} total={total} red="facebook" />),
  }
}
