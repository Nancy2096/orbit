"use client"

import { useState, useEffect } from "react"
import { useRouter } from "next/navigation"
import Link from "next/link"
import { createClient } from "@/lib/supabase/client"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { MIN_RECORD_DATE, MAX_RECORD_DATE } from "@/lib/date-limits"
import { Textarea } from "@/components/ui/textarea"
import { Field, FieldLabel } from "@/components/ui/field"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { ArrowLeft, Save, Calendar, Wallet } from "lucide-react"
import { toast } from "sonner"
import { logPayrollHistory } from "@/lib/payroll-history"
import useSWR from "swr"
import { fetchInheritedTaxConfig, saveTaxConfig, totalTaxPercent } from "@/lib/payroll-tax-config"
import { PayrollTaxRatesSummary } from "@/components/hr/payroll-tax-rates-summary"
import { fetchPreviousExchangeRate, formatRate, parseExchangeRate, saveExchangeRate } from "@/lib/payroll-exchange-rate"

interface Agency {
  id: string
  name: string
}

const periodTypes = [
  { value: "semanal", label: "Semanal" },
  { value: "quincenal", label: "Quincenal" },
  { value: "mensual", label: "Mensual" },
]

export default function NewPayrollPeriodPage() {
  const router = useRouter()
  const supabase = createClient()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [agencies, setAgencies] = useState<Agency[]>([])
  const [formData, setFormData] = useState({
    agency_id: "",
    period_name: "",
    period_type: "quincenal",
    start_date: "",
    end_date: "",
    payment_date: "",
    // Concepto de pago único para toda la nómina (aparece en cada colaborador).
    payment_concept: "Pago de nómina",
    notes: "",
  })

  const {
    data: inheritedRates,
    error: inheritedRatesError,
    isLoading: loadingRates,
  } = useSWR("payroll-inherited-tax", () => fetchInheritedTaxConfig(supabase))

  const { data: previousRate, isLoading: loadingPreviousRate } = useSWR("payroll-previous-exchange-rate", () =>
    fetchPreviousExchangeRate(supabase),
  )
  const [exchangeRate, setExchangeRate] = useState<string | null>(null)
  const exchangeRateValue = exchangeRate ?? (previousRate ? String(previousRate.rate) : "")

  useEffect(() => {
    fetchAgencies()
  }, [])

  const fetchAgencies = async () => {
    try {
      const { data, error } = await supabase
        .from("agencies")
        .select("id, name")
        .eq("is_active", true)
        .order("name")

      if (error) throw error
      setAgencies(data || [])

      // Si solo hay una agencia, seleccionarla automaticamente
      if (data && data.length === 1) {
        setFormData(prev => ({ ...prev, agency_id: data[0].id }))
      }
    } catch (error) {
      console.error("Error fetching agencies:", error)
      toast.error("Error al cargar las agencias")
    } finally {
      setLoading(false)
    }
  }

  // Generar nombre del periodo automaticamente
  useEffect(() => {
    if (formData.start_date && formData.end_date && formData.period_type) {
      const startDate = new Date(formData.start_date)
      const endDate = new Date(formData.end_date)
      const monthNames = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", 
                          "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"]
      
      const startMonth = monthNames[startDate.getMonth()]
      const endMonth = monthNames[endDate.getMonth()]
      const year = endDate.getFullYear()
      
      let periodName = ""
      if (formData.period_type === "mensual") {
        periodName = `${startMonth} ${year}`
      } else if (formData.period_type === "quincenal") {
        const dayStart = startDate.getDate()
        const quincena = dayStart <= 15 ? "1ra" : "2da"
        periodName = `${quincena} Quincena ${startMonth} ${year}`
      } else if (formData.period_type === "semanal") {
        const weekNum = Math.ceil(startDate.getDate() / 7)
        periodName = `Semana ${weekNum} ${startMonth} ${year}`
      }
      
      setFormData(prev => ({ ...prev, period_name: periodName }))
    }
  }, [formData.start_date, formData.end_date, formData.period_type])

  // Auto-calcular fecha de fin basado en tipo de periodo
  useEffect(() => {
    if (formData.start_date && formData.period_type) {
      // Parseamos la fecha de inicio en horario local (evita corrimientos por zona).
      const [sy, sm, sd] = formData.start_date.split("-").map(Number)
      const startDate = new Date(sy, sm - 1, sd)
      const endDate = new Date(startDate)

      if (formData.period_type === "semanal") {
        endDate.setDate(startDate.getDate() + 6)
      } else if (formData.period_type === "quincenal") {
        endDate.setDate(startDate.getDate() + 14)
      } else if (formData.period_type === "mensual") {
        endDate.setMonth(startDate.getMonth() + 1)
        endDate.setDate(endDate.getDate() - 1)
      }

      const toStr = (d: Date) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`

      // Recorre al viernes hábil anterior si cae en sábado (6) o domingo (0).
      const adjustToBusinessDay = (d: Date) => {
        const adj = new Date(d)
        const day = adj.getDay()
        if (day === 6) adj.setDate(adj.getDate() - 1)
        else if (day === 0) adj.setDate(adj.getDate() - 2)
        return adj
      }

      setFormData(prev => ({ ...prev, end_date: toStr(endDate) }))

      // Sugerir fecha de pago según la regla de la empresa:
      //  - Quincenal 1ra quincena: día 15 del mes de inicio.
      //  - Quincenal 2da quincena / Mensual: último día del mes de fin del periodo.
      //  - Semanal: el último día del periodo.
      let paymentDate: Date
      if (formData.period_type === "quincenal") {
        if (startDate.getDate() <= 15) {
          paymentDate = new Date(startDate.getFullYear(), startDate.getMonth(), 15)
        } else {
          paymentDate = new Date(endDate.getFullYear(), endDate.getMonth() + 1, 0) // último día del mes de fin
        }
      } else if (formData.period_type === "mensual") {
        paymentDate = new Date(endDate.getFullYear(), endDate.getMonth() + 1, 0)
      } else {
        paymentDate = new Date(endDate)
      }

      setFormData(prev => ({ ...prev, payment_date: toStr(adjustToBusinessDay(paymentDate)) }))
    }
  }, [formData.start_date, formData.period_type])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    
    if (!formData.agency_id) {
      toast.error("Selecciona una agencia")
      return
    }
    
    if (!formData.period_name || !formData.start_date || !formData.end_date) {
      toast.error("Completa todos los campos requeridos")
      return
    }

    if (!inheritedRates) {
      toast.error("Espera a que se carguen las tasas de impuestos")
      return
    }

    const rate = parseExchangeRate(exchangeRateValue)
    if (rate == null) {
      toast.error("Captura el tipo de cambio del día (MXN por USD)")
      return
    }

    setSaving(true)
    try {
      const { data, error } = await supabase
        .from("payroll_periods")
        .insert({
          // "global" => agency_id NULL (nómina de todas las agencias)
          agency_id: formData.agency_id === "global" ? null : formData.agency_id,
          period_name: formData.period_name,
          period_type: formData.period_type,
          start_date: formData.start_date,
          end_date: formData.end_date,
          payment_date: formData.payment_date || null,
          payment_concept: formData.payment_concept || null,
          notes: formData.notes || null,
          status: "draft",
          total_gross: 0,
          total_deductions: 0,
          total_net: 0,
        })
        .select()
        .single()

      if (error) throw error

      await logPayrollHistory(
        supabase,
        data.id,
        "period_created",
        `Periodo de nómina creado: ${formData.period_name} (${formData.start_date} a ${formData.end_date})`,
      )

      const { config, source } = inheritedRates
      try {
        const { audited } = await saveTaxConfig(supabase, {
          periodId: data.id,
          config,
          kind: "inherited",
          sourcePeriodId: source?.id ?? null,
        })
        await logPayrollHistory(
          supabase,
          data.id,
          "config_updated",
          source
            ? `Tasas copiadas de "${source.period_name}" (${totalTaxPercent(config)}%)`
            : `Sin nómina anterior: tasas en 0% (${totalTaxPercent(config)}%)`,
          {
            source_period_id: source?.id ?? null,
            changes: [
              { field: "Impuesto (%)", from: "", to: String(config.taxRate) },
              { field: "IMSS (%)", from: "", to: String(config.imssRate) },
              { field: "ISR (%)", from: "", to: String(config.isrRate) },
              { field: "Otras deducciones", from: "", to: String(config.otherDeductions) },
            ],
          },
        )
        if (!audited) {
          toast.warning("Tasas guardadas, pero falta aplicar la migración de la bitácora detallada")
        }
      } catch (rateError) {
        console.error("Error saving inherited tax config:", rateError)
        toast.error("El periodo se creó, pero no se guardaron las tasas. Revísalas antes de calcular.")
      }

      try {
        await saveExchangeRate(data.id, rate)
      } catch (rateError) {
        console.error("Error saving exchange rate:", rateError)
        toast.error("El periodo se creó, pero no se guardó el tipo de cambio. Captúralo antes de calcular.")
      }

      toast.success("Periodo de nómina creado exitosamente")
      router.push(`/dashboard/hr/payroll/${data.id}`)
    } catch (error: any) {
      console.error("Error creating payroll period:", error)
      toast.error(error.message || "Error al crear el periodo de nomina")
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <Spinner className="h-8 w-8" />
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center gap-4">
        <Button variant="ghost" size="icon" asChild>
          <Link href="/dashboard/hr/payroll">
            <ArrowLeft className="h-5 w-5" />
          </Link>
        </Button>
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Nuevo Periodo de Nomina</h1>
          <p className="text-muted-foreground">
            Crea un nuevo periodo para calcular la nomina del personal
          </p>
        </div>
      </div>

      <form onSubmit={handleSubmit}>
        <div className="grid gap-6 lg:grid-cols-3">
          {/* Formulario Principal */}
          <div className="lg:col-span-2 space-y-6">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Calendar className="h-5 w-5" />
                  Informacion del Periodo
                </CardTitle>
                <CardDescription>
                  Define las fechas y tipo de periodo de nomina
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <Field>
                  <FieldLabel htmlFor="agency_id">Agencia *</FieldLabel>
                  <Select
                    value={formData.agency_id}
                    onValueChange={(value) => setFormData({ ...formData, agency_id: value })}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Selecciona una agencia" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="global">Global (todas las agencias)</SelectItem>
                      {agencies.map((agency) => (
                        <SelectItem key={agency.id} value={agency.id}>
                          {agency.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>

                <Field>
                  <FieldLabel htmlFor="period_type">Tipo de Periodo *</FieldLabel>
                  <Select
                    value={formData.period_type}
                    onValueChange={(value) => setFormData({ ...formData, period_type: value })}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Selecciona el tipo" />
                    </SelectTrigger>
                    <SelectContent>
                      {periodTypes.map((type) => (
                        <SelectItem key={type.value} value={type.value}>
                          {type.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>

                <div className="grid grid-cols-2 gap-4">
                  <Field>
                    <FieldLabel htmlFor="start_date">Fecha de Inicio *</FieldLabel>
                    <Input
                      id="start_date"
                      type="date"
                      min={MIN_RECORD_DATE}
                      max={MAX_RECORD_DATE}
                      value={formData.start_date}
                      onChange={(e) => setFormData({ ...formData, start_date: e.target.value })}
                      required
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="end_date">Fecha de Fin *</FieldLabel>
                    <Input
                      id="end_date"
                      type="date"
                      min={MIN_RECORD_DATE}
                      max={MAX_RECORD_DATE}
                      value={formData.end_date}
                      onChange={(e) => setFormData({ ...formData, end_date: e.target.value })}
                      required
                    />
                  </Field>
                </div>

                <Field>
                  <FieldLabel htmlFor="period_name">Nombre del Periodo *</FieldLabel>
                  <Input
                    id="period_name"
                    value={formData.period_name}
                    onChange={(e) => setFormData({ ...formData, period_name: e.target.value })}
                    placeholder="Ej: 1ra Quincena Enero 2024"
                    required
                  />
                  <p className="text-xs text-muted-foreground mt-1">
                    Se genera automaticamente basado en las fechas seleccionadas
                  </p>
                </Field>

                <Field>
                  <FieldLabel htmlFor="payment_date">Fecha de Pago</FieldLabel>
                  <Input
                    id="payment_date"
                    type="date"
                    min={MIN_RECORD_DATE}
                    max={MAX_RECORD_DATE}
                    value={formData.payment_date}
                    onChange={(e) => setFormData({ ...formData, payment_date: e.target.value })}
                  />
                  <p className="text-xs text-muted-foreground mt-1">
                    Se sugiere el día 15 o el último día del mes según el periodo; si cae en fin de semana, se recorre al viernes hábil anterior. Puedes ajustarla manualmente.
                  </p>
                </Field>

                <Field>
                  <FieldLabel htmlFor="exchange_rate">Tipo de cambio del día (MXN por USD) *</FieldLabel>
                  <Input
                    id="exchange_rate"
                    inputMode="decimal"
                    value={exchangeRateValue}
                    onChange={(e) => setExchangeRate(e.target.value.replace(/[^0-9.,]/g, ""))}
                    placeholder={loadingPreviousRate ? "Buscando el de la nómina anterior..." : "Ej: 19.10"}
                    aria-describedby="exchange_rate_help"
                    required
                  />
                  <p id="exchange_rate_help" className="text-xs text-muted-foreground mt-1">
                    {previousRate
                      ? `Propuesto de "${previousRate.periodName}" (${formatRate(previousRate.rate)}). Se usa para todos los colaboradores en dólares.`
                      : "Se usa para todos los colaboradores que cobran en dólares."}
                  </p>
                </Field>

                <Field>
                  <FieldLabel htmlFor="payment_concept">Concepto de Pago</FieldLabel>
                  <Input
                    id="payment_concept"
                    value={formData.payment_concept}
                    onChange={(e) => setFormData({ ...formData, payment_concept: e.target.value })}
                    placeholder="Ej: Pago de nómina 1ra quincena"
                  />
                  <p className="text-xs text-muted-foreground mt-1">
                    Es el mismo concepto para todos los colaboradores de esta nómina.
                  </p>
                </Field>

                <Field>
                  <FieldLabel htmlFor="notes">Notas</FieldLabel>
                  <Textarea
                    id="notes"
                    value={formData.notes}
                    onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
                    placeholder="Notas adicionales sobre este periodo..."
                    rows={3}
                  />
                </Field>
              </CardContent>
            </Card>
          </div>

          {/* Sidebar */}
          <div className="space-y-6">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Wallet className="h-5 w-5" />
                  Resumen
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="text-sm space-y-2">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Tipo:</span>
                    <span className="font-medium">
                      {periodTypes.find(t => t.value === formData.period_type)?.label || "-"}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Agencia:</span>
                    <span className="font-medium">
                      {formData.agency_id === "global"
                        ? "Global (todas las agencias)"
                        : agencies.find(a => a.id === formData.agency_id)?.name || "-"}
                    </span>
                  </div>
                  {formData.start_date && formData.end_date && (
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">Dias:</span>
                      <span className="font-medium">
                        {Math.ceil((new Date(formData.end_date).getTime() - new Date(formData.start_date).getTime()) / (1000 * 60 * 60 * 24)) + 1} dias
                      </span>
                    </div>
                  )}
                </div>

                {formData.agency_id && (
                  <div className="pt-4 border-t">
                    {loadingRates ? (
                      <p className="flex items-center gap-2 text-sm text-muted-foreground">
                        <Spinner className="h-4 w-4" />
                        Buscando tasas de la nómina anterior...
                      </p>
                    ) : inheritedRatesError ? (
                      <p role="alert" className="text-sm text-destructive">
                        No se pudieron cargar las tasas de la nómina anterior.
                      </p>
                    ) : inheritedRates ? (
                      <PayrollTaxRatesSummary
                        config={inheritedRates.config}
                        warning={!inheritedRates.source}
                        origin={
                          inheritedRates.source
                            ? `Copiadas de "${inheritedRates.source.period_name}"${inheritedRates.source.status === "paid" ? " (pagada)" : ""}. Podrás cambiarlas antes de calcular, con motivo.`
                            : "No hay nómina anterior con tasas: se usará 0% en todo. Revísalas antes de calcular."
                        }
                      />
                    ) : null}
                  </div>
                )}

                <div className="pt-4 border-t">
                  <p className="text-xs text-muted-foreground mb-4">
                    Al crear el periodo, podras agregar al personal y calcular sus sueldos, deducciones y bonificaciones.
                  </p>
                  <Button
                    type="submit"
                    className="w-full"
                    disabled={saving || (!!formData.agency_id && !inheritedRates) || parseExchangeRate(exchangeRateValue) == null}
                  >
                    {saving ? (
                      <>
                        <Spinner className="mr-2 h-4 w-4" />
                        Creando...
                      </>
                    ) : (
                      <>
                        <Save className="mr-2 h-4 w-4" />
                        Crear Periodo
                      </>
                    )}
                  </Button>
                </div>
              </CardContent>
            </Card>
          </div>
        </div>
      </form>
    </div>
  )
}
