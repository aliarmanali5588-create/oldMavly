-- Conversation persistence hardening (forward-only, additive).
--
-- Migration 78 created the two conversation tables with owner-scoped RLS. This
-- migration does not rewrite 78, does not touch projects/project_messages/runs,
-- and performs no provider call or deployment. It adds only the durable state
-- needed to save the first message in the same transaction as conversation
-- creation, to list conversations without loading their histories, and to
-- associate a conversation with an already-owned project without forking it.

-- ── Metadata used by the dashboard list ─────────────────────────────────────
alter table public.conversations
  add column if not exists project_id text,
  add column if not exists last_message_preview text,
  add column if not exists last_message_at timestamptz;

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint where conname = 'conversations_project_id_format'
  ) then
    alter table public.conversations add constraint conversations_project_id_format
      check (project_id is null or (char_length(project_id) between 1 and 63
        and project_id ~ '^[a-z]([a-z0-9-]*[a-z0-9])?$' and project_id not like '%--%'));
  end if;
  if not exists (
    select 1 from pg_catalog.pg_constraint where conname ='conversations_preview_length'
  ) then
    alter table public.conversations add constraint conversations_preview_length
      check (char_length(last_message_preview) between 1 and 240);
  end if;
end $$;

-- The project, when present, must be one the same owner already owns.
--
-- A composite FK requires a UNIQUE (or PK) constraint on the exact referenced
-- column tuple. `projects.project_id` is the primary key, but that does NOT
-- satisfy `references (project_id, user_id)` — PostgreSQL 42830. The unique
-- index below supplies the required target key without changing the projects
-- table's existing primary key, RLS, grants or data.
create unique index if not exists projects_project_id_user_id_key
  on public.projects (project_id, user_id);

-- The FK is deferrable so the association RPC can insert the conversation
-- first and validate ownership in the same transaction. The guard makes the
-- migration safe to re-run after the earlier failed attempt.
do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint where conname = 'conversations_project_owned_fk'
  ) then
    alter table public.conversations
      add constraint conversations_project_owned_fk
      foreign key (project_id, user_id)
      references public.projects (project_id, user_id)
      deferrable initially immediate;
  end if;
end $$;

-- Stable keyset order: updated_at desc, id desc. The index also serves the
-- owner's dashboard page without a table sort.
create index if not exists conversations_user_activity_idx
  on public.conversations (user_id, updated_at desc, id desc);

-- The messages table gains a deterministic sequence and a client idempotency
-- key. created_at alone is not a tie-breaker when two writes share a clock.
alter table public.conversation_messages
  add column if not exists ordinal bigint,
  add column if not exists client_message_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint where conname ='conversation_messages_ordinal_positive'
  ) then
    alter table public.conversation_messages add constraint conversation_messages_ordinal_positive
      check (ordinal is null or ordinal > 0);
  end if;
end $$;

-- One accepted logical message per conversation, including retries.
create unique index if not exists conversation_messages_idempotency_idx
  on public.conversation_messages (conversation_id, client_message_id)
  where client_message_id is not null;

create unique index if not exists conversation_messages_ordinal_idx
  on public.conversation_messages (conversation_id, ordinal)
  where ordinal is not null;

-- Backfill historical rows deterministically. Existing data is never changed
-- beyond filling previously absent ordering metadata.
with ranked as (
  select id, row_number() over (
    partition by conversation_id order by created_at asc, id asc
  ) as n
  from public.conversation_messages
  where ordinal is null
)
update public.conversation_messages m
   set ordinal = ranked.n
  from ranked
 where ranked.id = m.id;

-- Keep the list preview honest for conversations written before this migration.
update public.conversations c
   set last_message_preview = left(m.message, 240),
       last_message_at = m.created_at
  from (
    select distinct on (conversation_id) conversation_id, message, created_at
      from public.conversation_messages
     order by conversation_id, created_at desc, id desc
  ) m
 where m.conversation_id = c.id
   and c.last_message_preview is null;

-- ── Atomic conversation + first message ─────────────────────────────────────
-- SECURITY DEFINER is used only to make the two inserts and the activity write
-- one transaction. The caller is still verified with auth.uid() inside the
-- function; no browser-supplied owner id, anon grant or service-role path is
-- introduced. Every input is validated before any write.
create or replace function public.create_conversation_with_first_message(
  p_title text,
  p_message text,
  p_preferred_language text default null,
  p_client_request_id uuid default null,
  p_project_id text default null
)
returns table (
  conversation_id uuid,
  conversation_title text,
  preferred_language text,
  created_at timestamptz,
  updated_at timestamptz,
  message_id uuid,
  message_created_at timestamptz,
  reused boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid()); -- pg_catalog search_path is safe: auth.uid is schema-qualified
  v_existing_id uuid;
  v_existing_title text;
  v_existing_language text;
  v_existing_created timestamptz;
  v_existing_updated timestamptz;
  v_existing_message_id uuid;
  v_existing_message_created timestamptz;
  v_conversation_id uuid;
  v_title text;
  v_message text;
  v_language text := p_preferred_language;
  v_message_id uuid;
  v_message_created timestamptz;
  v_reused boolean := false;
