"use client"

import * as React from "react"

import {
  guardarClaveSerper,
  guardarProveedorBusqueda,
  type EstadoSerper,
} from "@/app/cuenta/actions"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"

/**
 * El proveedor de busqueda de noticias, investigacion e imagenes de la empresa:
 * puede elegir entre Hancel Search (motor propio, sin clave por empresa) o
 * Serper (con clave propia de serper.dev).
 */
export function SerperConnection({ estado }: { estado: EstadoSerper }) {
  const [proveedor, setProveedor] = React.useState<"serper" | "hancel_search">(estado.proveedor)
  const [clave, setClave] = React.useState("")
  const [pending, startTransition] = React.useTransition()
  const [result, setResult] = React.useState<{ ok: boolean; mensaje?: string; error?: string } | null>(null)

  const guardar = () => {
    setResult(null)
    startTransition(async () => {
      const r = await guardarProveedorBusqueda(
        proveedor,
        proveedor === "serper" && clave.trim() ? clave : undefined
      )
      if (!r.ok) {
        setResult(r)
        return
      }
      setClave("")
      setResult({
        ok: true,
        mensaje:
          proveedor === "hancel_search"
            ? "Usando Hancel Search."
            : clave.trim()
              ? "Proveedor y clave de Serper guardados."
              : "Usando Serper.",
      })
    })
  }

  const quitarClave = () => {
    setResult(null)
    startTransition(async () => {
      const r = await guardarClaveSerper("")
      setResult(r.ok ? { ok: true, mensaje: "Clave de Serper eliminada." } : r)
    })
  }

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Buscador de noticias</CardTitle>
        <p className="text-muted-foreground mt-1 text-sm">
          {estado.proveedor === "hancel_search" ? (
            estado.hancelSearchDisponible ? (
              <>
                Activo con <strong>Hancel Search</strong> (motor propio, sin cuota de Serper).
              </>
            ) : (
              <>
                Configurado en <strong>Hancel Search</strong>, pero faltan{" "}
                <code className="text-xs">HANCEL_SEARCH_URL</code> y{" "}
                <code className="text-xs">HANCEL_SEARCH_API_KEY</code> en el entorno del servidor.
              </>
            )
          ) : estado.configurado ? (
            <>
              Activo con <strong>Serper</strong> (clave{" "}
              <code className="text-xs">{estado.vistaPrevia}</code>).
            </>
          ) : (
            <>
              Activo con <strong>Serper</strong>, pero sin clave configurada. Pega tu clave o
              cambia a Hancel Search.
            </>
          )}
        </p>
      </CardHeader>

      <CardContent className="space-y-4">
        <div className="grid gap-2 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => {
              setResult(null)
              setProveedor("hancel_search")
            }}
            className={`rounded-lg border p-3 text-left transition ${
              proveedor === "hancel_search"
                ? "border-primary bg-primary/5 ring-1 ring-primary"
                : "border-border hover:bg-muted/40"
            }`}
          >
            <div className="text-sm font-medium">Hancel Search</div>
            <p className="text-muted-foreground mt-0.5 text-xs">
              Buscador propio (SearXNG + RSS). No requiere API key ni paga por credito.
            </p>
          </button>

          <button
            type="button"
            onClick={() => {
              setResult(null)
              setProveedor("serper")
            }}
            className={`rounded-lg border p-3 text-left transition ${
              proveedor === "serper"
                ? "border-primary bg-primary/5 ring-1 ring-primary"
                : "border-border hover:bg-muted/40"
            }`}
          >
            <div className="text-sm font-medium">Serper</div>
            <p className="text-muted-foreground mt-0.5 text-xs">
              Google via serper.dev con la clave de API propia de esta empresa.
            </p>
          </button>
        </div>

        {proveedor === "serper" ? (
          <div className="grid gap-1.5">
            <Label htmlFor="serper">Clave de API de Serper</Label>
            <Input
              id="serper"
              type="password"
              autoComplete="off"
              placeholder={
                estado.configurado
                  ? `actual: ${estado.vistaPrevia} (dejar vacio para conservar)`
                  : "pega la clave de serper.dev"
              }
              value={clave}
              onChange={(event) => {
                setResult(null)
                setClave(event.target.value)
              }}
              className="font-mono"
            />
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={guardar} disabled={pending}>
            {pending ? "Guardando…" : "Guardar"}
          </Button>
          {proveedor === "serper" && estado.configurado ? (
            <Button type="button" variant="outline" onClick={quitarClave} disabled={pending}>
              Quitar clave
            </Button>
          ) : null}
          {result?.ok ? (
            <span className="text-sm text-emerald-600">{result.mensaje ?? "Guardado."}</span>
          ) : null}
          {result && !result.ok ? (
            <span className="text-destructive text-sm">{result.error}</span>
          ) : null}
        </div>
      </CardContent>
    </Card>
  )
}
