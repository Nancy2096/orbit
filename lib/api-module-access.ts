import "server-only"

import { NextResponse } from "next/server"
import type { SupabaseClient } from "@supabase/supabase-js"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { getModulesForPath } from "@/lib/permission-access"

export interface ModuleAccess {
  userId: string
  service: SupabaseClient
  allAgencies: boolean
  canAccessAgency: (agencyId: string | null | undefined) => boolean
}

// Mismo criterio que el panel: superadmin tiene acceso total; el resto necesita
// alguno de los módulos que protegen `dashboardPath`. is_global_access solo amplía
// el alcance a todas las agencias, no otorga módulos.
export async function requireModuleAccess(
  dashboardPath: string,
  forbiddenMessage: string,
): Promise<ModuleAccess | NextResponse> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: "No autenticado" }, { status: 401 })

  const service = createAdminClient()
  const forbidden = NextResponse.json({ error: forbiddenMessage }, { status: 403 })

  const { data: userRow } = await service
    .from("users")
    .select("role_id, is_global_access, is_active, role:roles(name)")
    .eq("id", user.id)
    .maybeSingle()
  if (!userRow || userRow.is_active === false) return forbidden

  const role = Array.isArray(userRow.role) ? userRow.role[0] : userRow.role
  const isSuperadmin = (role as { name?: string } | null)?.name === "superadmin"

  let hasModule = isSuperadmin
  if (!hasModule && userRow.role_id) {
    const requiredModules = getModulesForPath(dashboardPath) ?? []
    const { data: rolePerms } = await service
      .from("role_permissions")
      .select("permission:permissions(module)")
      .eq("role_id", userRow.role_id)
    hasModule = (rolePerms ?? []).some((row) => {
      const perm = Array.isArray(row.permission) ? row.permission[0] : row.permission
      const moduleName = (perm as { module?: string } | null)?.module
      return !!moduleName && requiredModules.includes(moduleName)
    })
  }
  if (!hasModule) return forbidden

  const allAgencies = isSuperadmin || userRow.is_global_access === true
  let agencyIds = new Set<string>()
  if (!allAgencies) {
    const { data: links } = await service.from("user_agencies").select("agency_id").eq("user_id", user.id)
    agencyIds = new Set((links ?? []).map((l) => l.agency_id as string))
  }

  return {
    userId: user.id,
    service,
    allAgencies,
    canAccessAgency: (agencyId) => (agencyId ? allAgencies || agencyIds.has(agencyId) : allAgencies),
  }
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
