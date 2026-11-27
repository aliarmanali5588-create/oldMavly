-- Conversation append RPC: correct invalid UPDATE SET target qualification (forward-only).
--
-- Production evidence: SQLSTATE 42702, "column reference \"ordinal\" is
-- ambiguous" from public.append_conversation_message. The function's RETURNS
-- TABLE output names (message_id, author, message, message_type,
-- detected_language, action, created_at, ordinal, reused) are PL/pgSQL
-- variables. Unqualified SQL expressions reading same-named table columns
-- collide at runtime.
--
-- Migration 83 qualified UPDATE assignment targets as `c.column`, which PostgreSQL
-- rejects with SQLSTATE 42703 ("column c of relation conversations does not exist").
-- This migration replaces ONLY that function definition. It does not touch
-- tables, indexes, constraints, policies, grants, ownership, RLS, auth,
-- generation, credits, or any other migration. CREATE OR REPLACE preserves the
-- existing function owner and ACL; no grant/revoke is repeated here.
--
-- The signature, return contract, validation, advisory lock, idempotency,
-- ordinal sequencing, preview update and atomic behavior are unchanged from
-- migration 79.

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

  -- Qualified: id and user_id are table columns and the ownership check must
  -- remain owner-scoped under the function's SECURITY DEFINER role.
  select c.* into v_conversation
    from public.conversations as c
   where c.id = p_conversation_id and c.user_id = v_user;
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
    select m.* into v_existing
      from public.conversation_messages as m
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

  -- Preserve the existing advisory transaction lock so concurrent appends for
  -- one conversation serialize ordinal allocation and the idempotency check.
  perform pg_catalog.pg_advisory_xact_lock(hashtextextended(p_conversation_id::text, 1));
  if p_client_message_id is not null then
    select m.* into v_existing
      from public.conversation_messages as m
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

  -- Confirmed production 42702 source: ordinal is a RETURNS TABLE output name.
  -- Qualify the aggregate and its WHERE column.
  select coalesce(max(m.ordinal), 0) + 1 into v_next_ordinal
    from public.conversation_messages as m
   where m.conversation_id = p_conversation_id;

  -- Qualified target alias; RETURNING * into a row variable is retained to
  -- preserve the exact output mapping used by migration 79.
  insert into public.conversation_messages as cm
    (conversation_id, author, message, message_type, detected_language, action,
     ordinal, client_message_id)
  values
    (p_conversation_id, v_author, v_message, v_type,
     nullif(v_language, ''), p_action, v_next_ordinal, p_client_message_id)
  returning cm.* into v_result;

  -- PostgreSQL forbids qualifying assignment targets on the left side of SET.
  -- Table references in WHERE remain alias-qualified and owner-scoped.
  update public.conversations as c
     set updated_at = now(),
         last_message_preview = left(v_message, 240),
         last_message_at = v_result.created_at
   where c.id = p_conversation_id and c.user_id = v_user;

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