begin
  if v_user is null then
    raise exception 'UNAUTHENTICATED';
  end if;

  v_title := btrim(coalesce(p_title, ''));
  v_message := btrim(coalesce(p_message, ''));
  if char_length(v_title) < 1 or char_length(v_title) > 200 then
    raise exception 'INVALID_TITLE';
  end if;
  if char_length(v_message) < 1 or char_length(v_message) > 32000 then
    raise exception 'INVALID_MESSAGE';
  end if;
  if p_preferred_language is not null
     and p_preferred_language !~ '^[a-z]{2,8}(-[A-Za-z0-9]{2,8})*$' then
    raise exception 'INVALID_LANGUAGE';
  end if;
  if p_project_id is not null and not exists (
    select 1 from public.projects pr
     where pr.project_id = p_project_id and pr.user_id = v_user
  ) then
    raise exception 'PROJECT_FORBIDDEN';
  end if;

  -- A retried request returns the original conversation and message. It never
  -- creates a second row, even if the first request succeeded but its response
  -- was lost to the browser.
  if p_client_request_id is not null then
    select c.id, c.title, c.preferred_language, c.created_at, c.updated_at,
           m.id, m.created_at
      into v_existing_id, v_existing_title, v_existing_language,
           v_existing_created, v_existing_updated,
           v_existing_message_id, v_existing_message_created
      from public.conversation_messages m
      join public.conversations c on c.id = m.conversation_id
     where m.client_message_id = p_client_request_id
       and m.author = 'user'
       and c.user_id = v_user
     limit 1;

    if found then
      conversation_id := v_existing_id;
      conversation_title := v_existing_title;
      preferred_language := v_existing_language;
      created_at := v_existing_created;
      updated_at := v_existing_updated;
      message_id := v_existing_message_id;
      message_created_at := v_existing_message_created;
      reused := true;
      return next;
      return;
    end if;
  end if;

  -- Serialize only the idempotency check + insert for this caller.
  perform pg_catalog.pg_advisory_xact_lock(hashtextextended(v_user::text, 0));

  if p_client_request_id is not null then
    select c.id, c.title, c.preferred_language, c.created_at, c.updated_at,
           m.id, m.created_at
      into v_existing_id, v_existing_title, v_existing_language,
           v_existing_created, v_existing_updated,
           v_existing_message_id, v_existing_message_created
      from public.conversation_messages m
      join public.conversations c on c.id = m.conversation_id
     where m.client_message_id = p_client_request_id
       and m.author = 'user'
       and c.user_id = v_user
     limit 1;

    if found then
      conversation_id := v_existing_id;
      conversation_title := v_existing_title;
      preferred_language := v_existing_language;
      created_at := v_existing_created;
      updated_at := v_existing_updated;
      message_id := v_existing_message_id;
      message_created_at := v_existing_message_created;
      reused := true;
      return next;
      return;
    end if;
  end if;

  insert into public.conversations
    (user_id, title, preferred_language, project_id, last_message_preview, last_message_at)
  values
    (v_user, v_title, p_preferred_language, p_project_id, left(v_message, 240), now())
  returning id into v_conversation_id;

  insert into public.conversation_messages
    (conversation_id, author, message, message_type, detected_language, action,
     ordinal, client_message_id)
  values
    (v_conversation_id, 'user', v_message, 'regular', p_preferred_language, null,
     1, p_client_request_id)
  returning id, created_at into v_message_id, v_message_created;

  select title, preferred_language, created_at, updated_at
    into v_title, v_language, v_existing_created, v_existing_updated
    from public.conversations where id = v_conversation_id;

  conversation_id := v_conversation_id;
  conversation_title := v_title;
  preferred_language := v_language;
  created_at := v_existing_created;
  updated_at := v_existing_updated;
  message_id := v_message_id;
  message_created_at := v_message_created;
  reused := false;
  return next;
end;
$$;

revoke all on function public.create_conversation_with_first_message(text, text, text, uuid, text) from public, anon, authenticated;
grant execute on function public.create_conversation_with_first_message(text, text, text, uuid, text) to authenticated;

-- ── Durable message append and activity update ──────────────────────────────
-- One transaction: the message, the bounded preview, and the conversation's
-- updated_at. A caller cannot update activity without a persisted message.
create or replace function public.append_conversation_message(
  p_conversation_id uuid,
  p_message text,
  p_author text default 'user',
  p_message_type text default 'regular',
  p_detected_language text default null,
  p_action text default null,
  p_client_message_id uuid default null
)
returns table (
  message_id uuid,
  author text,
  message text,
  message_type text,
  detected_language text,
  action text,
  created_at timestamptz,
  ordinal bigint,
  reused boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid()); -- pg_catalog search_path is safe: auth.uid is schema-qualified
  v_conversation public.conversations%rowtype;
  v_message text;
  v_author text := lower(coalesce(p_author, 'user'));
  v_type text := lower(coalesce(p_message_type, 'regular'));
  v_language text := lower(coalesce(p_detected_language, ''));
  v_next_ordinal bigint;
  v_existing public.conversation_messages%rowtype;
  v_result public.conversation_messages%rowtype;
