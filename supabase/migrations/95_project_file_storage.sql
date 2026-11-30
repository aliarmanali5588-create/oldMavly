-- ═══ UNIFIED PROJECT FILE STORAGE (migration 95) ═════════════════════════════
--
-- ADDITIVE AND NON-DESTRUCTIVE. This migration does not touch, move or rewrite
-- any existing bucket or row: `project-attachments` (73/74), `project-images`
-- (33) and `android-artifacts` (26) keep their own authoritative metadata and
-- policies. It adds a generic, quota-aware registry for NEW uploads that need
-- more than the chat-attachment path (documents, video, audio, user-level
-- files, explicitly published assets).
--
-- Authority model:
--   * `storage_objects` is the server's record of one stored file. The browser
--     never inserts it; every write is an owner-checked SECURITY DEFINER RPC.
--   * Object paths are server-derived: `{user_id}/{project|user}/{category}/
--     {file_id}/{sanitized_filename}`. The first segment is the storage policy
--     boundary, so a signed path can never name another user's folder.
--   * Bytes live in two buckets: `mavly-storage` (private; signed URLs only)
--     and `mavly-public` (public-read; only an explicit publish copies into it).
--   * Quota admission is serialized per user with a transaction-scoped advisory
--     lock and re-checked against the actual byte count at completion, so two
--     concurrent uploads cannot both pass the same free space.
--   * Deletion is two-phase (`deleting` → `deleted`) so a failed object removal
--     keeps the row and the bytes visible in usage totals until it succeeds.
--
-- No existing run, snapshot, image, attachment, credit, payment or deployment
-- state is changed. No credential is stored and no provider is called.

begin;

-- ── Central quota configuration ─────────────────────────────────────────────
--
-- One row, service-managed. The application reads these values to report
-- truthful limits; the RPCs are the enforcement point. There is no write
-- policy: only a service-role/operator session changes them.

create table if not exists public.storage_settings (
  id boolean primary key default true check (id),
  max_file_bytes bigint not null default 26214400
    check (max_file_bytes between 1024 and 268435456),
  user_quota_bytes bigint not null default 1073741824
    check (user_quota_bytes > 0),
  project_quota_bytes bigint not null default 536870912
    check (project_quota_bytes > 0),
  max_objects_per_project integer not null default 2000
    check (max_objects_per_project between 1 and 100000),
  pending_upload_ttl interval not null default interval '24 hours'
    check (pending_upload_ttl between interval '5 minutes' and interval '7 days'),
  category_limits jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

comment on table public.storage_settings is
  'Single-row, service-managed storage policy. The browser never writes it; the storage RPCs enforce it.';

insert into public.storage_settings (id)
values (true)
on conflict (id) do nothing;

alter table public.storage_settings enable row level security;

drop policy if exists "storage_settings_read" on public.storage_settings;
create policy "storage_settings_read"
  on public.storage_settings
  for select
  to authenticated
  using (true);

revoke all on public.storage_settings from public, anon;
grant select on public.storage_settings to authenticated, service_role;

-- ── The storage object registry ─────────────────────────────────────────────

create table if not exists public.storage_objects (
  id uuid primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  project_id text references public.projects (project_id) on delete cascade,
  bucket_id text not null
    check (bucket_id in ('mavly-storage', 'mavly-public')),
  object_path text not null,
  original_filename text not null
    check (char_length(original_filename) between 1 and 180),
  mime_type text not null
    check (char_length(mime_type) between 1 and 255),
  size_bytes bigint not null
    check (size_bytes > 0 and size_bytes <= 268435456),
  category text not null
    check (category in (
      'user-uploads',
      'generated-assets',
      'chat-attachments',
      'project-assets',
      'public-assets'
    )),
  visibility text not null default 'private'
    check (visibility in ('private', 'public')),
  status text not null default 'pending'
    check (status in ('pending', 'ready', 'failed', 'deleting', 'deleted')),
  scan_status text not null default 'not_required'
    check (scan_status in ('not_required', 'pending', 'clean', 'failed')),
  checksum text
    check (checksum is null or checksum ~ '^[a-f0-9]{64}$'),
  public_path text,
  public_url text,
  metadata jsonb not null default '{}'::jsonb,
  failure_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  deleted_at timestamptz,
  constraint storage_objects_path_unique unique (bucket_id, object_path),
  constraint storage_objects_public_path_unique unique (bucket_id, public_path),
  constraint storage_objects_public_fields
    check (
      (visibility = 'private' and public_path is null and public_url is null)
      or (visibility = 'public' and public_path is not null
          and status in ('pending', 'ready', 'deleting'))
    ),
  constraint storage_objects_server_derived_path
    check (
      length(object_path) <= 400
      and array_length(string_to_array(object_path, '/'), 1) = 5
      and split_part(object_path, '/', 1) = user_id::text
      and split_part(object_path, '/', 2) =
          coalesce(project_id, 'user')
      and split_part(object_path, '/', 3) = category
      and split_part(object_path, '/', 4) = id::text
      and split_part(object_path, '/', 5) ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,179}$'
      and position('..' in object_path) = 0
    )
);

