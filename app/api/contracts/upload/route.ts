import { del, put } from "@vercel/blob"
import { type NextRequest, NextResponse } from "next/server"
import { requireModuleAccess, UUID_RE, type ModuleAccess } from "@/lib/api-module-access"

// Permite cuerpos grandes en el route handler (contratos en PDF).
export const maxDuration = 60

const MAX_CONTRACT_SIZE = 25 * 1024 * 1024
const FORBIDDEN = "No tienes permiso para gestionar contratos de clientes"

// Devuelve el cliente solo si existe y pertenece a una agencia accesible para el usuario.
async function loadAccessibleClient(access: ModuleAccess, clientId: string) {
  const { data: client } = await access.service
    .from("clients")
    .select("id, agency_id, contract_url")
    .eq("id", clientId)
    .maybeSingle()
  if (!client || !access.canAccessAgency(client.agency_id)) return null
  return client
}

function blobTarget(storedUrl: string) {
  return storedUrl.includes("pathname=")
    ? decodeURIComponent(storedUrl.split("pathname=")[1] ?? "")
    : storedUrl
}

// POST: sube el contrato firmado (PDF) del cliente a Vercel Blob privado y guarda
// la referencia en las columnas contract_* de la tabla clients. Solo hay un
// contrato por cliente: si ya existía uno, se elimina el archivo anterior.
export async function POST(request: NextRequest) {
  try {
    const access = await requireModuleAccess("/dashboard/clients", FORBIDDEN)
    if (access instanceof NextResponse) return access

    const formData = await request.formData()
    const file = formData.get("file")
    const clientId = formData.get("clientId")

    if (!(file instanceof File) || typeof clientId !== "string" || !UUID_RE.test(clientId)) {
      return NextResponse.json({ error: "Missing parameters" }, { status: 400 })
    }
    if (file.type !== "application/pdf") {
      return NextResponse.json({ error: "El contrato debe ser un archivo PDF" }, { status: 400 })
    }
    if (file.size > MAX_CONTRACT_SIZE) {
      return NextResponse.json({ error: "El contrato es demasiado grande. Máximo 25MB." }, { status: 400 })
    }

    const client = await loadAccessibleClient(access, clientId)
    if (!client) return NextResponse.json({ error: "Cliente no encontrado" }, { status: 404 })

    const safeName = file.name.replace(/[^\w.\-]+/g, "_")
    const blob = await put(`contracts/${clientId}/${safeName}`, file, {
      access: "private",
      addRandomSuffix: true,
    })
    const fileUrl = `/api/file?pathname=${encodeURIComponent(blob.pathname)}`
    const uploadedAt = new Date().toISOString()

    const { error } = await access.service
      .from("clients")
      .update({ contract_url: fileUrl, contract_filename: file.name, contract_uploaded_at: uploadedAt })
      .eq("id", clientId)

    if (error) {
      await del(blob.pathname)
      console.error("Save contract error:", error)
      return NextResponse.json({ error: "Failed to save contract" }, { status: 500 })
    }

    if (client.contract_url) {
      try {
        const target = blobTarget(client.contract_url as string)
        if (target) await del(target)
      } catch (e) {
        console.error("Error deleting previous contract:", e)
      }
    }

    return NextResponse.json({
      contract_url: fileUrl,
      contract_filename: file.name,
      contract_uploaded_at: uploadedAt,
    })
  } catch (error) {
    console.error("Upload contract error:", error)
    return NextResponse.json({ error: "Upload failed" }, { status: 500 })
  }
}

// DELETE: elimina el contrato del cliente (archivo del blob y columnas de la BD).
export async function DELETE(request: NextRequest) {
  try {
    const access = await requireModuleAccess("/dashboard/clients", FORBIDDEN)
    if (access instanceof NextResponse) return access

    const body = await request.json().catch(() => null)
    const clientId = body?.clientId
    if (typeof clientId !== "string" || !UUID_RE.test(clientId)) {
      return NextResponse.json({ error: "Missing parameters" }, { status: 400 })
    }

    const client = await loadAccessibleClient(access, clientId)
    if (!client) return NextResponse.json({ error: "Cliente no encontrado" }, { status: 404 })

    const { error } = await access.service
      .from("clients")
      .update({ contract_url: null, contract_filename: null, contract_uploaded_at: null })
      .eq("id", clientId)

    if (error) {
      return NextResponse.json({ error: "Failed to delete contract" }, { status: 500 })
    }

    if (client.contract_url) {
      try {
        const target = blobTarget(client.contract_url as string)
        if (target) await del(target)
      } catch (e) {
        console.error("Error deleting contract blob:", e)
      }
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error("Delete contract error:", error)
    return NextResponse.json({ error: "Delete failed" }, { status: 500 })
  }
}