begin
  if v_user is null then
    raise exception 'UNAUTHENTICATED';
  end if;
  select * into v_conversation from public.conversations
   where id = p_conversation_id and user_id = v_user;
  if not found then
    raise exception 'CONVERSATION_FORBIDDEN';
  end if;
  if v_author not in ('user', 'agent') or v_type not in ('regular', 'clarify', 'error') then
    raise exception 'INVALID_MESSAGE_KIND';
  end if;
  if v_language <> '' and v_language !~ '^[a-z]{2,8}$' then
    raise exception 'INVALID_LANGUAGE';
  end if;
  v_message := btrim(coalesce(p_message, ''));
  if char_length(v_message) < 1 or char_length(v_message) > 32000 then
    raise exception 'INVALID_MESSAGE';
  end if;

  if p_client_message_id is not null then
    select * into v_existing
      from public.conversation_messages m
     where m.conversation_id = p_conversation_id
       and m.client_message_id = p_client_message_id
       and m.author = v_author
     limit 1;
    if found then
      message_id := v_existing.id;
      author := v_existing.author;
      message := v_existing.message;
      message_type := v_existing.message_type;
      detected_language := v_existing.detected_language;
      action := v_existing.action;
      created_at := v_existing.created_at;
      ordinal := v_existing.ordinal;
      reused := true;
      return next;
      return;
    end if;
  end if;

  perform pg_catalog.pg_advisory_xact_lock(hashtextextended(p_conversation_id::text, 1));
  if p_client_message_id is not null then
    select * into v_existing
      from public.conversation_messages m
     where m.conversation_id = p_conversation_id
       and m.client_message_id = p_client_message_id
       and m.author = v_author
     limit 1;
    if found then
      message_id := v_existing.id;
      author := v_existing.author;
      message := v_existing.message;
      message_type := v_existing.message_type;
      detected_language := v_existing.detected_language;
      action := v_existing.action;
      created_at := v_existing.created_at;
      ordinal := v_existing.ordinal;
      reused := true;
      return next;
      return;
    end if;
  end if;

  select coalesce(max(ordinal), 0) + 1 into v_next_ordinal
    from public.conversation_messages where conversation_id = p_conversation_id;

  insert into public.conversation_messages
    (conversation_id, author, message, message_type, detected_language, action,
     ordinal, client_message_id)
  values
    (p_conversation_id, v_author, v_message, v_type,
     nullif(v_language, ''), p_action, v_next_ordinal, p_client_message_id)
  returning * into v_result;

  update public.conversations
     set updated_at = now(),
         last_message_preview = left(v_message, 240),
         last_message_at = v_result.created_at
   where id = p_conversation_id and user_id = v_user;

  message_id := v_result.id;
  author := v_result.author;
  message := v_result.message;
  message_type := v_result.message_type;
  detected_language := v_result.detected_language;
  action := v_result.action;
  created_at := v_result.created_at;
  ordinal := v_result.ordinal;
  reused := false;
  return next;
end;
$$;

revoke all on function public.append_conversation_message(uuid, text, text, text, text, text, uuid) from public, anon, authenticated;
grant execute on function public.append_conversation_message(uuid, text, text, text, text, text, uuid) to authenticated;

-- ── Ownership-safe project association ──────────────────────────────────────
create or replace function public.associate_conversation_project(
  p_conversation_id uuid,
  p_project_id text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid()); -- pg_catalog search_path is safe: auth.uid is schema-qualified
  v_project_id text;
begin
  if v_user is null then
    raise exception 'UNAUTHENTICATED';
  end if;
  if not exists (
    select 1 from public.conversations
     where id = p_conversation_id and user_id = v_user
  ) then
    raise exception 'CONVERSATION_FORBIDDEN';
  end if;
  select project_id into v_project_id from public.projects
   where project_id = p_project_id and user_id = v_user;
  if not found then
    raise exception 'PROJECT_FORBIDDEN';
  end if;
  update public.conversations
     set project_id = v_project_id, updated_at = now()
   where id = p_conversation_id and user_id = v_user;
  return true;
end;
$$;

revoke all on function public.associate_conversation_project(uuid, text) from public, anon, authenticated;
grant execute on function public.associate_conversation_project(uuid, text) to authenticated;

-- The authenticated role keeps migration 78's owner-scoped SELECT on the base
-- tables. Writes go through the three owner-checked functions above; no new
-- unrestricted INSERT/UPDATE grant is added.
comment on function public.create_conversation_with_first_message(text, text, text, uuid, text) is
  'Owner-verified atomic conversation + first user message with request idempotency.';
comment on function public.append_conversation_message(uuid, text, text, text, text, text, uuid) is
  'Owner-verified message append plus bounded preview and activity update.';
comment on function public.associate_conversation_project(uuid, text) is
  'Owner-verified association of an existing conversation to an owned project.';
