import { put, del } from "@vercel/blob"
import { NextRequest, NextResponse } from "next/server"
import { requireModuleAccess, UUID_RE } from "@/lib/api-module-access"

const FORBIDDEN = "No tienes permiso para gestionar materiales de inducción"
const STAGE_RE = /^[a-z0-9_-]{1,50}$/i
const ALLOWED_TYPES: Record<string, string> = {
  "application/pdf": "pdf",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
}
const MAX_SIZE = 25 * 1024 * 1024

// Sube presentaciones (PDF / PPT / imágenes) para inducción o formación, por agencia y etapa.
// Los materiales globales (sin agencia) solo los gestiona quien tiene alcance a todas las agencias.
export async function POST(request: NextRequest) {
  try {
    const access = await requireModuleAccess("/dashboard/hr/onboarding", FORBIDDEN)
    if (access instanceof NextResponse) return access

    const formData = await request.formData()
    const file = formData.get("file")
    const rawAgencyId = formData.get("agencyId")
    const agencyId = typeof rawAgencyId === "string" && rawAgencyId ? rawAgencyId : null
    const stage = formData.get("stage")
    const rawTitle = formData.get("title")

    if (!(file instanceof File)) {
      return NextResponse.json({ error: "No se proporcionó archivo" }, { status: 400 })
    }
    if (typeof stage !== "string" || !STAGE_RE.test(stage)) {
      return NextResponse.json({ error: "No se proporcionó la etapa" }, { status: 400 })
    }
    if (agencyId && !UUID_RE.test(agencyId)) {
      return NextResponse.json({ error: "Agencia inválida" }, { status: 400 })
    }

    const extension = ALLOWED_TYPES[file.type]
    if (!extension) {
      return NextResponse.json(
        { error: "Tipo de archivo no permitido. Solo PDF, PPT, PPTX, JPG o PNG." },
        { status: 400 },
      )
    }
    if (file.size > MAX_SIZE) {
      return NextResponse.json({ error: "El archivo es demasiado grande. Máximo 25MB." }, { status: 400 })
    }
    if (!access.canAccessAgency(agencyId)) {
      return NextResponse.json({ error: FORBIDDEN }, { status: 403 })
    }

    const title =
      (typeof rawTitle === "string" && rawTitle.trim() ? rawTitle.trim() : file.name || "Presentación").slice(0, 200)
    const fileName = `onboarding/${agencyId || "global"}/${stage}/${Date.now()}.${extension}`
    const blob = await put(fileName, file, { access: "public", addRandomSuffix: true })

    const { data: material, error } = await access.service
      .from("onboarding_materials")
      .insert({
        agency_id: agencyId,
        stage,
        title,
        file_url: blob.url,
        file_name: file.name,
        file_size: file.size,
        mime_type: file.type,
      })
      .select()
      .single()

    if (error) {
      await del(blob.url).catch(() => {})
      throw error
    }

    return NextResponse.json(material)
  } catch (error) {
    console.error("Error uploading material:", error)
    return NextResponse.json({ error: "Error al subir la presentación" }, { status: 500 })
  }
}

// Lista materiales: los globales y los de las agencias a las que el usuario tiene acceso.
export async function GET(request: NextRequest) {
  try {
    const access = await requireModuleAccess("/dashboard/hr/onboarding", FORBIDDEN)
    if (access instanceof NextResponse) return access

    const { searchParams } = new URL(request.url)
    const agencyId = searchParams.get("agencyId")
    const stage = searchParams.get("stage")

    if (agencyId && (!UUID_RE.test(agencyId) || !access.canAccessAgency(agencyId))) {
      return NextResponse.json({ error: FORBIDDEN }, { status: 403 })
    }

    let query = access.service.from("onboarding_materials").select("*").order("created_at", { ascending: true })
    if (stage) query = query.eq("stage", stage)
    if (agencyId) query = query.eq("agency_id", agencyId)

    const { data, error } = await query
    if (error) throw error

    const visible = (data ?? []).filter((m) => m.agency_id === null || access.canAccessAgency(m.agency_id))
    return NextResponse.json(visible)
  } catch (error) {
    console.error("Error fetching materials:", error)
    return NextResponse.json({ error: "Error al obtener las presentaciones" }, { status: 500 })
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const access = await requireModuleAccess("/dashboard/hr/onboarding", FORBIDDEN)
    if (access instanceof NextResponse) return access

    const { searchParams } = new URL(request.url)
    const id = searchParams.get("id")
    if (!id || !UUID_RE.test(id)) {
      return NextResponse.json({ error: "Se requiere el ID" }, { status: 400 })
    }

    const { data: material } = await access.service
      .from("onboarding_materials")
      .select("id, agency_id, file_url")
      .eq("id", id)
      .maybeSingle()

    if (!material || !access.canAccessAgency(material.agency_id)) {
      return NextResponse.json({ error: "Presentación no encontrada" }, { status: 404 })
    }

    const { error } = await access.service.from("onboarding_materials").delete().eq("id", id)
    if (error) throw error

    if (material.file_url) {
      try {
        await del(material.file_url)
      } catch {
        console.warn("Could not delete material file:", material.file_url)
      }
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error("Error deleting material:", error)
    return NextResponse.json({ error: "Error al eliminar la presentación" }, { status: 500 })
  }
}
