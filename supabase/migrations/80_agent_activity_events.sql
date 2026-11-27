-- ═══ AGENT ACTIVITY EVENT JOURNAL (Phase: real-time execution observability) ═══
--
-- A minimal append-only journal for TRUTHFUL, user-visible execution activity.
-- It is a VIEW of the existing durable run, never a second execution engine.
--
-- Design decisions:
--   · One row per real event at an existing execution boundary.
--   · `id = '<run_id>:<sequence>'` is deterministic, so duplicate delivery is
--     idempotent through the primary key. No client can forge a row: only the
--     service-role execution path may write.
--   · Sequence numbers are monotonic within a run and enforced by a UNIQUE
--     (run_id, sequence) constraint alongside the id.
--   · Ownership is derived from the existing run -> project -> user chain, not
--     from a client-supplied user id. Conversation-only events are scoped by
--     the conversation's owner.
--   · Payloads are bounded and contain only redacted metadata: stable message
--     keys, interpolation values, file paths and counts. No prompts, file
--     bodies, provider payloads, credentials or stack traces.
--   · Additive and non-destructive. No existing table is rewritten.
--   · Realtime publication is added so the client can tail new events; RLS
--     still limits every row to its owner.

create table if not exists public.agent_activity_events (
  -- Stable, deterministic event id: '<run_id>:<sequence>'.
  id text primary key,
  schema_version integer not null default 1 check (schema_version = 1),

  run_id uuid not null references public.project_runs (id) on delete cascade,
  -- Nullable: a conversation-only interaction has no project or run.
  conversation_id uuid references public.conversations (id) on delete cascade,
  project_id text,

  sequence integer not null check (sequence > 0),
  step_id text,
  parent_step_id text,

  event_type text not null check (
    event_type ~ '^[a-z0-9][a-z0-9._-]{0,63}$'
  ),
  stage text not null check (char_length(stage) between 1 and 64),
  status text not null check (status in (
    'planned', 'started', 'progress', 'completed',
    'failed', 'retrying', 'skipped', 'blocked'
  )),

  occurred_at timestamptz not null default now(),
  locale text not null check (char_length(locale) between 1 and 16),
  target text not null check (target in (
    'standard_web', 'immersive_3d_web', 'android_app', 'conversation'
  )),

  -- Stable identifier resolved by the client's localization layer.
  message_key text not null check (char_length(message_key) between 1 and 120),
  message_params jsonb not null default '{}'::jsonb,
  safe_details jsonb not null default '{}'::jsonb,
  evidence jsonb not null default '{}'::jsonb,

  constraint agent_activity_events_id_matches_run
    check (id = run_id::text || ':' || sequence::text),
  constraint agent_activity_events_params_object
    check (jsonb_typeof(message_params) = 'object' and pg_column_size(message_params) <= 2048),
  constraint agent_activity_events_details_object
    check (jsonb_typeof(safe_details) = 'object' and pg_column_size(safe_details) <= 4096),
  constraint agent_activity_events_evidence_object
    check (jsonb_typeof(evidence) = 'object' and pg_column_size(evidence) <= 2048),
  constraint agent_activity_events_project_fk
    foreign key (project_id) references public.projects (project_id) on delete cascade,
  constraint agent_activity_events_run_sequence_key unique (run_id, sequence)
);

comment on table public.agent_activity_events is
  'Append-only, owner-scoped execution activity. Written only by the trusted server path. Never contains prompts, source bodies, credentials or provider payloads.';

-- Cursor-based history and live tail. The (run_id, sequence) unique constraint
-- backs both ordering and idempotent replay.
create index if not exists agent_activity_events_run_sequence_idx
  on public.agent_activity_events (run_id, sequence);

create index if not exists agent_activity_events_conversation_idx
  on public.agent_activity_events (conversation_id, sequence)
  where conversation_id is not null;

create index if not exists agent_activity_events_project_idx
  on public.agent_activity_events (project_id, sequence)
  where project_id is not null;

-- ── Ownership: derived from existing project/conversation ownership ────────
alter table public.agent_activity_events enable row level security;

drop policy if exists "agent_activity_events_select_own" on public.agent_activity_events;
create policy "agent_activity_events_select_own"
  on public.agent_activity_events
  for select
  to authenticated
  using (
    exists (
      select 1 from public.projects p
      where p.project_id = agent_activity_events.project_id
        and p.user_id = (select auth.uid())
    )
    or exists (
      select 1 from public.conversations c
      where c.id = agent_activity_events.conversation_id
        and c.user_id = (select auth.uid())
    )
  );

-- No write policy for authenticated/anon: a browser can never forge a
-- successful backend event. All writes go through the service-role path.
revoke all on public.agent_activity_events from public, anon, authenticated;

grant select (
  id, schema_version, run_id, conversation_id, project_id, sequence,
  step_id, parent_step_id, event_type, stage, status, occurred_at,
  locale, target, message_key, message_params, safe_details, evidence
) on public.agent_activity_events to authenticated;

grant all on public.agent_activity_events to service_role;

-- ── Realtime: owner-scoped live tail, reusing the existing publication ─────
-- The publication already exists from migration 52/54. Adding this table is
-- additive; RLS still restricts every row to its owner.
do $$
begin
  if exists (
    select 1 from pg_publication where pubname = 'supabase_realtime'
  ) then
    alter publication supabase_realtime add table public.agent_activity_events;
  end if;
end $$;

-- ── Immutable run locale ────────────────────────────────────────────────────
-- The activity locale is captured once when the run starts, from the trusted
-- server-side conversation record (never from a client header). It survives
-- retries, worker restarts, refresh and reconnect: the same run always renders
-- in the same language.
create table if not exists public.agent_activity_run_locales (
  run_id uuid primary key references public.project_runs (id) on delete cascade,
  locale text not null check (char_length(locale) between 1 and 16),
  conversation_id uuid references public.conversations (id) on delete set null,
  source text not null check (source in ('conversation', 'detected', 'default')),
  created_at timestamptz not null default now()
);

comment on table public.agent_activity_run_locales is
  'Immutable locale captured at run start from trusted conversation metadata. Read by the worker for activity events.';

alter table public.agent_activity_run_locales enable row level security;

drop policy if exists "agent_activity_run_locales_select_own" on public.agent_activity_run_locales;
create policy "agent_activity_run_locales_select_own"
  on public.agent_activity_run_locales
  for select
  to authenticated
  using (
    exists (
      select 1 from public.project_runs r
      join public.projects p on p.project_id = r.project_id
      where r.id = agent_activity_run_locales.run_id
        and p.user_id = (select auth.uid())
    )
  );

revoke all on public.agent_activity_run_locales from public, anon, authenticated;
grant select (run_id, locale, conversation_id, source, created_at)
  on public.agent_activity_run_locales to authenticated;
grant all on public.agent_activity_run_locales to service_role;