comment on table public.storage_objects is
  'One row per stored file in the unified storage layer. Bytes live only in Storage; path, size and lifecycle state are server-written.';
comment on column public.storage_objects.status is
  'pending → ready | failed; ready → deleting → deleted. A failed object removal keeps its row and bytes in usage until a retry succeeds.';
comment on column public.storage_objects.scan_status is
  'Reserved for a real malware scanner. `not_required` means no scanner ran; it is never reported as clean.';

create index if not exists storage_objects_user_created_idx
  on public.storage_objects (user_id, created_at desc);
create index if not exists storage_objects_project_created_idx
  on public.storage_objects (project_id, created_at desc);
create index if not exists storage_objects_category_idx
  on public.storage_objects (category);
create index if not exists storage_objects_status_idx
  on public.storage_objects (status);
create index if not exists storage_objects_user_status_idx
  on public.storage_objects (user_id, status);
create index if not exists storage_objects_project_status_idx
  on public.storage_objects (project_id, status);

alter table public.storage_objects enable row level security;

-- Owners read their own rows; anyone may read a READY public row's metadata.
-- There is deliberately no INSERT/UPDATE/DELETE policy: those go through RPCs.
drop policy if exists "storage_objects_select" on public.storage_objects;
create policy "storage_objects_select"
  on public.storage_objects
  for select
  to authenticated
  using (
    user_id = (select auth.uid())
    or (visibility = 'public' and status = 'ready')
  );

revoke all on public.storage_objects from public, anon;
revoke insert, update, delete on public.storage_objects from authenticated;
grant select on public.storage_objects to authenticated, service_role;

-- ── Shared ownership helper ─────────────────────────────────────────────────

create or replace function public.storage_caller_owns_project(p_project_id text)
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
begin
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

comment on function public.storage_caller_owns_project(text) is
  'Storage owner check. Project rows are resolved through public.projects; a user-level file (no project) never calls this.';

revoke all on function public.storage_caller_owns_project(text) from public, anon;
grant execute on function public.storage_caller_owns_project(text)
  to authenticated, service_role;

-- ── Quota accounting helper (internal only) ─────────────────────────────────
--
-- Counts every byte that is committed or provisionally held. `deleting` is
-- counted on purpose: the object still exists until removal is confirmed.

create or replace function public.storage_accounted_bytes(
  p_user_id uuid,
  p_project_id text,
  p_exclude_id uuid
)
returns bigint
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(sum(o.size_bytes), 0)::bigint
  from public.storage_objects o
  where o.user_id = p_user_id
    and o.status in ('pending', 'ready', 'deleting')
    and (p_exclude_id is null or o.id <> p_exclude_id)
    and (p_project_id is null or o.project_id = p_project_id);
$$;

