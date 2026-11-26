-- Mavly — real chat attachments: private bytes, owner-scoped metadata and the
-- immutable link between a durable generation run and the files it must read.
--
-- ⚠️ ADDITIVE AND NON-DESTRUCTIVE. One new nullable column on `project_messages`
-- and two new tables. No existing message, run, credit, image or deployment row
-- is rewritten or deleted. This migration performs no provider call and stores
-- no credential.
--
-- Authority model:
--   * `project_attachments` is the server's record of a user-selected file: the
--     server-derived private Storage path, normalized MIME, size and the text
--     Mavly actually extracted. The browser sends only the row id when it starts
--     a run; the generation worker re-reads the row through a trusted client.
--   * `project_run_attachments` binds those rows to ONE immutable run. It is
--     written once at admission and read by the worker, so a later edit to a
--     message or a client-supplied `inputFiles` cannot change what a run reads.
--   * The `project-attachments` bucket is PRIVATE. Every owner read is a
--     short-lived signed URL minted server-side; no public URL is ever exposed.
--   * All ownership checks inherit `public.projects` RLS through `project_id`.

begin;

-- ── Persisted attachment identity ────────────────────────────────────────────

create table if not exists public.project_attachments (
  id uuid primary key default gen_random_uuid(),
  project_id text not null references public.projects (project_id) on delete cascade,
  name text not null,
  mime text not null,
  size_bytes integer not null
    check (size_bytes > 0 and size_bytes <= 8388608),
  kind text not null
    check (kind in (
      'image', 'pdf', 'sheet', 'doc', 'slides', 'text', 'code', 'data', 'file'
    )),
  storage_path text not null unique,
  extracted_text text,
  status text not null default 'ready'
    check (status in ('ready', 'unreadable')),
  warning text,
  created_at timestamptz not null default now()
);

comment on table public.project_attachments is
  'Owner-scoped chat attachments. Bytes live in a private Storage bucket; this row holds only the server-derived path and bounded extracted text.';

create index if not exists project_attachments_project_created_idx
  on public.project_attachments (project_id, created_at);

alter table public.project_attachments enable row level security;

drop policy if exists "project_attachments_select_own" on public.project_attachments;
create policy "project_attachments_select_own"
  on public.project_attachments
  for select
  to authenticated
  using (exists (
    select 1 from public.projects p
    where p.project_id = project_attachments.project_id
      and p.user_id = (select auth.uid())
  ));

drop policy if exists "project_attachments_insert_own" on public.project_attachments;
create policy "project_attachments_insert_own"
  on public.project_attachments
  for insert
  to authenticated
  with check (exists (
    select 1 from public.projects p
    where p.project_id = project_attachments.project_id
      and p.user_id = (select auth.uid())
  ));

-- Cleanup and a user's "remove before send" both need an owner delete of the
-- metadata row. There is deliberately NO update policy: extracted evidence is
-- server-written and cannot be edited after the fact.
drop policy if exists "project_attachments_delete_own" on public.project_attachments;
create policy "project_attachments_delete_own"
  on public.project_attachments
  for delete
  to authenticated
  using (exists (
    select 1 from public.projects p
    where p.project_id = project_attachments.project_id
      and p.user_id = (select auth.uid())
  ));

-- ── Immutable run binding ────────────────────────────────────────────────────

create table if not exists public.project_run_attachments (
  run_id uuid not null references public.project_runs (id) on delete cascade,
  project_id text not null references public.projects (project_id) on delete cascade,
  attachment_id uuid not null references public.project_attachments (id) on delete cascade,
  ordinal integer not null check (ordinal >= 0 and ordinal < 20),
  primary key (run_id, attachment_id)
);

comment on table public.project_run_attachments is
  'The exact attachment set a generation run was admitted with. The worker reads this, never the browser inputFiles body.';

create index if not exists project_run_attachments_project_run_idx
  on public.project_run_attachments (project_id, run_id, ordinal);

alter table public.project_run_attachments enable row level security;

drop policy if exists "project_run_attachments_select_own" on public.project_run_attachments;
create policy "project_run_attachments_select_own"
  on public.project_run_attachments
  for select
  to authenticated
  using (exists (
    select 1 from public.projects p
    where p.project_id = project_run_attachments.project_id
      and p.user_id = (select auth.uid())
  ));

drop policy if exists "project_run_attachments_insert_own" on public.project_run_attachments;
create policy "project_run_attachments_insert_own"
  on public.project_run_attachments
  for insert
  to authenticated
  with check (exists (
    select 1 from public.projects p
    where p.project_id = project_run_attachments.project_id
      and p.user_id = (select auth.uid())
  ));

-- ── Conversation echo ────────────────────────────────────────────────────────

-- The message keeps only ids. Metadata and signed URLs are derived from the
-- attachment rows on read, so a stale or edited URL cannot poison history.
alter table public.project_messages
  add column if not exists attachment_ids uuid[] not null default '{}'::uuid[];

comment on column public.project_messages.attachment_ids is
  'Server-issued attachment ids sent with this prompt. The browser never supplies this column.';

-- ── Private Storage bucket ───────────────────────────────────────────────────

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'project-attachments',
  'project-attachments',
  false,
  8388608,
  array[
    'image/jpeg','image/png','image/webp','image/gif','image/bmp',
    'image/tiff','image/svg+xml','image/avif','image/x-icon',
    'image/heic','image/heif',
    'application/pdf','application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.oasis.opendocument.text',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.oasis.opendocument.spreadsheet',
    'text/csv','text/tab-separated-values',
    'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/vnd.oasis.opendocument.presentation',
    'text/plain','text/markdown','text/html','text/css',
    'text/javascript','application/javascript','application/typescript',
    'application/json','application/xml','text/xml','application/x-yaml',
    'application/sql','application/rtf'
  ]::text[]
)
on conflict (id) do update set
  public = false,
  file_size_limit = 8388608,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "project_attachments_storage_select" on storage.objects;
create policy "project_attachments_storage_select"
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'project-attachments'
    and exists (
      select 1 from public.projects p
      where p.project_id = (storage.foldername(name))[1]
        and p.user_id = (select auth.uid())
    )
  );

drop policy if exists "project_attachments_storage_insert" on storage.objects;
create policy "project_attachments_storage_insert"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'project-attachments'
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
      select 1 from public.projects p
      where p.project_id = (storage.foldername(name))[1]
        and p.user_id = (select auth.uid())
    )
  );

-- ── Grants ───────────────────────────────────────────────────────────────────

revoke all on public.project_attachments from anon;
revoke all on public.project_run_attachments from anon;
grant select, insert, delete on public.project_attachments to authenticated;
grant select, insert on public.project_run_attachments to authenticated;

commit;
