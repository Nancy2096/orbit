// Plantillas de la evaluación 360 pública. Se comparten entre la página y la ruta del servidor.
export const evaluationTemplates = [
  {
    id: "360-complete",
    name: "Evaluación 360° Completa",
    type: "360",
    questions: [
      { text: "Demuestra conocimiento técnico en su área", category: "Competencias Técnicas" },
      { text: "Aplica las mejores prácticas en su trabajo", category: "Competencias Técnicas" },
      { text: "Se mantiene actualizado en su campo", category: "Competencias Técnicas" },
      { text: "Resuelve problemas técnicos de manera efectiva", category: "Competencias Técnicas" },
      { text: "Comunica ideas de manera clara y efectiva", category: "Comunicación" },
      { text: "Escucha activamente a los demás", category: "Comunicación" },
      { text: "Proporciona retroalimentación constructiva", category: "Comunicación" },
      { text: "Se expresa de manera profesional", category: "Comunicación" },
      { text: "Colabora efectivamente con el equipo", category: "Trabajo en Equipo" },
      { text: "Apoya a sus compañeros cuando lo necesitan", category: "Trabajo en Equipo" },
      { text: "Contribuye positivamente al ambiente laboral", category: "Trabajo en Equipo" },
      { text: "Comparte conocimientos con el equipo", category: "Trabajo en Equipo" },
      { text: "Toma decisiones acertadas", category: "Liderazgo" },
      { text: "Motiva e inspira a otros", category: "Liderazgo" },
      { text: "Delega tareas de manera efectiva", category: "Liderazgo" },
      { text: "Asume responsabilidad por sus acciones", category: "Liderazgo" },
      { text: "Cumple con los plazos establecidos", category: "Resultados" },
      { text: "Alcanza los objetivos propuestos", category: "Resultados" },
      { text: "Mantiene altos estándares de calidad", category: "Resultados" },
      { text: "Busca mejorar continuamente", category: "Resultados" },
    ],
    scale: [
      { value: 1, label: "Muy por debajo de lo esperado" },
      { value: 2, label: "Por debajo de lo esperado" },
      { value: 3, label: "Cumple lo esperado" },
      { value: 4, label: "Supera lo esperado" },
      { value: 5, label: "Excepcional" },
    ],
  },
  {
    id: "kpis-eval",
    name: "Evaluación de KPIs",
    type: "kpis",
    questions: [
      { text: "Cumplimiento de metas de ventas/producción", category: "Resultados" },
      { text: "Calidad del trabajo entregado", category: "Calidad" },
      { text: "Puntualidad en entregas", category: "Tiempo" },
      { text: "Eficiencia en el uso de recursos", category: "Eficiencia" },
      { text: "Satisfacción del cliente interno/externo", category: "Servicio" },
      { text: "Cumplimiento de procesos y procedimientos", category: "Cumplimiento" },
      { text: "Iniciativas de mejora implementadas", category: "Innovación" },
      { text: "Reducción de errores o retrabajos", category: "Calidad" },
      { text: "Colaboración con otros departamentos", category: "Colaboración" },
      { text: "Cumplimiento de presupuesto asignado", category: "Finanzas" },
    ],
    scale: [
      { value: 1, label: "0-20% cumplimiento" },
      { value: 2, label: "21-40% cumplimiento" },
      { value: 3, label: "41-60% cumplimiento" },
      { value: 4, label: "61-80% cumplimiento" },
      { value: 5, label: "81-100% cumplimiento" },
    ],
  },
  {
    id: "competencies-eval",
    name: "Evaluación de Competencias",
    type: "competencies",
    questions: [
      { text: "Orientación a resultados", category: "Core" },
      { text: "Trabajo en equipo", category: "Core" },
      { text: "Comunicación efectiva", category: "Core" },
      { text: "Adaptabilidad al cambio", category: "Core" },
      { text: "Pensamiento analítico", category: "Funcional" },
      { text: "Planificación y organización", category: "Funcional" },
      { text: "Toma de decisiones", category: "Funcional" },
      { text: "Gestión del tiempo", category: "Funcional" },
      { text: "Liderazgo", category: "Gerencial" },
      { text: "Desarrollo de personas", category: "Gerencial" },
      { text: "Visión estratégica", category: "Gerencial" },
      { text: "Negociación", category: "Gerencial" },
    ],
    scale: [
      { value: 1, label: "No desarrollada" },
      { value: 2, label: "En desarrollo" },
      { value: 3, label: "Competente" },
      { value: 4, label: "Avanzado" },
      { value: 5, label: "Experto" },
    ],
  },
  {
    id: "potential-eval",
    name: "Evaluación de Potencial",
    type: "potential",
    questions: [
      { text: "Capacidad de aprendizaje rápido", category: "Aprendizaje" },
      { text: "Curiosidad intelectual", category: "Aprendizaje" },
      { text: "Ambición profesional saludable", category: "Motivación" },
      { text: "Compromiso con la organización", category: "Motivación" },
      { text: "Capacidad para asumir mayores responsabilidades", category: "Crecimiento" },
      { text: "Habilidad para manejar complejidad", category: "Crecimiento" },
      { text: "Resiliencia ante la adversidad", category: "Carácter" },
      { text: "Integridad y ética profesional", category: "Carácter" },
      { text: "Influencia positiva en otros", category: "Impacto" },
      { text: "Visión de futuro", category: "Impacto" },
    ],
    scale: [
      { value: 1, label: "Bajo potencial" },
      { value: 2, label: "Potencial limitado" },
      { value: 3, label: "Potencial moderado" },
      { value: 4, label: "Alto potencial" },
      { value: 5, label: "Potencial excepcional" },
    ],
  },
]

export type StaffEvaluationTemplate = (typeof evaluationTemplates)[number]

const TEMPLATE_ID_MAP: Record<string, string> = {
  "tpl-4": "360-complete",
  "tpl-5": "360-complete",
  "tpl-6": "competencies-eval",
}

const TYPE_TEMPLATE_MAP: Record<string, string> = {
  "360": "360-complete",
  kpis: "kpis-eval",
  competencies: "competencies-eval",
  potential: "potential-eval",
}

export function resolveStaffEvaluationTemplate(
  templateId: string | null,
  evaluationType: string,
): StaffEvaluationTemplate | null {
  const mappedId = templateId ? TEMPLATE_ID_MAP[templateId] || templateId : null
  return (
    evaluationTemplates.find((t) => t.id === mappedId) ??
    evaluationTemplates.find((t) => t.id === TYPE_TEMPLATE_MAP[evaluationType]) ??
    evaluationTemplates.find((t) => t.type === evaluationType) ??
    null
  )
}
