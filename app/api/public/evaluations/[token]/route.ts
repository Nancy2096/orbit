import { NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"

// Evaluación pública de candidatos. El token del enlace es la única credencial:
// se valida aquí con service_role y el navegador nunca consulta la base directamente.

type Params = { params: Promise<{ token: string }> }

interface QuestionRow {
  id: string
  question_text: string
  question_order: number
  question_type: string
  options: Array<{ value: number; label: string }> | null
}

const CORRECT_ANSWERS: Record<string, Record<number, number>> = {
  psychometric: { 1: 2, 2: 1, 3: 1, 4: 2, 5: 3 },
  technical: { 1: 1, 2: 1, 3: 2, 4: 1, 5: 1 },
}

function isValidToken(token: string) {
  return token.length >= 8 && token.length <= 200
}

async function loadOpenEvaluation(token: string) {
  const service = createAdminClient()
  const { data: tokenRow } = await service
    .from("evaluation_tokens")
    .select("id, expires_at, used_at, candidate_evaluation_id")
    .eq("token", token)
    .maybeSingle()

  if (!tokenRow) return { error: "El enlace no es válido o ha expirado.", status: 404 } as const
  if (new Date(tokenRow.expires_at) < new Date()) {
    return { error: "El enlace ha expirado. Por favor solicita uno nuevo.", status: 410 } as const
  }
  if (tokenRow.used_at) return { error: "Esta evaluación ya ha sido completada.", status: 409 } as const

  const { data: evaluation } = await service
    .from("candidate_evaluations")
    .select("id, evaluation_type, status, candidate:candidates(first_name, last_name)")
    .eq("id", tokenRow.candidate_evaluation_id)
    .maybeSingle()

  if (!evaluation || evaluation.status === "completed") {
    return { error: "Esta evaluación ya ha sido completada.", status: 409 } as const
  }

  const { data: questions, error: questionsError } = await service
    .from("evaluation_questions")
    .select("id, question_text, question_order, question_type, options")
    .eq("evaluation_type", evaluation.evaluation_type)
    .order("question_order", { ascending: true })

  if (questionsError) return { error: "Error al cargar las preguntas.", status: 500 } as const

  return { service, tokenRow, evaluation, questions: (questions ?? []) as QuestionRow[] } as const
}

export async function GET(_req: Request, { params }: Params) {
  const { token } = await params
  if (!isValidToken(token)) {
    return NextResponse.json({ error: "El enlace no es válido o ha expirado." }, { status: 404 })
  }

  const result = await loadOpenEvaluation(token)
  if ("error" in result) return NextResponse.json({ error: result.error }, { status: result.status })

  const candidate = Array.isArray(result.evaluation.candidate)
    ? result.evaluation.candidate[0]
    : result.evaluation.candidate

  return NextResponse.json({
    evaluation: {
      evaluation_type: result.evaluation.evaluation_type,
      candidate: { first_name: candidate?.first_name ?? "" },
    },
    questions: result.questions.map((q) => ({ ...q, options: q.options ?? [] })),
  })
}

export async function POST(req: Request, { params }: Params) {
  const { token } = await params
  if (!isValidToken(token)) {
    return NextResponse.json({ error: "El enlace no es válido o ha expirado." }, { status: 404 })
  }

  const body = await req.json().catch(() => null)
  const answers = body?.answers as Record<string, unknown> | undefined
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    return NextResponse.json({ error: "Respuestas inválidas" }, { status: 400 })
  }

  const result = await loadOpenEvaluation(token)
  if ("error" in result) return NextResponse.json({ error: result.error }, { status: result.status })
  const { service, tokenRow, evaluation, questions } = result

  if (questions.length === 0) {
    return NextResponse.json({ error: "La evaluación no tiene preguntas" }, { status: 400 })
  }

  const answerKeys = Object.keys(answers)
  const questionIds = new Set(questions.map((q) => q.id))
  if (answerKeys.length !== questions.length || answerKeys.some((id) => !questionIds.has(id))) {
    return NextResponse.json({ error: "Responde todas las preguntas antes de enviar" }, { status: 400 })
  }
  for (const q of questions) {
    const value = answers[q.id]
    const allowed = (q.options ?? []).map((o) => o.value)
    if (typeof value !== "number" || !allowed.includes(value)) {
      return NextResponse.json({ error: "Respuestas inválidas" }, { status: 400 })
    }
  }
  const values = answers as Record<string, number>

  // Marca el token como usado de forma atómica para que un doble envío no duplique respuestas.
  const { data: claimed } = await service
    .from("evaluation_tokens")
    .update({ used_at: new Date().toISOString() })
    .eq("id", tokenRow.id)
    .is("used_at", null)
    .select("id")
  if (!claimed || claimed.length === 0) {
    return NextResponse.json({ error: "Esta evaluación ya ha sido completada." }, { status: 409 })
  }

  const { error: responsesError } = await service.from("evaluation_responses").insert(
    questions.map((q) => ({
      candidate_evaluation_id: evaluation.id,
      question_id: q.id,
      answer_value: values[q.id],
    })),
  )
  if (responsesError) {
    await service.from("evaluation_tokens").update({ used_at: null }).eq("id", tokenRow.id)
    console.error("Error saving evaluation responses:", responsesError)
    return NextResponse.json({ error: "Error al guardar las respuestas" }, { status: 500 })
  }

  const total = questions.length
  let correct = 0
  const answerKey = CORRECT_ANSWERS[evaluation.evaluation_type]
  if (answerKey) {
    questions.forEach((q, idx) => {
      if (values[q.id] === answerKey[idx + 1]) correct++
    })
  } else {
    const totalValue = questions.reduce((sum, q) => sum + values[q.id], 0)
    const maxPossible = evaluation.evaluation_type === "personality" ? total * 5 : total
    correct = Math.round((totalValue / maxPossible) * total)
  }
  const score = Math.round((correct / total) * 100)

  const { error: updateError } = await service
    .from("candidate_evaluations")
    .update({ status: "completed", score, completed_at: new Date().toISOString() })
    .eq("id", evaluation.id)
  if (updateError) console.error("Error updating candidate evaluation:", updateError)

  return NextResponse.json({ success: true })
}
