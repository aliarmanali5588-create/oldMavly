-- Restore least-privilege access to the generation worker schema marker.
--
-- The worker calls this public, zero-argument function using the service-role
-- Supabase client. Keep it invoker-security and grant execution only to the
-- worker's database role.

begin;

revoke all on function public.generation_worker_schema_version()
  from public, anon, authenticated;

grant execute on function public.generation_worker_schema_version()
  to service_role;

commit;