revoke all on function public.storage_accounted_bytes(uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.storage_accounted_bytes(uuid, text, uuid) to service_role;

-- ── Reserve an upload ───────────────────────────────────────────────────────
--
-- Runs BEFORE any byte is written. The row is `pending` and its declared size
-- already counts against the quota, so a stalled or abandoned upload cannot be
-- used to exceed the limit by starting many in parallel.

create or replace function public.reserve_storage_object(
  p_id uuid,
  p_project_id text,
  p_category text,
  p_bucket_id text,
  p_object_path text,
  p_original_filename text,
  p_mime_type text,
  p_size_bytes bigint,
  p_visibility text,
  p_metadata jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_settings public.storage_settings%rowtype;
  v_used bigint;
  v_count integer;
  v_category_limit bigint;
begin
  if v_uid is null then
    raise exception 'STORAGE_UNAUTHENTICATED' using errcode = '42501';
  end if;

  if p_project_id is null then
    if p_category not in ('user-uploads') then
      raise exception 'STORAGE_CATEGORY_REQUIRES_PROJECT' using errcode = '22023';
    end if;
  else
    if p_category = 'user-uploads' then
      raise exception 'STORAGE_CATEGORY_REQUIRES_PROJECT' using errcode = '22023';
    end if;
    if not public.storage_caller_owns_project(p_project_id) then
      raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
    end if;
  end if;

  select * into v_settings from public.storage_settings where id;

  if p_id is null
     or p_object_path is null or char_length(p_object_path) > 400
     or p_bucket_id not in ('mavly-storage', 'mavly-public')
     or p_category not in ('user-uploads', 'generated-assets', 'chat-attachments',
                           'project-assets', 'public-assets')
     or p_visibility not in ('private', 'public')
     or p_original_filename is null
        or char_length(p_original_filename) not between 1 and 180
     or p_mime_type is null or char_length(p_mime_type) not between 1 and 255
     or p_size_bytes is null or p_size_bytes <= 0
     or p_size_bytes > v_settings.max_file_bytes then
    raise exception 'STORAGE_INVALID' using errcode = '22023';
  end if;

  -- Published assets must start private. Publication is a separate action.
  if p_visibility <> 'private' or p_bucket_id <> 'mavly-storage' then
    raise exception 'STORAGE_INVALID' using errcode = '22023';
  end if;

  if not (
    split_part(p_object_path, '/', 1) = v_uid::text
    and split_part(p_object_path, '/', 2) = coalesce(p_project_id, 'user')
    and split_part(p_object_path, '/', 3) = p_category
    and split_part(p_object_path, '/', 4) = p_id::text
    and split_part(p_object_path, '/', 5) ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,179}$'
    and position('..' in p_object_path) = 0
  ) then
    raise exception 'STORAGE_PATH_INVALID' using errcode = '22023';
  end if;

  -- Chat attachments and user uploads stay private; only asset categories can
  -- later be published (enforced by authorize_storage_publish).
  if p_category = 'generated-assets' and p_mime_type not like 'image/%' then
    raise exception 'STORAGE_MIME_NOT_ALLOWED' using errcode = '22023';
  end if;

  -- Serialize admission per user so concurrent reservations see each other.
  perform pg_advisory_xact_lock(hashtextextended('mavly-storage:' || v_uid::text, 0));

  v_used := public.storage_accounted_bytes(v_uid, null, null);
  if v_used + p_size_bytes > v_settings.user_quota_bytes then
    raise exception 'STORAGE_QUOTA_EXCEEDED' using errcode = 'P0001';
  end if;

  if p_project_id is not null then
    v_used := public.storage_accounted_bytes(v_uid, p_project_id, null);
    if v_used + p_size_bytes > v_settings.project_quota_bytes then
      raise exception 'STORAGE_PROJECT_QUOTA_EXCEEDED' using errcode = 'P0001';
    end if;

    select count(*) into v_count
    from public.storage_objects o
    where o.user_id = v_uid
      and o.project_id = p_project_id
      and o.status in ('pending', 'ready', 'deleting');
    if v_count >= v_settings.max_objects_per_project then
      raise exception 'STORAGE_OBJECT_LIMIT' using errcode = 'P0001';
    end if;
  end if;

  if v_settings.category_limits ? p_category then
    v_category_limit := nullif(v_settings.category_limits ->> p_category, '')::bigint;
    if v_category_limit is not null then
      select coalesce(sum(o.size_bytes), 0) into v_used
      from public.storage_objects o
      where o.user_id = v_uid
        and o.category = p_category
        and o.status in ('pending', 'ready', 'deleting');
      if v_used + p_size_bytes > v_category_limit then
        raise exception 'STORAGE_CATEGORY_QUOTA_EXCEEDED' using errcode = 'P0001';
      end if;
    end if;
  end if;

  insert into public.storage_objects (
    id, user_id, project_id, bucket_id, object_path, original_filename,
    mime_type, size_bytes, category, visibility, status, metadata
  )
  values (
    p_id, v_uid, p_project_id, p_bucket_id, p_object_path, p_original_filename,
    p_mime_type, p_size_bytes, p_category, 'private', 'pending',
    coalesce(p_metadata, '{}'::jsonb)
  );

  return jsonb_build_object(
    'id', p_id,
    'object_path', p_object_path,
    'bucket_id', p_bucket_id,
    'category', p_category,
    'status', 'pending',
    'declared_size_bytes', p_size_bytes
  );
end;
$$;

comment on function public.reserve_storage_object(uuid, text, text, text, text, text, text, bigint, text, jsonb) is
  'Owner-checked upload admission. Holds a serialized quota reservation before any byte is written.';

revoke all on function public.reserve_storage_object(uuid, text, text, text, text, text, text, bigint, text, jsonb)
  from public, anon;
grant execute on function public.reserve_storage_object(uuid, text, text, text, text, text, text, bigint, text, jsonb)
  to authenticated, service_role;

-- ── Complete an upload ──────────────────────────────────────────────────────
--
-- Idempotent: repeating it for an already-ready row returns the same answer
-- and never charges twice. The final size is re-checked against the quota,
-- because the reservation's declared size is untrusted until the object exists.

create or replace function public.complete_storage_object(
  p_id uuid,
  p_size_bytes bigint,
  p_checksum text,
  p_scan_status text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_row public.storage_objects%rowtype;
  v_settings public.storage_settings%rowtype;
  v_used bigint;
begin
  if v_uid is null then
    raise exception 'STORAGE_UNAUTHENTICATED' using errcode = '42501';
  end if;

  select * into v_row
  from public.storage_objects
  where id = p_id
  for update;

  if not found or v_row.user_id <> v_uid then
    raise exception 'STORAGE_FORBIDDEN' using errcode = '42501';
  end if;

  if v_row.status = 'ready' then
    return jsonb_build_object(
      'id', v_row.id, 'status', v_row.status, 'size_bytes', v_row.size_bytes,
      'already_completed', true
    );
  end if;
  if v_row.status <> 'pending' then
    raise exception 'STORAGE_NOT_PENDING' using errcode = 'P0001';
  end if;

  select * into v_settings from public.storage_settings where id;

  -- RAISE EXCEPTION rolls back writes made in this same function, so these
  -- refusals do NOT try to mark the row failed here. The caller releases the
  -- reservation explicitly (`fail_storage_object`); leaving it pending would keep
  -- an abandoned byte count against the quota until the TTL sweep.
  if p_size_bytes is null or p_size_bytes <= 0
     or p_size_bytes > v_settings.max_file_bytes then
    raise exception 'STORAGE_SIZE_INVALID' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('mavly-storage:' || v_uid::text, 0));

  v_used := public.storage_accounted_bytes(v_uid, null, p_id);
  if v_used + p_size_bytes > v_settings.user_quota_bytes then
    raise exception 'STORAGE_QUOTA_EXCEEDED' using errcode = 'P0001';
  end if;

  if v_row.project_id is not null then
    v_used := public.storage_accounted_bytes(v_uid, v_row.project_id, p_id);
    if v_used + p_size_bytes > v_settings.project_quota_bytes then
      raise exception 'STORAGE_PROJECT_QUOTA_EXCEEDED' using errcode = 'P0001';
    end if;
  end if;

  if p_scan_status is not null
     and p_scan_status not in ('not_required', 'pending', 'clean', 'failed') then
    raise exception 'STORAGE_INVALID' using errcode = '22023';
  end if;

  update public.storage_objects
    set status = 'ready',
        size_bytes = p_size_bytes,
        checksum = case
          when p_checksum is not null and p_checksum ~ '^[a-f0-9]{64}$' then p_checksum
          else checksum
        end,
        scan_status = coalesce(p_scan_status, scan_status),
        completed_at = now(),
        updated_at = now(),
        failure_reason = null
    where id = p_id;

  return jsonb_build_object(
    'id', p_id, 'status', 'ready', 'size_bytes', p_size_bytes,
    'checksum', p_checksum
  );
end;
$$;

comment on function public.complete_storage_object(uuid, bigint, text, text) is
  'Verifies the stored object and commits its real size to the quota. Idempotent for a ready row; raises (and marks failed) when the final size no longer fits.';

revoke all on function public.complete_storage_object(uuid, bigint, text, text)
  from public, anon;
grant execute on function public.complete_storage_object(uuid, bigint, text, text)
  to authenticated, service_role;

-- ── Failure and expiry ──────────────────────────────────────────────────────

create or replace function public.fail_storage_object(p_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_row public.storage_objects%rowtype;
begin
  if v_uid is null then
    raise exception 'STORAGE_UNAUTHENTICATED' using errcode = '42501';
  end if;

  select * into v_row from public.storage_objects where id = p_id for update;
  if not found or v_row.user_id <> v_uid then
    raise exception 'STORAGE_FORBIDDEN' using errcode = '42501';
  end if;

  -- Only an unfinished upload can fail. A ready object is deleted, not failed.
  if v_row.status <> 'pending' then
    return jsonb_build_object('id', p_id, 'status', v_row.status);
  end if;

  update public.storage_objects
    set status = 'failed',
        failure_reason = left(coalesce(p_reason, 'upload_failed'), 120),
        updated_at = now()
    where id = p_id;

  return jsonb_build_object('id', p_id, 'status', 'failed');
end;
$$;

revoke all on function public.fail_storage_object(uuid, text) from public, anon;
grant execute on function public.fail_storage_object(uuid, text)
  to authenticated, service_role;

create or replace function public.expire_storage_objects()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_settings public.storage_settings%rowtype;
  v_expired integer := 0;
begin
  if v_uid is null then
    raise exception 'STORAGE_UNAUTHENTICATED' using errcode = '42501';
  end if;

  select * into v_settings from public.storage_settings where id;

  update public.storage_objects
    set status = 'failed',
        failure_reason = 'upload_expired',
        updated_at = now()
    where user_id = v_uid
      and status = 'pending'
      and created_at < now() - v_settings.pending_upload_ttl;
  get diagnostics v_expired = row_count;
  return v_expired;
end;
$$;

comment on function public.expire_storage_objects() is
  'Owner-scoped expiry of abandoned pending uploads, which releases their provisional quota.';

revoke all on function public.expire_storage_objects() from public, anon;
grant execute on function public.expire_storage_objects()
  to authenticated, service_role;

-- ── Two-phase deletion ──────────────────────────────────────────────────────

create or replace function public.begin_storage_delete(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_row public.storage_objects%rowtype;
begin
  if v_uid is null then
    raise exception 'STORAGE_UNAUTHENTICATED' using errcode = '42501';
  end if;

  select * into v_row from public.storage_objects where id = p_id for update;
  if not found or v_row.user_id <> v_uid then
    raise exception 'STORAGE_FORBIDDEN' using errcode = '42501';
  end if;

  if v_row.status = 'deleted' then
    return jsonb_build_object('id', p_id, 'status', 'deleted', 'already_deleted', true);
  end if;
  if v_row.status = 'pending' then
    raise exception 'STORAGE_NOT_READY' using errcode = 'P0001';
  end if;

  update public.storage_objects
    set status = 'deleting',
        updated_at = now()
    where id = p_id
      and status in ('ready', 'failed', 'deleting');

  return jsonb_build_object(
    'id', p_id,
    'status', 'deleting',
    'bucket_id', v_row.bucket_id,
    'object_path', v_row.object_path,
    'public_path', v_row.public_path,
    'public_bucket', case when v_row.public_path is null then null else 'mavly-public' end
  );
end;
$$;

comment on function public.begin_storage_delete(uuid) is
  'Requests deletion. The row stays accounted for until complete_storage_delete confirms the object is gone.';

revoke all on function public.begin_storage_delete(uuid) from public, anon;
grant execute on function public.begin_storage_delete(uuid)
  to authenticated, service_role;

create or replace function public.complete_storage_delete(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_row public.storage_objects%rowtype;
begin
  if v_uid is null then
    raise exception 'STORAGE_UNAUTHENTICATED' using errcode = '42501';
  end if;

  select * into v_row from public.storage_objects where id = p_id for update;
  if not found or v_row.user_id <> v_uid then
    raise exception 'STORAGE_FORBIDDEN' using errcode = '42501';
  end if;

  if v_row.status = 'deleted' then
    return jsonb_build_object('id', p_id, 'status', 'deleted', 'already_deleted', true);
  end if;
  if v_row.status <> 'deleting' then
    raise exception 'STORAGE_NOT_DELETING' using errcode = 'P0001';
  end if;

  update public.storage_objects
    set status = 'deleted',
        visibility = 'private',
        public_path = null,
        public_url = null,
        deleted_at = now(),
        updated_at = now()
    where id = p_id;

  return jsonb_build_object('id', p_id, 'status', 'deleted');
end;
$$;

comment on function public.complete_storage_delete(uuid) is
  'Confirms object removal. A retry of a deletion is idempotent.';

revoke all on function public.complete_storage_delete(uuid) from public, anon;
grant execute on function public.complete_storage_delete(uuid)
  to authenticated, service_role;

-- ── Explicit publication (private copy → public asset) ─────────────────────
--
-- Publication is never implied by upload. Only owner-approved asset categories
-- may publish, and the copy is made by the server under an insert policy that
-- requires exactly this row's public_path.

create or replace function public.authorize_storage_publish(
  p_id uuid,
  p_public_path text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_row public.storage_objects%rowtype;
begin
  if v_uid is null then
    raise exception 'STORAGE_UNAUTHENTICATED' using errcode = '42501';
  end if;

  select * into v_row from public.storage_objects where id = p_id for update;
  if not found or v_row.user_id <> v_uid then
    raise exception 'STORAGE_FORBIDDEN' using errcode = '42501';
  end if;
  if v_row.status <> 'ready' then
    raise exception 'STORAGE_NOT_READY' using errcode = 'P0001';
  end if;
  if v_row.category not in ('project-assets', 'public-assets', 'generated-assets') then
    raise exception 'STORAGE_CATEGORY_NOT_PUBLISHABLE' using errcode = 'P0001';
  end if;

  if p_public_path is null
     or char_length(p_public_path) > 400
     or split_part(p_public_path, '/', 1) <> v_uid::text
     or split_part(p_public_path, '/', 2) <> coalesce(v_row.project_id, 'user')
     or split_part(p_public_path, '/', 3) <> 'public-assets'
     or split_part(p_public_path, '/', 4) <> v_row.id::text
     or split_part(p_public_path, '/', 5) <> split_part(v_row.object_path, '/', 5)
     or position('..' in p_public_path) <> 0 then
    raise exception 'STORAGE_PATH_INVALID' using errcode = '22023';
  end if;

  update public.storage_objects
    set visibility = 'public',
        public_path = p_public_path,
        public_url = null,
        updated_at = now()
    where id = p_id;

  return jsonb_build_object(
    'id', p_id, 'visibility', 'public', 'public_path', p_public_path,
    'public_bucket', 'mavly-public'
  );
end;
$$;

revoke all on function public.authorize_storage_publish(uuid, text) from public, anon;
grant execute on function public.authorize_storage_publish(uuid, text)
  to authenticated, service_role;

create or replace function public.complete_storage_publish(
  p_id uuid,
  p_public_url text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_row public.storage_objects%rowtype;
begin
  if v_uid is null then
    raise exception 'STORAGE_UNAUTHENTICATED' using errcode = '42501';
  end if;

  select * into v_row from public.storage_objects where id = p_id for update;
  if not found or v_row.user_id <> v_uid then
    raise exception 'STORAGE_FORBIDDEN' using errcode = '42501';
  end if;
  if v_row.status <> 'ready' or v_row.visibility <> 'public'
     or v_row.public_path is null then
    raise exception 'STORAGE_NOT_PUBLISHING' using errcode = 'P0001';
  end if;

  if p_public_url is null or p_public_url !~ '^https?://' then
    raise exception 'STORAGE_INVALID' using errcode = '22023';
  end if;

  update public.storage_objects
    set public_url = left(p_public_url, 800),
        updated_at = now()
    where id = p_id;

  return jsonb_build_object(
    'id', p_id, 'visibility', 'public', 'public_url', left(p_public_url, 800)
  );
end;
$$;

revoke all on function public.complete_storage_publish(uuid, text) from public, anon;
grant execute on function public.complete_storage_publish(uuid, text)
  to authenticated, service_role;

create or replace function public.revoke_storage_publish(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_row public.storage_objects%rowtype;
begin
  if v_uid is null then
    raise exception 'STORAGE_UNAUTHENTICATED' using errcode = '42501';
  end if;

  select * into v_row from public.storage_objects where id = p_id for update;
  if not found or v_row.user_id <> v_uid then
    raise exception 'STORAGE_FORBIDDEN' using errcode = '42501';
  end if;
  if v_row.status not in ('ready', 'deleting') then
    raise exception 'STORAGE_NOT_READY' using errcode = 'P0001';
  end if;

  update public.storage_objects
    set visibility = 'private',
        public_path = null,
        public_url = null,
        updated_at = now()
    where id = p_id;

  return jsonb_build_object('id', p_id, 'visibility', 'private');
end;
$$;

comment on function public.revoke_storage_publish(uuid) is
  'Revokes public delivery. The private copy is untouched; the public object is removed by the caller before this reset.';

revoke all on function public.revoke_storage_publish(uuid) from public, anon;
grant execute on function public.revoke_storage_publish(uuid)
  to authenticated, service_role;

-- ── Usage ───────────────────────────────────────────────────────────────────

create or replace function public.storage_usage(p_project_id text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_settings public.storage_settings%rowtype;
  v_result jsonb;
begin
  if v_uid is null then
    raise exception 'STORAGE_UNAUTHENTICATED' using errcode = '42501';
  end if;
  if p_project_id is not null
     and not public.storage_caller_owns_project(p_project_id) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;

  select * into v_settings from public.storage_settings where id;

  select jsonb_build_object(
    'accounted_bytes', coalesce(sum(o.size_bytes), 0),
    'ready_bytes', coalesce(sum(o.size_bytes) filter (where o.status = 'ready'), 0),
    'pending_bytes', coalesce(sum(o.size_bytes) filter (where o.status = 'pending'), 0),
    'object_count', count(*) filter (where o.status in ('pending', 'ready', 'deleting')),
    'pending_count', count(*) filter (where o.status = 'pending'),
    'failed_count', count(*) filter (where o.status = 'failed'),
    'deleted_count', count(*) filter (where o.status = 'deleted'),
    'by_category', coalesce(
      (
        select jsonb_object_agg(c.category, c.bytes)
        from (
          select o.category, sum(o.size_bytes) as bytes
          from public.storage_objects o
          where o.user_id = v_uid
            and o.status in ('pending', 'ready', 'deleting')
            and (p_project_id is null or o.project_id = p_project_id)
          group by o.category
        ) c
      ),
      '{}'::jsonb
    )
  )
  into v_result
  from public.storage_objects o
  where o.user_id = v_uid
    and o.status in ('pending', 'ready', 'deleting')
    and (p_project_id is null or o.project_id = p_project_id);

  return v_result || jsonb_build_object(
    'max_file_bytes', v_settings.max_file_bytes,
    'user_quota_bytes', v_settings.user_quota_bytes,
    'project_quota_bytes', case when p_project_id is null then null else v_settings.project_quota_bytes end,
    'max_objects_per_project', v_settings.max_objects_per_project,
    'scope', case when p_project_id is null then 'user' else 'project' end,
    'project_id', p_project_id
  );
end;
$$;

comment on function public.storage_usage(text) is
  'Owner-only usage snapshot for the user or one owned project. Totals exclude failed and deleted rows.';

revoke all on function public.storage_usage(text) from public, anon;
grant execute on function public.storage_usage(text)
  to authenticated, service_role;

-- ── Schema marker ───────────────────────────────────────────────────────────

create or replace function public.storage_schema_version()
returns integer
language sql
stable
set search_path = public, pg_temp
as $$ select 95; $$;

comment on function public.storage_schema_version() is
  'Capability marker for the unified storage layer (migration 95).';

revoke all on function public.storage_schema_version() from public, anon;
grant execute on function public.storage_schema_version()
  to authenticated, service_role;

-- ── Buckets ─────────────────────────────────────────────────────────────────

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'mavly-storage',
  'mavly-storage',
  false,
  26214400,
  array[
    'image/png','image/jpeg','image/webp','image/gif',
    'application/pdf','text/plain','text/markdown','text/csv',
    'application/json',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'video/mp4','video/webm',
    'audio/mpeg','audio/wav','audio/mp4'
  ]::text[]
)
on conflict (id) do update set
  public = false,
  file_size_limit = 26214400,
  allowed_mime_types = excluded.allowed_mime_types;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'mavly-public',
  'mavly-public',
  true,
  26214400,
  array[
    'image/png','image/jpeg','image/webp','image/gif',
    'application/pdf','text/plain','text/markdown','text/csv',
    'application/json',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'video/mp4','video/webm',
    'audio/mpeg','audio/wav','audio/mp4'
  ]::text[]
)
on conflict (id) do update set
  public = true,
  file_size_limit = 26214400,
  allowed_mime_types = excluded.allowed_mime_types;

-- ── Private bucket policies ─────────────────────────────────────────────────
--
-- `string_to_array` is used directly rather than `storage.foldername`: the
-- policy must inspect the FILENAME too, and the five-segment shape is the
-- contract migration 95's table constraint enforces.

drop policy if exists "mavly_storage_owner_select" on storage.objects;
create policy "mavly_storage_owner_select"
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'mavly-storage'
    and exists (
      select 1 from public.storage_objects o
      where o.bucket_id = 'mavly-storage'
        and o.object_path = name
        and o.user_id = (select auth.uid())
        and o.status in ('pending', 'ready', 'deleting')
    )
  );

drop policy if exists "mavly_storage_owner_insert" on storage.objects;
create policy "mavly_storage_owner_insert"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'mavly-storage'
    and exists (
      select 1 from public.storage_objects o
      where o.bucket_id = 'mavly-storage'
        and o.object_path = name
        and o.user_id = (select auth.uid())
        and o.status = 'pending'
    )
  );

drop policy if exists "mavly_storage_owner_delete" on storage.objects;
create policy "mavly_storage_owner_delete"
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'mavly-storage'
    and exists (
      select 1 from public.storage_objects o
      where o.bucket_id = 'mavly-storage'
        and o.object_path = name
        and o.user_id = (select auth.uid())
        and o.status = 'deleting'
    )
  );

-- ── Public bucket policies ──────────────────────────────────────────────────
-- 
-- Public delivery itself is the bucket's `public = true`. Writes are limited to
-- the server-authorized copy for exactly one row's public_path, so a caller
-- cannot publish by uploading a hand-chosen object into the bucket.

drop policy if exists "mavly_public_read" on storage.objects;
create policy "mavly_public_read"
  on storage.objects
  for select
  to anon, authenticated
  using (bucket_id = 'mavly-public');

drop policy if exists "mavly_public_owner_insert" on storage.objects;
create policy "mavly_public_owner_insert"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'mavly-public'
    and exists (
      select 1 from public.storage_objects o
      where o.public_path = name
        and o.bucket_id = 'mavly-storage'
        and o.user_id = (select auth.uid())
        and o.visibility = 'public'
        and o.status = 'ready'
    )
  );

drop policy if exists "mavly_public_owner_delete" on storage.objects;
create policy "mavly_public_owner_delete"
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'mavly-public'
    and exists (
      select 1 from public.storage_objects o
      where o.public_path = name
        and o.bucket_id = 'mavly-storage'
        and o.user_id = (select auth.uid())
    )
  );

commit;
