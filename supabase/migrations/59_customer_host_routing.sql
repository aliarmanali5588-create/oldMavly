-- Mavly customer hostname routing through Cloudflare to Railway.
--
-- The route table is not directly readable or writable. Public edge requests
-- use resolve_customer_host_route(hostname), which returns only an active,
-- Railway-backed mapping. Server-side writes require the separately provisioned
-- SHA-256 proof in customer_host_route_settings.

begin;

create table if not exists public.customer_host_route_settings (
  singleton boolean primary key default true check (singleton),
  secret_hash text not null check (secret_hash ~ '^[a-f0-9]{64}$'),
  updated_at timestamptz not null default now()
);

create table if not exists public.project_custom_domains (
  hostname text primary key,
  project_id text not null references public.projects (project_id) on delete cascade,
  verification_token text not null,
  status text not null default 'pending_verification'
    check (status in ('pending_verification', 'verified')),
  created_at timestamptz not null default now(),
  verified_at timestamptz,
  constraint project_custom_domains_hostname_check check (
    hostname = lower(hostname)
    and length(hostname) <= 253
    and hostname ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$'
    and hostname !~ '(^|\.)mavly\.xyz$'
  ),
  constraint project_custom_domains_verification_check check (
    (status = 'pending_verification' and verified_at is null)
    or (status = 'verified' and verified_at is not null)
  )
);

create index if not exists project_custom_domains_project_idx
  on public.project_custom_domains (project_id);

create table if not exists public.customer_host_routes (
  hostname text primary key,
  project_id text not null references public.project_deployments (project_id) on delete cascade,
  railway_origin text not null check (
    railway_origin ~ '^https://[a-z0-9][a-z0-9-]{0,62}(\.[a-z0-9][a-z0-9-]{0,62})*\.up\.railway\.app$'
  ),
  status text not null check (status in ('active', 'inactive')),
  updated_at timestamptz not null default now()
);

create index if not exists customer_host_routes_project_idx
  on public.customer_host_routes (project_id, status);

create or replace function public.deactivate_customer_host_routes_on_unpublish()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.provider <> 'railway'
     or new.status in ('unpublishing', 'unpublished', 'canceled') then
    update public.customer_host_routes r
       set status = 'inactive', updated_at = now()
     where r.project_id = new.project_id and r.status = 'active';
  end if;
  return new;
end;
$$;

drop trigger if exists customer_host_routes_unpublish_guard on public.project_deployments;
create trigger customer_host_routes_unpublish_guard
after update of provider, status on public.project_deployments
for each row
execute function public.deactivate_customer_host_routes_on_unpublish();

revoke all on function public.deactivate_customer_host_routes_on_unpublish() from public, anon, authenticated;

alter table public.customer_host_route_settings enable row level security;
alter table public.project_custom_domains enable row level security;
alter table public.customer_host_routes enable row level security;

drop policy if exists project_custom_domains_select_owner on public.project_custom_domains;
create policy project_custom_domains_select_owner
  on public.project_custom_domains
  for select
  to authenticated
  using (exists (
    select 1
      from public.projects p
     where p.project_id = project_custom_domains.project_id
       and p.user_id = (select auth.uid())
  ));

revoke all on public.customer_host_route_settings from anon, authenticated;
revoke all on public.project_custom_domains from anon, authenticated;
revoke all on public.customer_host_routes from anon, authenticated;
grant select on public.project_custom_domains to authenticated;

create or replace function public.request_customer_custom_domain(
  p_project_id text,
  p_hostname text
)
returns table(hostname text, verification_token text, status text)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_hostname text := lower(trim(p_hostname));
  v_token text;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.projects p
     where p.project_id = p_project_id and p.user_id = v_uid
  ) then
    raise exception 'project not found' using errcode = '42501';
  end if;
  if v_hostname is null
     or length(v_hostname) > 253
     or v_hostname !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$'
     or v_hostname ~ '(^|\.)mavly\.xyz$'
     or v_hostname ~ '^[0-9.]+$' then
    raise exception 'invalid hostname' using errcode = '22023';
  end if;

  if not exists (
    select 1 from public.project_deployments d
     where d.project_id = p_project_id
       and d.provider = 'railway'
       and d.status = 'ready'
       and d.railway_service_id is not null
  ) then
    raise exception 'a ready Railway deployment is required' using errcode = '55000';
  end if;
  if not exists (
    select 1 from public.project_custom_domains d
     where d.project_id = p_project_id and d.hostname = v_hostname
  ) and (
    select count(*) from public.project_custom_domains d
     where d.project_id = p_project_id
  ) >= 10 then
    raise exception 'project domain limit reached' using errcode = '54000';
  end if;

  v_token := encode(gen_random_bytes(24), 'hex');
  insert into public.project_custom_domains(hostname, project_id, verification_token)
  values (v_hostname, p_project_id, v_token)
  on conflict (hostname) do nothing;

  if not found then
    select d.verification_token, d.status
      into v_token, status
      from public.project_custom_domains d
     where d.hostname = v_hostname and d.project_id = p_project_id;
    if not found then
      raise exception 'hostname is already assigned' using errcode = '23505';
    end if;
  else
    status := 'pending_verification';
  end if;

  hostname := v_hostname;
  verification_token := v_token;
  return next;
