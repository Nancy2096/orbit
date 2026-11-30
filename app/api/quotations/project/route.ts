import { del, put } from "@vercel/blob"
import { type NextRequest, NextResponse } from "next/server"
import { requireModuleAccess, UUID_RE, type ModuleAccess } from "@/lib/api-module-access"

// Permite cuerpos grandes en el route handler (cotizaciones pesadas).
export const maxDuration = 60

const MAX_QUOTATION_SIZE = 25 * 1024 * 1024
const FORBIDDEN = "No tienes permiso para gestionar cotizaciones de proyectos"

// Los proyectos no tienen agency_id propio: la agencia sale de su cuenta.
async function canAccessProject(access: ModuleAccess, projectId: string) {
  const { data: project } = await access.service
    .from("projects")
    .select("id, account:accounts(agency_id)")
    .eq("id", projectId)
    .maybeSingle()
  if (!project) return false
  const account = Array.isArray(project.account) ? project.account[0] : project.account
  return access.canAccessAgency((account as { agency_id?: string | null } | null)?.agency_id)
}

// POST: sube la cotización a Vercel Blob DESDE EL SERVIDOR (en un solo paso) y
// la agrega al HISTORIAL del proyecto. Nunca borra las cotizaciones anteriores:
// cada subida es un registro nuevo.
export async function POST(request: NextRequest) {
  try {
    const access = await requireModuleAccess("/dashboard/projects", FORBIDDEN)
    if (access instanceof NextResponse) return access

    const formData = await request.formData()
    const file = formData.get("file")
    const projectId = formData.get("projectId")
    const rawLabel = formData.get("label")
    const label = typeof rawLabel === "string" && rawLabel.trim() ? rawLabel.trim().slice(0, 200) : null

    if (!(file instanceof File) || typeof projectId !== "string" || !UUID_RE.test(projectId)) {
      return NextResponse.json({ error: "Missing parameters" }, { status: 400 })
    }
    if (file.size > MAX_QUOTATION_SIZE) {
      return NextResponse.json({ error: "El archivo es demasiado grande. Máximo 25MB." }, { status: 400 })
    }
    if (!(await canAccessProject(access, projectId))) {
      return NextResponse.json({ error: "Proyecto no encontrado" }, { status: 404 })
    }

    const safeName = file.name.replace(/[^\w.\-]+/g, "_")
    const blob = await put(`quotations/projects/${projectId}/${safeName}`, file, {
      access: "private",
      addRandomSuffix: true,
    })
    const fileUrl = `/api/file?pathname=${encodeURIComponent(blob.pathname)}`

    const { data, error } = await access.service
      .from("entity_quotations")
      .insert({ owner_type: "project", owner_id: projectId, url: fileUrl, filename: file.name, label })
      .select()
      .single()

    if (error) {
      await del(blob.pathname)
      console.error("Save error:", error)
      return NextResponse.json({ error: "Failed to save quotation" }, { status: 500 })
    }

    return NextResponse.json(data)
  } catch (error) {
    console.error("Upload error:", error)
    return NextResponse.json({ error: "Upload failed" }, { status: 500 })
  }
}

// DELETE: elimina UNA cotización específica del historial (por su id). El
// archivo a borrar se toma del registro guardado, nunca del cuerpo de la petición.
export async function DELETE(request: NextRequest) {
  try {
    const access = await requireModuleAccess("/dashboard/projects", FORBIDDEN)
    if (access instanceof NextResponse) return access

    const body = await request.json().catch(() => null)
    const quotationId = body?.quotationId
    if (typeof quotationId !== "string" || !UUID_RE.test(quotationId)) {
      return NextResponse.json({ error: "Missing parameters" }, { status: 400 })
    }

    const { data: quotation } = await access.service
      .from("entity_quotations")
      .select("id, owner_id, url")
      .eq("id", quotationId)
      .eq("owner_type", "project")
      .maybeSingle()

    if (!quotation || !(await canAccessProject(access, quotation.owner_id as string))) {
      return NextResponse.json({ error: "Cotización no encontrada" }, { status: 404 })
    }

    const { error } = await access.service.from("entity_quotations").delete().eq("id", quotationId)
    if (error) {
      return NextResponse.json({ error: "Failed to delete quotation" }, { status: 500 })
    }

    if (quotation.url) {
      try {
        const stored = quotation.url as string
        const target = stored.includes("pathname=")
          ? decodeURIComponent(stored.split("pathname=")[1] ?? "")
          : stored
        if (target) await del(target)
      } catch (e) {
        console.error("Error deleting blob file:", e)
      }
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error("Delete error:", error)
    return NextResponse.json({ error: "Delete failed" }, { status: 500 })
  }
}
