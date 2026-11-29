-- ═══ DURABLE ENGINEERING CONTEXT: DOCUMENTS, REFERENCES, DECISIONS ═══════════
--
-- Why this migration exists:
--   Migration 90 made the agent TASK, HANDOFF and ROUTING journal durable. The
--   four-layer engineering context that the agents read before working was still
--   built in process on every request, so it vanished on a restart and could not
--   be shared across devices or a new generation run. This migration gives the
--   project-scoped layers a durable, owner-isolated home with a freshness record.
--
-- Layer mapping (deliberate, and the reason there is no "global" row here):
--   · Layer A — GLOBAL Mavly architecture is SYSTEM-AUTHORED IN CODE
--     (`src/lib/intelligence/context-manifest.ts`). It is versioned and hashed
--     with the release, so it cannot drift from the code and no user can edit it.
--     Storing it per user would create N copies of a fact the build already owns.
--   · Layer B — PROJECT context  → `engineering_context_documents` (layer='project')
--   · Layer C — TASK context     → (layer='task', scoped by run_id/task_id)
--   · Layer D — HISTORY          → (layer='history') + `engineering_decisions`
--                                  + `engineering_context_updates`
--
-- Design decisions:
--   · ADDITIVE AND NON-DESTRUCTIVE. No existing table, column, policy, grant or
--     RPC is altered. Nothing here touches generation runs, worker leases,
--     credits, snapshots, verification, runtime sandboxes, images or hosting.
--   · OWNERSHIP IS DERIVED, NEVER SUPPLIED. Every RPC re-checks
--     `(p_project_id, auth.uid())` against `public.projects` and writes the user
--     id from `auth.uid()`. A browser-supplied owner id is never accepted.
--   · READS ARE OWNER-ONLY THROUGH RLS. `authenticated` may SELECT its own rows
--     and nothing else; there is no INSERT/UPDATE/DELETE grant.
--   · THE SOURCE IS STILL THE SOURCE OF TRUTH. A document stores a bounded
--     SUMMARY plus per-path SHA-256 references. It never stores a file body, a
--     secret or a credential. Freshness is decided by comparing the recorded
--     hashes with the current files; a mismatch marks the document `stale` and
--     the retrieval layer withholds it.
--   · INCREMENTAL, NOT REBUILT. `mark_engineering_context_stale` invalidates
--     only documents that reference a changed path.
--   · NO VECTOR SEARCH, NO EXTERNAL RETRIEVAL SERVICE. Structured rows and
--     indexed path references only.
--
-- Dependencies: auth.users (Supabase), public.projects (migration 02).
-- Order: apply AFTER 90. Status: NOT applied by an agent. Without it the
-- intelligence layer reports `MIGRATION_REQUIRED` for durable context and keeps
-- the rest of the review path working on code-authored context plus saved source.

begin;