end;
$$;

create or replace function public.mark_customer_custom_domain_verified(
  p_hostname text,
  p_secret_hash text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_hostname text := lower(trim(p_hostname));
  v_changed boolean := false;
begin
  if p_secret_hash is null or not exists (
    select 1 from public.customer_host_route_settings s
     where s.singleton and s.secret_hash = p_secret_hash
  ) then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  update public.project_custom_domains d
     set status = 'verified', verified_at = now()
   where d.hostname = v_hostname
     and d.status = 'pending_verification';
  return found;
end;
$$;

create or replace function public.sync_customer_host_route(
  p_project_id text,
  p_hostname text,
  p_railway_origin text,
  p_active boolean,
  p_secret_hash text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_hostname text := lower(trim(p_hostname));
begin
  if p_secret_hash is null or not exists (
    select 1 from public.customer_host_route_settings s
     where s.singleton and s.secret_hash = p_secret_hash
  ) then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.projects p where p.project_id = p_project_id
  ) then
    raise exception 'project not found' using errcode = 'P0002';
  end if;

  if p_active then
    if p_railway_origin is null
       or p_railway_origin !~ '^https://[a-z0-9][a-z0-9-]{0,62}(\.[a-z0-9][a-z0-9-]{0,62})*\.up\.railway\.app$' then
      raise exception 'invalid Railway origin' using errcode = '22023';
    end if;
    if not exists (
      select 1
        from public.project_deployments d
       where d.project_id = p_project_id
         and d.provider = 'railway'
         and d.status = 'ready'
         and d.mavly_domain_status = 'verified'
    ) then
      raise exception 'Railway deployment is not ready' using errcode = '55000';
    end if;
    if not (
      exists (
        select 1 from public.project_deployments d
         where d.project_id = p_project_id
           and d.mavly_hostname = v_hostname
           and d.provider = 'railway'
      )
      or exists (
        select 1 from public.project_custom_domains d
         where d.project_id = p_project_id
           and d.hostname = v_hostname
           and d.status = 'verified'
      )
    ) then
      raise exception 'hostname is not verified for this project' using errcode = '42501';
    end if;

    insert into public.customer_host_routes(hostname, project_id, railway_origin, status, updated_at)
    values (v_hostname, p_project_id, p_railway_origin, 'active', now())
    on conflict (hostname) do update
      set railway_origin = excluded.railway_origin,
          status = 'active',
          updated_at = now()
      where customer_host_routes.project_id = excluded.project_id;
    return found;
  end if;

  update public.customer_host_routes r
     set status = 'inactive', updated_at = now()
   where r.project_id = p_project_id;
  return found;
end;
$$;

create or replace function public.remove_customer_custom_domain(
  p_project_id text,
  p_hostname text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_hostname text := lower(trim(p_hostname));
begin
  if v_uid is null or not exists (
    select 1 from public.projects p
     where p.project_id = p_project_id and p.user_id = v_uid
  ) then
    raise exception 'project not found' using errcode = '42501';
  end if;

  update public.customer_host_routes r
     set status = 'inactive', updated_at = now()
   where r.project_id = p_project_id and r.hostname = v_hostname;
  delete from public.project_custom_domains d
   where d.project_id = p_project_id and d.hostname = v_hostname;
  return found;
end;
$$;

create or replace function public.resolve_customer_host_route(p_hostname text)
returns table(project_id text, railway_origin text)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select r.project_id, r.railway_origin
    from public.customer_host_routes r
    join public.projects p on p.project_id = r.project_id
   where r.hostname = lower(trim(p_hostname))
     and r.status = 'active'
     and (
       r.hostname = lower(p.project_id) || '.mavly.xyz'
       or exists (
         select 1 from public.project_custom_domains cd
          where cd.project_id = r.project_id
            and cd.hostname = r.hostname
            and cd.status = 'verified'
       )
     )
   limit 1
$$;

revoke all on function public.request_customer_custom_domain(text, text) from public, anon;
revoke all on function public.mark_customer_custom_domain_verified(text, text) from public, anon;
revoke all on function public.sync_customer_host_route(text, text, text, boolean, text) from public, anon;
revoke all on function public.remove_customer_custom_domain(text, text) from public, anon;
revoke all on function public.resolve_customer_host_route(text) from public;

grant execute on function public.request_customer_custom_domain(text, text) to authenticated;
grant execute on function public.mark_customer_custom_domain_verified(text, text) to authenticated, service_role;
grant execute on function public.sync_customer_host_route(text, text, text, boolean, text) to authenticated, service_role;
grant execute on function public.remove_customer_custom_domain(text, text) to authenticated;
grant execute on function public.resolve_customer_host_route(text) to anon, authenticated;

commit;
