-- Quita a `anon` los últimos permisos que tenía en public. Las páginas
-- /evaluacion/[token], /evaluacion-360/[token] y la encuesta de onboarding ya
-- validan el token en el servidor con service_role, así que el navegador no
-- necesita leer ni escribir estas tablas directamente.
-- Ejecutar SOLO después de desplegar el código de la rama v0/public-token-routes.

begin;

revoke all on table
  public.candidate_evaluations,
  public.evaluation_questions,
  public.evaluation_responses,
  public.evaluation_tokens,
  public.onboarding_surveys,
  public.staff_evaluation_assignments,
  public.staff_evaluation_responses,
  public.staff_evaluation_tokens,
  public.staff_evaluations
from anon;

-- Verificación: debe devolver 0 filas.
select table_name, privilege_type
  from information_schema.role_table_grants
 where grantee = 'anon' and table_schema = 'public';

commit;

-- Rollback (solo si algo falla tras desplegar):
-- grant select, update on public.candidate_evaluations, public.evaluation_tokens,
--   public.onboarding_surveys, public.staff_evaluation_assignments,
--   public.staff_evaluation_tokens, public.staff_evaluations to anon;
-- grant select on public.evaluation_questions to anon;
-- grant insert on public.evaluation_responses, public.staff_evaluation_responses to anon;