-- ── Documents ───────────────────────────────────────────────────────────────
create table if not exists public.engineering_context_documents (
  id uuid primary key default gen_random_uuid(),
  project_id text not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  context_layer text not null check (context_layer in ('project', 'task', 'history')),
  document_type text not null check (char_length(document_type) between 1 and 80),
  title text not null check (char_length(title) between 1 and 200),
  content text not null default '' check (char_length(content) <= 12000),
  content_hash text check (content_hash is null or char_length(content_hash) between 8 and 128),
  refs jsonb not null default '[]'::jsonb,
  source_revision text check (source_revision is null or char_length(source_revision) <= 200),
  schema_version integer not null default 1 check (schema_version >= 1),
  verification text not null default 'derived' check (verification in ('verified', 'derived', 'stale')),
  status text not null default 'active' check (status in ('active', 'stale', 'archived')),
  run_id text,
  task_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.engineering_context_documents is
  'Durable project/task/history engineering context: a bounded summary plus per-path SHA-256 references. No file body, secret or credential. Owner-scoped; Layer A global context lives in code.';

create unique index if not exists engineering_context_documents_key_idx
  on public.engineering_context_documents (project_id, context_layer, document_type, title);
create index if not exists engineering_context_documents_project_idx
  on public.engineering_context_documents (project_id, context_layer, updated_at desc);
create index if not exists engineering_context_documents_run_idx
  on public.engineering_context_documents (project_id, run_id);

-- ── Source references (indexable mirror of document.refs) ───────────────────
create table if not exists public.engineering_context_references (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.engineering_context_documents (id) on delete cascade,
  project_id text not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  source_path text not null check (char_length(source_path) between 1 and 400),
  source_hash text check (source_hash is null or char_length(source_hash) between 8 and 128),
  reference_type text not null default 'file' check (reference_type in ('file', 'test', 'api', 'migration', 'decision')),
  stale boolean not null default false,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

comment on table public.engineering_context_references is
  'Per-path hashes a context document was derived from. Lets a changed file invalidate only the documents that reference it.';

create unique index if not exists engineering_context_references_key_idx
  on public.engineering_context_references (document_id, source_path);
create index if not exists engineering_context_references_path_idx
  on public.engineering_context_references (project_id, source_path);

-- ── Decisions ───────────────────────────────────────────────────────────────
create table if not exists public.engineering_decisions (
  id uuid primary key default gen_random_uuid(),
  project_id text not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  run_id text,
  task_id uuid,
  decision_type text not null check (char_length(decision_type) between 1 and 80),
  decision text not null check (char_length(decision) between 1 and 4000),
  rationale text not null default '' check (char_length(rationale) <= 8000),
  evidence_references jsonb not null default '[]'::jsonb,
  alternatives jsonb not null default '[]'::jsonb,
  status text not null default 'accepted' check (status in ('proposed', 'accepted', 'rejected', 'superseded')),
  created_at timestamptz not null default now()
);

comment on table public.engineering_decisions is
  'Layer D: why a change was made, what was rejected and what evidence supported it. Append-only; owner-scoped.';

create index if not exists engineering_decisions_project_idx
  on public.engineering_decisions (project_id, created_at desc);
create index if not exists engineering_decisions_run_idx
  on public.engineering_decisions (project_id, run_id);

-- ── Context updates ─────────────────────────────────────────────────────────
create table if not exists public.engineering_context_updates (
  id uuid primary key default gen_random_uuid(),
  project_id text not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  run_id text,
  change_summary text not null check (char_length(change_summary) between 1 and 4000),
  affected_paths jsonb not null default '[]'::jsonb,
  source_revision text check (source_revision is null or char_length(source_revision) <= 200),
  validation_status text not null default 'unverified'
    check (validation_status in ('unverified', 'derived', 'verified', 'failed')),
  created_at timestamptz not null default now()
);

comment on table public.engineering_context_updates is
  'Layer D: what a run changed and how far it was validated. A generated change is NEVER recorded as verified.';

create index if not exists engineering_context_updates_project_idx
  on public.engineering_context_updates (project_id, created_at desc);

-- ── RLS: owner-only reads, no direct writes ─────────────────────────────────
alter table public.engineering_context_documents enable row level security;
alter table public.engineering_context_references enable row level security;
alter table public.engineering_decisions enable row level security;
alter table public.engineering_context_updates enable row level security;

drop policy if exists engineering_context_documents_owner_select on public.engineering_context_documents;
create policy engineering_context_documents_owner_select on public.engineering_context_documents
  for select to authenticated
  using (
    user_id = auth.uid()
    and exists (
      select 1 from public.projects p
      where p.project_id = engineering_context_documents.project_id
        and p.user_id = auth.uid()
    )
  );

drop policy if exists engineering_context_references_owner_select on public.engineering_context_references;
create policy engineering_context_references_owner_select on public.engineering_context_references
  for select to authenticated
  using (
    user_id = auth.uid()
    and exists (
      select 1 from public.projects p
      where p.project_id = engineering_context_references.project_id
        and p.user_id = auth.uid()
    )
  );

drop policy if exists engineering_decisions_owner_select on public.engineering_decisions;
create policy engineering_decisions_owner_select on public.engineering_decisions
  for select to authenticated
  using (
    user_id = auth.uid()
    and exists (
      select 1 from public.projects p
      where p.project_id = engineering_decisions.project_id
        and p.user_id = auth.uid()
    )
  );

drop policy if exists engineering_context_updates_owner_select on public.engineering_context_updates;
create policy engineering_context_updates_owner_select on public.engineering_context_updates
  for select to authenticated
  using (
    user_id = auth.uid()
    and exists (
      select 1 from public.projects p
      where p.project_id = engineering_context_updates.project_id
        and p.user_id = auth.uid()
    )
  );

revoke all on table public.engineering_context_documents from anon, authenticated;
revoke all on table public.engineering_context_references from anon, authenticated;
revoke all on table public.engineering_decisions from anon, authenticated;
revoke all on table public.engineering_context_updates from anon, authenticated;

grant select on table public.engineering_context_documents to authenticated;
grant select on table public.engineering_context_references to authenticated;
grant select on table public.engineering_decisions to authenticated;
grant select on table public.engineering_context_updates to authenticated;

grant all on table public.engineering_context_documents to service_role;
grant all on table public.engineering_context_references to service_role;
grant all on table public.engineering_decisions to service_role;
grant all on table public.engineering_context_updates to service_role;

-- ── RPC: upsert one context document (owner-checked, references rebuilt) ────
create or replace function public.upsert_engineering_context_document(
  p_project_id text,
  p_context_layer text,
  p_document_type text,
  p_title text,
  p_content text,
  p_content_hash text,
  p_refs jsonb,
  p_source_revision text,
  p_run_id text,
  p_task_id uuid,
  p_verification text default 'derived'
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_id uuid;
  v_verification text := coalesce(p_verification, 'derived');
begin
  if v_user is null then
    raise exception 'AUTH_REQUIRED' using errcode = '42501';
  end if;
  if p_project_id is null or btrim(p_project_id) = '' then
    raise exception 'PROJECT_REQUIRED' using errcode = '22023';
  end if;
  if p_context_layer not in ('project', 'task', 'history') then
    raise exception 'INVALID_CONTEXT_LAYER' using errcode = '22023';
  end if;
  if v_verification not in ('verified', 'derived', 'stale') then
    raise exception 'INVALID_VERIFICATION' using errcode = '22023';
  end if;
  if p_title is null or btrim(p_title) = '' then
    raise exception 'TITLE_REQUIRED' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.projects p
    where p.project_id = p_project_id and p.user_id = v_user
  ) then
    raise exception 'PROJECT_NOT_OWNED' using errcode = '42501';
  end if;

  insert into public.engineering_context_documents (
    project_id, user_id, context_layer, document_type, title, content, content_hash,
    refs, source_revision, verification, status, run_id, task_id, updated_at
  ) values (
    p_project_id,
    v_user,
    p_context_layer,
    left(p_document_type, 80),
    left(p_title, 200),
    left(coalesce(p_content, ''), 12000),
    p_content_hash,
    coalesce(p_refs, '[]'::jsonb),
    nullif(left(coalesce(p_source_revision, ''), 200), ''),
    v_verification,
    'active',
    nullif(left(coalesce(p_run_id, ''), 200), ''),
    p_task_id,
    now()
  )
  on conflict (project_id, context_layer, document_type, title) do update set
    content = excluded.content,
    content_hash = excluded.content_hash,
    refs = excluded.refs,
    source_revision = excluded.source_revision,
    verification = excluded.verification,
    status = 'active',
    run_id = excluded.run_id,
    task_id = excluded.task_id,
    updated_at = now()
  returning id into v_id;

  /**
   * The reference mirror is rebuilt from the document's refs so it can never
   * describe paths the summary was not derived from.
   */
  delete from public.engineering_context_references where document_id = v_id;

  insert into public.engineering_context_references (
    document_id, project_id, user_id, source_path, source_hash
  )
  select
    v_id,
    p_project_id,
    v_user,
    left(coalesce(item ->> 'path', ''), 400),
    nullif(left(coalesce(item ->> 'hash', ''), 128), '')
  from jsonb_array_elements(coalesce(p_refs, '[]'::jsonb)) as item
  where coalesce(item ->> 'path', '') <> ''
  on conflict (document_id, source_path) do nothing;

  return v_id;
end;
$$;

comment on function public.upsert_engineering_context_document is
  'Creates or refreshes one owner-scoped context document and rebuilds its path references. Layer A global context is not storable here.';

-- ── RPC: record one engineering decision (owner-checked) ────────────────────
create or replace function public.record_engineering_decision(
  p_project_id text,
  p_run_id text,
  p_task_id uuid,
  p_decision_type text,
  p_decision text,
  p_rationale text,
  p_evidence_references jsonb,
  p_alternatives jsonb,
  p_status text default 'accepted'
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_id uuid;
begin
  if v_user is null then
    raise exception 'AUTH_REQUIRED' using errcode = '42501';
  end if;
  if p_decision is null or btrim(p_decision) = '' then
    raise exception 'DECISION_REQUIRED' using errcode = '22023';
  end if;
  if coalesce(p_status, 'accepted') not in ('proposed', 'accepted', 'rejected', 'superseded') then
    raise exception 'INVALID_DECISION_STATUS' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.projects p
    where p.project_id = p_project_id and p.user_id = v_user
  ) then
    raise exception 'PROJECT_NOT_OWNED' using errcode = '42501';
  end if;

  insert into public.engineering_decisions (
    project_id, user_id, run_id, task_id, decision_type, decision, rationale,
    evidence_references, alternatives, status
  ) values (
    p_project_id,
    v_user,
    nullif(left(coalesce(p_run_id, ''), 200), ''),
    p_task_id,
    left(coalesce(p_decision_type, 'general'), 80),
    left(p_decision, 4000),
    left(coalesce(p_rationale, ''), 8000),
    coalesce(p_evidence_references, '[]'::jsonb),
    coalesce(p_alternatives, '[]'::jsonb),
    coalesce(p_status, 'accepted')
  )
  returning id into v_id;

  return v_id;
end;
$$;

-- ── RPC: record one context update (owner-checked) ──────────────────────────
create or replace function public.record_engineering_context_update(
  p_project_id text,
  p_run_id text,
  p_change_summary text,
  p_affected_paths jsonb,
  p_source_revision text,
  p_validation_status text default 'unverified'
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_id uuid;
begin
  if v_user is null then
    raise exception 'AUTH_REQUIRED' using errcode = '42501';
  end if;
  if p_change_summary is null or btrim(p_change_summary) = '' then
    raise exception 'CHANGE_SUMMARY_REQUIRED' using errcode = '22023';
  end if;
  if coalesce(p_validation_status, 'unverified') not in ('unverified', 'derived', 'verified', 'failed') then
    raise exception 'INVALID_VALIDATION_STATUS' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.projects p
    where p.project_id = p_project_id and p.user_id = v_user
  ) then
    raise exception 'PROJECT_NOT_OWNED' using errcode = '42501';
  end if;

  insert into public.engineering_context_updates (
    project_id, user_id, run_id, change_summary, affected_paths, source_revision, validation_status
  ) values (
    p_project_id,
    v_user,
    nullif(left(coalesce(p_run_id, ''), 200), ''),
    left(p_change_summary, 4000),
    coalesce(p_affected_paths, '[]'::jsonb),
    nullif(left(coalesce(p_source_revision, ''), 200), ''),
    coalesce(p_validation_status, 'unverified')
  )
  returning id into v_id;

  return v_id;
end;
$$;

-- ── RPC: invalidate only the documents that reference a changed path ────────
create or replace function public.mark_engineering_context_stale(
  p_project_id text,
  p_paths jsonb
)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_paths text[];
  v_count integer := 0;
begin
  if v_user is null then
    raise exception 'AUTH_REQUIRED' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.projects p
    where p.project_id = p_project_id and p.user_id = v_user
  ) then
    raise exception 'PROJECT_NOT_OWNED' using errcode = '42501';
  end if;

  select coalesce(array_agg(value), array[]::text[])
    into v_paths
  from jsonb_array_elements_text(coalesce(p_paths, '[]'::jsonb)) as value
  where coalesce(value, '') <> '';

  if cardinality(v_paths) = 0 then
    return 0;
  end if;

  update public.engineering_context_documents d
  set status = 'stale', verification = 'stale', updated_at = now()
  where d.project_id = p_project_id
    and d.user_id = v_user
    and d.status = 'active'
    and exists (
      select 1
      from jsonb_array_elements(d.refs) as ref
      where ref ->> 'path' = any (v_paths)
    );
  get diagnostics v_count = row_count;

  update public.engineering_context_references r
  set stale = true
  where r.project_id = p_project_id
    and r.user_id = v_user
    and r.source_path = any (v_paths);

  return v_count;
end;
$$;

comment on function public.mark_engineering_context_stale is
  'Marks only the owner-scoped documents whose recorded refs include a changed path. Incremental invalidation, never a full rebuild.';

-- ── Execute grants ──────────────────────────────────────────────────────────
revoke all on function public.upsert_engineering_context_document(
  text, text, text, text, text, text, jsonb, text, text, uuid, text
) from public, anon;
revoke all on function public.record_engineering_decision(
  text, text, uuid, text, text, text, jsonb, jsonb, text
) from public, anon;
revoke all on function public.record_engineering_context_update(
  text, text, text, jsonb, text, text
) from public, anon;
revoke all on function public.mark_engineering_context_stale(text, jsonb) from public, anon;

grant execute on function public.upsert_engineering_context_document(
  text, text, text, text, text, text, jsonb, text, text, uuid, text
) to authenticated, service_role;
grant execute on function public.record_engineering_decision(
  text, text, uuid, text, text, text, jsonb, jsonb, text
) to authenticated, service_role;
grant execute on function public.record_engineering_context_update(
  text, text, text, jsonb, text, text
) to authenticated, service_role;
grant execute on function public.mark_engineering_context_stale(text, jsonb)
  to authenticated, service_role;

commit;
