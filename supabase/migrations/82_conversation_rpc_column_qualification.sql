-- Conversation RPC column qualification (forward-only, additive).
--
-- Production evidence: SQLSTATE 42702, "column reference \"created_at\" is
-- ambiguous" from public.create_conversation_with_first_message. The function's
-- RETURNS TABLE output names (created_at, updated_at, preferred_language, ...)
-- are PL/pgSQL variables. Unqualified SQL expressions that also read same-named
-- table columns therefore collide at runtime.
--
-- This migration replaces ONLY that function definition. It does not touch
-- tables, indexes, constraints, policies, grants, ownership, RLS, auth,
-- generation, credits, or any other migration. CREATE OR REPLACE preserves the
-- existing function owner and ACL; no grant/revoke is repeated here.
--
-- The signature, return contract, validation, advisory lock, idempotency,
-- ownership checks and atomic behavior are unchanged from migration 79.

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

  insert into public.conversations as c
    (user_id, title, preferred_language, project_id, last_message_preview, last_message_at)
  values
    (v_user, v_title, p_preferred_language, p_project_id, left(v_message, 240), now())
  returning c.id into v_conversation_id;

  insert into public.conversation_messages as cm
    (conversation_id, author, message, message_type, detected_language, action,
     ordinal, client_message_id)
  values
    (v_conversation_id, 'user', v_message, 'regular', p_preferred_language, null,
     1, p_client_request_id)
  returning cm.id, cm.created_at into v_message_id, v_message_created;

  -- Qualified: title, preferred_language, created_at and updated_at are all
  -- RETURNS TABLE output variables; unqualified references raise SQLSTATE 42702.
  select c.title, c.preferred_language, c.created_at, c.updated_at
    into v_title, v_language, v_existing_created, v_existing_updated
    from public.conversations as c
   where c.id = v_conversation_id;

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
