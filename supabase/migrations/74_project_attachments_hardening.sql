-- Mavly — forward-only hardening for migration 73's chat attachments.
--
-- This does not rewrite migration history. It adds the same-project composite
-- relationships that were missing, makes an attachment's ordinal unique for a
-- run, replaces direct owner INSERT paths with owner-checked SECURITY DEFINER
-- RPCs, and tightens the private Storage policies so a signed path must match
-- an authoritative metadata row in the caller's own project.
--
-- Attachment functionality is preserved: the server still derives the Storage
-- path, the owner can still list/remove unused attachments, and a run still
-- reads the immutable binding rather than browser-supplied evidence.

begin;

do $$
begin
  if to_regclass('public.project_attachments') is null
     or to_regclass('public.project_run_attachments') is null then
    raise exception 'MIGRATION_73_REQUIRED' using errcode = '55000';
  end if;
end $$;

-- ── Unique keys required by the same-project foreign keys ───────────────────

create unique index if not exists project_attachments_project_id_id_idx
  on public.project_attachments (project_id, id);

create unique index if not exists project_runs_project_id_id_idx
  on public.project_runs (project_id, id);

create unique index if not exists project_run_attachments_run_ordinal_idx
  on public.project_run_attachments (run_id, ordinal);

comment on index project_run_attachments_run_ordinal_idx is
  'An attachment order is unambiguous for one run; a repeated ordinal is rejected rather than silently reordered.';

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.project_run_attachments'::regclass
      and conname = 'project_run_attachments_same_project_run_fk'
  ) then
    alter table public.project_run_attachments
      add constraint project_run_attachments_same_project_run_fk
      foreign key (project_id, run_id) references public.project_runs (project_id, id)
      on delete cascade;
  end if;
end $$;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.project_run_attachments'::regclass
      and conname = 'project_run_attachments_same_project_attachment_fk'
  ) then
    alter table public.project_run_attachments
      add constraint project_run_attachments_same_project_attachment_fk
      foreign key (project_id, attachment_id) references public.project_attachments (project_id, id)
      on delete cascade;
  end if;
end $$;

-- ── Metadata rows cannot name foreign or hand-chosen Storage paths ──────────

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.project_attachments'::regclass
      and conname = 'project_attachments_server_derived_path'
  ) then
    alter table public.project_attachments
      add constraint project_attachments_server_derived_path
      check (
        length(storage_path) <= 400
        and array_length(string_to_array(storage_path, '/'), 1) = 2
        and split_part(storage_path, '/', 1) = project_id
        and split_part(storage_path, '/', 2)
            = id::text || '.'
              || split_part(split_part(storage_path, '/', 2), '.', 2)
        and split_part(split_part(storage_path, '/', 2), '.', 2) ~ '^[a-z0-9]{1,8}$'
      );
  end if;
end $$;

-- ── Shared ownership check for the trusted write RPCs ───────────────────────

create or replace function public.project_attachment_caller_owns_project(p_project_id text)
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  -- service_role is already trusted; it still goes through the relationship
  -- checks in every write RPC below.
  if coalesce(auth.role(), '') = 'service_role' then
    return true;
  end if;
  if p_project_id is null or v_uid is null then
    return false;
  end if;
  return exists (
    select 1 from public.projects p
    where p.project_id = p_project_id
      and p.user_id = v_uid
  );
end;
$$;

comment on function public.project_attachment_caller_owns_project(text) is
  'Owner check for attachment writes. The caller may not name another user''s project; service_role still validates project/run/attachment relationships in the RPC.';

revoke all on function public.project_attachment_caller_owns_project(text)
  from public, anon;
grant execute on function public.project_attachment_caller_owns_project(text)
  to authenticated, service_role;

-- ── Trusted metadata write ──────────────────────────────────────────────────

