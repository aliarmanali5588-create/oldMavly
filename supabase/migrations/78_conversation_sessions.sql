-- Conversation-only sessions (forward-only, additive).
--
-- A conversation can exist without a generated project. This migration does
-- NOT alter projects, project_messages, runs, credits, RLS on any existing
-- table, or any historical migration. No provider call or deployment occurs.

create table if not exists public.conversations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  title text not null default 'New conversation',
  preferred_language text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint conversations_title_length check (char_length(title) between 1 and 200),
  constraint conversations_preferred_language_format check (
    preferred_language is null or preferred_language ~ '^[a-z]{2,8}(-[A-Za-z0-9]{2,8})*$'
  )
);

create index if not exists conversations_user_updated_idx
  on public.conversations (user_id, updated_at desc);

alter table public.conversations enable row level security;

drop policy if exists "conversations_select_own" on public.conversations;
create policy "conversations_select_own"
  on public.conversations for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "conversations_insert_own" on public.conversations;
create policy "conversations_insert_own"
  on public.conversations for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "conversations_update_own" on public.conversations;
create policy "conversations_update_own"
  on public.conversations for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "conversations_delete_own" on public.conversations;
create policy "conversations_delete_own"
  on public.conversations for delete to authenticated
  using ((select auth.uid()) = user_id);

create table if not exists public.conversation_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  author text not null check (author in ('user', 'agent')),
  message text not null,
  message_type text not null default 'regular'
    check (message_type in ('regular', 'clarify', 'error')),
  detected_language text,
  action text,
  created_at timestamptz not null default now(),
  constraint conversation_messages_text_length check (char_length(message) between 1 and 32000),
  constraint conversation_messages_language_format check (
    detected_language is null or detected_language ~ '^[a-z]{2,8}$'
  )
);

create index if not exists conversation_messages_conversation_created_idx
  on public.conversation_messages (conversation_id, created_at);

alter table public.conversation_messages enable row level security;

drop policy if exists "conversation_messages_select_own" on public.conversation_messages;
create policy "conversation_messages_select_own"
  on public.conversation_messages for select to authenticated
  using (exists (
    select 1 from public.conversations c
    where c.id = conversation_messages.conversation_id
      and c.user_id = (select auth.uid())
  ));

drop policy if exists "conversation_messages_insert_own" on public.conversation_messages;
create policy "conversation_messages_insert_own"
  on public.conversation_messages for insert to authenticated
  with check (exists (
    select 1 from public.conversations c
    where c.id = conversation_messages.conversation_id
      and c.user_id = (select auth.uid())
  ));

drop policy if exists "conversation_messages_delete_own" on public.conversation_messages;
create policy "conversation_messages_delete_own"
  on public.conversation_messages for delete to authenticated
  using (exists (
    select 1 from public.conversations c
    where c.id = conversation_messages.conversation_id
      and c.user_id = (select auth.uid())
  ));

-- No anon grants. The authenticated role receives only owner-scoped policies.
-- No conversation memory table: preferred language lives on the conversation
-- row, and extracted requirements remain in the in-flight intent contract.
