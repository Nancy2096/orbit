import { NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { resolveStaffEvaluationTemplate } from "@/lib/staff-evaluation-templates"

// Evaluación 360 pública. El token del enlace es la única credencial: se valida
// aquí con service_role y el navegador nunca consulta la base directamente.

type Params = { params: Promise<{ token: string }> }

function isValidToken(token: string) {
  return token.length >= 8 && token.length <= 200
}

function one<T>(value: T | T[] | null | undefined): T | null {
  return (Array.isArray(value) ? value[0] : value) ?? null
}

async function loadOpenAssignment(token: string) {
  const service = createAdminClient()
  const { data: tokenRow } = await service
    .from("staff_evaluation_tokens")
    .select("id, expires_at, used_at, assignment_id")
    .eq("token", token)
    .maybeSingle()

  if (!tokenRow) return { error: "Enlace no válido o expirado", status: 404 } as const
  if (new Date(tokenRow.expires_at) < new Date()) return { error: "Este enlace ha expirado", status: 410 } as const
  if (tokenRow.used_at) return { error: "Esta evaluación ya fue completada", status: 409 } as const

  const { data: assignment } = await service
    .from("staff_evaluation_assignments")
    .select(
      `id, evaluator_type, status, staff_evaluation_id,
       staff_evaluations(
         evaluation_type, template_id,
         staff(first_name, last_name, position,
           agency_rel:agencies(name),
           department_rel:departments!staff_department_id_fkey(name))
       )`,
    )
    .eq("id", tokenRow.assignment_id)
    .maybeSingle()

  if (!assignment) return { error: "Enlace no válido o expirado", status: 404 } as const
  if (assignment.status === "completed") return { error: "Esta evaluación ya fue completada", status: 409 } as const

  const evaluation = one(assignment.staff_evaluations as unknown)
  if (!evaluation) return { error: "Enlace no válido o expirado", status: 404 } as const
  const { evaluation_type, template_id, staff } = evaluation as {
    evaluation_type: string
    template_id: string | null
    staff: unknown
  }

  const template = resolveStaffEvaluationTemplate(template_id, evaluation_type)
  if (!template) return { error: "Plantilla de evaluación no encontrada", status: 404 } as const

  return { service, tokenRow, assignment, evaluation_type, template_id, staff, template } as const
}

export async function GET(_req: Request, { params }: Params) {
  const { token } = await params
  if (!isValidToken(token)) return NextResponse.json({ error: "Enlace no válido o expirado" }, { status: 404 })

  const result = await loadOpenAssignment(token)
  if ("error" in result) return NextResponse.json({ error: result.error }, { status: result.status })
  const { service, assignment, evaluation_type, template_id } = result

  if (assignment.status === "pending") {
    await service
      .from("staff_evaluation_assignments")
      .update({ status: "in_progress", started_at: new Date().toISOString() })
      .eq("id", assignment.id)
      .eq("status", "pending")
  }

  const staff = one(result.staff) as {
    first_name: string
    last_name: string
    position: string | null
    agency_rel: { name: string } | { name: string }[] | null
    department_rel: { name: string } | { name: string }[] | null
  } | null

  return NextResponse.json({
    assignment: {
      evaluator_type: assignment.evaluator_type,
      staff_evaluations: {
        evaluation_type,
        template_id,
        staff: {
          first_name: staff?.first_name ?? "",
          last_name: staff?.last_name ?? "",
          position: staff?.position ?? null,
          agency_rel: one(staff?.agency_rel),
          department_rel: one(staff?.department_rel),
        },
      },
    },
  })
}

export async function POST(req: Request, { params }: Params) {
  const { token } = await params
  if (!isValidToken(token)) return NextResponse.json({ error: "Enlace no válido o expirado" }, { status: 404 })

  const body = await req.json().catch(() => null)
  const answers = body?.answers as Record<string, unknown> | undefined
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    return NextResponse.json({ error: "Respuestas inválidas" }, { status: 400 })
  }

  const result = await loadOpenAssignment(token)
  if ("error" in result) return NextResponse.json({ error: result.error }, { status: result.status })
  const { service, tokenRow, assignment, template } = result

  const questionCount = template.questions.length
  const allowedValues = template.scale.map((s) => s.value)
  const entries = Object.entries(answers)
  if (entries.length !== questionCount) {
    return NextResponse.json({ error: "Por favor responde todas las preguntas antes de enviar" }, { status: 400 })
  }
  const responses: { assignment_id: string; question_index: number; answer_value: number }[] = []
  const seen = new Set<number>()
  for (const [key, value] of entries) {
    const index = Number(key)
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= questionCount ||
      seen.has(index) ||
      typeof value !== "number" ||
      !allowedValues.includes(value)
    ) {
      return NextResponse.json({ error: "Respuestas inválidas" }, { status: 400 })
    }
    seen.add(index)
    responses.push({ assignment_id: assignment.id, question_index: index, answer_value: value })
  }

  // Marca el token como usado de forma atómica para que un doble envío no duplique respuestas.
  const { data: claimed } = await service
    .from("staff_evaluation_tokens")
    .update({ used_at: new Date().toISOString() })
    .eq("id", tokenRow.id)
    .is("used_at", null)
    .select("id")
  if (!claimed || claimed.length === 0) {
    return NextResponse.json({ error: "Esta evaluación ya fue completada" }, { status: 409 })
  }

  const { error: responsesError } = await service.from("staff_evaluation_responses").insert(responses)
  if (responsesError) {
    await service.from("staff_evaluation_tokens").update({ used_at: null }).eq("id", tokenRow.id)
    console.error("Error saving staff evaluation responses:", responsesError)
    return NextResponse.json({ error: "Error al guardar las respuestas" }, { status: 500 })
  }

  const totalValue = responses.reduce((sum, r) => sum + r.answer_value, 0)
  const score = Math.round((totalValue / (questionCount * 5)) * 100)

  const { error: assignmentError } = await service
    .from("staff_evaluation_assignments")
    .update({ status: "completed", score, completed_at: new Date().toISOString() })
    .eq("id", assignment.id)
  if (assignmentError) console.error("Error updating assignment:", assignmentError)

  const { data: allAssignments } = await service
    .from("staff_evaluation_assignments")
    .select("status, score")
    .eq("staff_evaluation_id", assignment.staff_evaluation_id)

  if (allAssignments && allAssignments.length > 0 && allAssignments.every((a) => a.status === "completed")) {
    const avgScore = Math.round(allAssignments.reduce((sum, a) => sum + (a.score || 0), 0) / allAssignments.length)
    await service
      .from("staff_evaluations")
      .update({ status: "completed", score: avgScore, completed_at: new Date().toISOString() })
      .eq("id", assignment.staff_evaluation_id)
  }

  return NextResponse.json({ success: true })
}