create or replace function public.register_project_attachment(
  p_project_id text,
  p_attachment_id uuid,
  p_name text,
  p_mime text,
  p_size_bytes integer,
  p_kind text,
  p_storage_path text,
  p_extracted_text text,
  p_status text,
  p_warning text
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.project_attachment_caller_owns_project(p_project_id) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;

  if p_attachment_id is null
     or p_name is null or char_length(p_name) not between 1 and 255
     or p_mime is null or char_length(p_mime) not between 1 and 255
     or p_size_bytes is null or p_size_bytes <= 0 or p_size_bytes > 8388608
     or p_kind is null
        or p_kind not in ('image','pdf','sheet','doc','slides','text','code','data','file')
     or p_status is null or p_status not in ('ready', 'unreadable')
     or p_storage_path is null or char_length(p_storage_path) > 400
     or (p_extracted_text is not null and char_length(p_extracted_text) > 120000)
     or (p_warning is not null and char_length(p_warning) > 300) then
    raise exception 'ATTACHMENT_INVALID' using errcode = '22023';
  end if;

  if not exists (
    select 1
    from storage.buckets b
    where b.id = 'project-attachments'
      and p_mime = any(coalesce(b.allowed_mime_types, '{}'::text[]))
  ) then
    raise exception 'ATTACHMENT_MIME_NOT_ALLOWED' using errcode = '22023';
  end if;

  if not (
    array_length(string_to_array(p_storage_path, '/'), 1) = 2
    and split_part(p_storage_path, '/', 1) = p_project_id
    and split_part(p_storage_path, '/', 2)
        = p_attachment_id::text || '.'
          || split_part(split_part(p_storage_path, '/', 2), '.', 2)
    and split_part(split_part(p_storage_path, '/', 2), '.', 2) ~ '^[a-z0-9]{1,8}$'
  ) then
    raise exception 'ATTACHMENT_PATH_INVALID' using errcode = '22023';
  end if;

  insert into public.project_attachments (
    id, project_id, name, mime, size_bytes, kind, storage_path,
    extracted_text, status, warning
  )
  values (
    p_attachment_id, p_project_id, p_name, p_mime, p_size_bytes, p_kind,
    p_storage_path, p_extracted_text, p_status, p_warning
  );
end;
$$;

comment on function public.register_project_attachment(text, uuid, text, text, integer, text, text, text, text, text) is
  'The only supported owner-scoped attachment metadata write. It validates the server-derived path, MIME and project ownership.';

revoke all on function public.register_project_attachment(text, uuid, text, text, integer, text, text, text, text, text)
  from public, anon;
grant execute on function public.register_project_attachment(text, uuid, text, text, integer, text, text, text, text, text)
  to authenticated, service_role;

-- ── Trusted immutable run binding ───────────────────────────────────────────

create or replace function public.bind_project_run_attachments(
  p_project_id text,
  p_run_id uuid,
  p_attachment_ids uuid[]
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_existing uuid[];
begin
  if not public.project_attachment_caller_owns_project(p_project_id) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;

  if p_run_id is null or p_attachment_ids is null
     or cardinality(p_attachment_ids) > 20
     or exists (select 1 from unnest(p_attachment_ids) u(id) where u.id is null)
     or (select count(*) from unnest(p_attachment_ids) u(id))
        <> (select count(distinct u.id) from unnest(p_attachment_ids) u(id)) then
    raise exception 'RUN_ATTACHMENT_BIND_INVALID' using errcode = '22023';
  end if;

  if not exists (
    select 1 from public.project_runs r
    where r.id = p_run_id
      and r.project_id = p_project_id
  ) then
    raise exception 'PROJECT_RUN_FORBIDDEN' using errcode = '42501';
  end if;

  if exists (
    select 1
    from unnest(p_attachment_ids) u(id)
    where not exists (
      select 1 from public.project_attachments a
      where a.id = u.id
        and a.project_id = p_project_id
    )
  ) then
    raise exception 'ATTACHMENT_FORBIDDEN' using errcode = '42501';
  end if;

  select array_agg(b.attachment_id order by b.ordinal)
    into v_existing
  from public.project_run_attachments b
  where b.run_id = p_run_id;

  if cardinality(p_attachment_ids) = 0 then
    if v_existing is not null then
      raise exception 'RUN_ATTACHMENT_BIND_CONFLICT' using errcode = '23505';
    end if;
    return;
  end if;

  -- A repeated admission with the same ordered set is idempotent. Any other
  -- second binding of a run is refused; the worker's evidence is immutable.
  if v_existing is not null then
    if v_existing = p_attachment_ids then
      return;
    end if;
    raise exception 'RUN_ATTACHMENT_BIND_CONFLICT' using errcode = '23505';
  end if;

  insert into public.project_run_attachments (run_id, project_id, attachment_id, ordinal)
  select p_run_id, p_project_id, u.id, u.ordinal - 1
  from unnest(p_attachment_ids) with ordinality as u(id, ordinal);
end;
$$;

comment on function public.bind_project_run_attachments(text, uuid, uuid[]) is
  'Binds exactly one owner-verified attachment set to one run of the same project. Rebinding a different set is refused.';

revoke all on function public.bind_project_run_attachments(text, uuid, uuid[])
  from public, anon;
grant execute on function public.bind_project_run_attachments(text, uuid, uuid[])
  to authenticated, service_role;

-- ── Remove direct owner INSERT paths ────────────────────────────────────────

drop policy if exists "project_attachments_insert_own" on public.project_attachments;
drop policy if exists "project_run_attachments_insert_own" on public.project_run_attachments;

revoke all on public.project_attachments from public, anon;
revoke all on public.project_run_attachments from public, anon;
revoke insert, update on public.project_attachments from authenticated;
revoke insert, update, delete on public.project_run_attachments from authenticated;
grant select, delete on public.project_attachments to authenticated;
grant select on public.project_run_attachments to authenticated;

-- ── Private Storage policies ────────────────────────────────────────────────

-- A bound attachment is evidence for a durable run. It may not be removed
-- while that run can still read it.
drop policy if exists "project_attachments_delete_own" on public.project_attachments;
create policy "project_attachments_delete_own"
  on public.project_attachments
  for delete
  to authenticated
  using (
    exists (
      select 1 from public.projects p
      where p.project_id = project_attachments.project_id
        and p.user_id = (select auth.uid())
    )
    and not exists (
      select 1 from public.project_run_attachments b
      where b.attachment_id = project_attachments.id
    )
  );

drop policy if exists "project_attachments_storage_select" on storage.objects;
create policy "project_attachments_storage_select"
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'project-attachments'
    and exists (
      select 1
      from (
        select a.storage_path as object_path, a.project_id as owner_project_id
        from public.project_attachments a
      ) as meta
      where meta.object_path = name
        and meta.owner_project_id = (storage.foldername(name))[1]
        and exists (
          select 1 from public.projects p
          where p.project_id = meta.owner_project_id
            and p.user_id = (select auth.uid())
        )
    )
  );

-- Upload happens before metadata exists, so the INSERT policy can only prove
-- that the path is a server-shaped path inside the caller's own project. The
-- register RPC then creates the only metadata row that can make it readable.
drop policy if exists "project_attachments_storage_insert" on storage.objects;
create policy "project_attachments_storage_insert"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'project-attachments'
    and array_length(string_to_array(name, '/'), 1) = 2
    and (storage.foldername(name))[2] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[a-z0-9]{1,8}$'
    and exists (
      select 1 from public.projects p
      where p.project_id = (storage.foldername(name))[1]
        and p.user_id = (select auth.uid())
    )
  );

drop policy if exists "project_attachments_storage_delete" on storage.objects;
create policy "project_attachments_storage_delete"
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'project-attachments'
    and exists (
      select 1
      from (
        select a.storage_path as object_path, a.project_id as owner_project_id, a.id as attachment_row_id
        from public.project_attachments a
      ) as meta
      where meta.object_path = name
        and meta.owner_project_id = (storage.foldername(name))[1]
        and not exists (
          select 1 from public.project_run_attachments b
          where b.attachment_id = meta.attachment_row_id
        )
        and exists (
          select 1 from public.projects p
          where p.project_id = meta.owner_project_id
            and p.user_id = (select auth.uid())
        )
    )
  );

commit;
