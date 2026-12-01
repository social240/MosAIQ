-- RavMizAI — 013: member feedback
--
-- Run AFTER 001-012. Idempotent: safe to re-run.
--
-- The feedback form asks the member for four things only: a category, what
-- should be improved, what they expected instead (optional) and a screenshot
-- (optional). Everything else is filled in for them.
--
-- Who they are is read here, on the server, from the signed-in session:
-- email, name, phone, subscription status, the time, and their most recent
-- call or chat session. The browser does not send those, so they cannot be
-- mistyped or forged. The browser sends only what only it knows: the website
-- version it is running, its device and browser, and the page it is on.
--
-- Two things are narrower than they sound:
--
--   * phone — the site never asks for a phone number, so this is empty for
--     every member today. The column is filled from auth.users.phone and will
--     start to carry a value if phone sign-in or a phone field is added.
--   * delphi_session_id — this is OUR session row (embed_sessions.id, see
--     012), opened when the member loads the call or chat. Delphi runs in its
--     own frame and does not give the page its internal conversation id. Our
--     row has the member, the kind (call or chat) and the start time, which is
--     what is needed to find the conversation on Delphi's side.

-- ---------------------------------------------------------------------------
-- 1. the table
-- ---------------------------------------------------------------------------

create table if not exists public.feedback (
  id                  uuid primary key default gen_random_uuid(),
  created_at          timestamptz not null default now(),
  user_id             uuid references auth.users(id) on delete set null,

  -- filled in by the server
  email               text,
  name                text,
  phone               text,
  subscription_status text not null default 'none',
  is_member           boolean not null default false,
  delphi_session_id   uuid,
  delphi_session_kind text,

  -- reported by the browser
  website_version     text,
  device              text,
  user_agent          text,
  page                text,

  -- typed by the member
  category            text not null check (category in (
                        'Torah accuracy',
                        'Rabbi''s teachings',
                        'Missing knowledge',
                        'Source accuracy',
                        'Voice and pronunciation',
                        'AI conversation',
                        'Technical issue',
                        'Website experience',
                        'Subscription and billing',
                        'Feature request',
                        'General improvement')),
  improve             text not null check (length(trim(improve)) between 1 and 4000),
  expected            text check (expected is null or length(expected) <= 4000),
  screenshot_path     text
);

-- A copy of each message goes to GoHighLevel (the submit-feedback Edge
-- Function). These record whether it got there, so a failed hand-off shows in
-- the admin dashboard instead of going unnoticed. Added with ALTER because the
-- table may already exist from an earlier run of this file.
alter table public.feedback
  add column if not exists forwarded_at  timestamptz,
  add column if not exists forward_error text;

create index if not exists feedback_created_at on public.feedback (created_at desc);
create index if not exists feedback_user       on public.feedback (user_id, created_at desc);

comment on table public.feedback is
  'Member feedback from the in-app form. Written only by submit_feedback().';

-- Only the functions below touch this table. RLS with no policies shuts the
-- browser out even if a grant comes back.
alter table public.feedback enable row level security;
revoke all on table public.feedback from anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. submit_feedback() — the only way a row gets in
-- ---------------------------------------------------------------------------

create or replace function public.submit_feedback(
  p_category        text,
  p_improve         text,
  p_expected        text default null,
  p_screenshot_path text default null,
  p_website_version text default null,
  p_device          text default null,
  p_user_agent      text default null,
  p_page            text default null,
  p_session_id      uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_uid     uuid := auth.uid();
  v_email   text;
  v_phone   text;
  v_name    text;
  v_status  text;
  v_member  boolean;
  v_sid     uuid;
  v_skind   text;
  v_recent  integer;
  v_id      uuid;
begin
  if v_uid is null then
    raise exception 'Please sign in to send feedback.' using errcode = '42501';
  end if;
  -- Members only (trial or paid). The page hides the button from everyone
  -- else, but hiding a button stops nobody who calls this directly.
  if not public.is_subscribed() then
    raise exception 'Feedback is available to members.' using errcode = '42501';
  end if;

  if p_improve is null or length(trim(p_improve)) = 0 then
    raise exception 'Please tell us what should be improved.' using errcode = '22023';
  end if;

  -- A signed-in member can still script the form. Ten an hour is far more
  -- than anyone writes by hand.
  select count(*) into v_recent
    from public.feedback f
   where f.user_id = v_uid and f.created_at > now() - interval '1 hour';
  if v_recent >= 10 then
    raise exception 'You have sent a lot of feedback in the last hour. Please try again later.'
      using errcode = '54000';
  end if;

  -- A screenshot must be in the member's own folder (see the storage policy
  -- below), so one member cannot attach another member's file.
  if p_screenshot_path is not null
     and (p_screenshot_path not like v_uid::text || '/%' or p_screenshot_path like '%..%') then
    raise exception 'That screenshot could not be attached.' using errcode = '22023';
  end if;

  select u.email, nullif(trim(u.phone), '')
    into v_email, v_phone
    from auth.users u where u.id = v_uid;

  select nullif(trim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')), ''),
         coalesce(p.subscription_status, 'none'),
         coalesce(p.is_member and (p.subscribed_until is null or p.subscribed_until > now()), false)
    into v_name, v_status, v_member
    from public.profiles p where p.id = v_uid;

  -- The session the page says it is in, if it really is this member's;
  -- otherwise their most recent call or chat.
  select s.id, s.kind into v_sid, v_skind
    from public.embed_sessions s
   where s.user_id = v_uid and s.id = p_session_id;
  if v_sid is null then
    select s.id, s.kind into v_sid, v_skind
      from public.embed_sessions s
     where s.user_id = v_uid
     order by s.started_at desc
     limit 1;
  end if;

  insert into public.feedback (
    user_id, email, name, phone, subscription_status, is_member,
    delphi_session_id, delphi_session_kind,
    website_version, device, user_agent, page,
    category, improve, expected, screenshot_path)
  values (
    v_uid, v_email, v_name, v_phone, coalesce(v_status, 'none'), coalesce(v_member, false),
    v_sid, v_skind,
    left(nullif(trim(p_website_version), ''), 80),
    left(nullif(trim(p_device), ''), 200),
    left(nullif(trim(p_user_agent), ''), 500),
    left(nullif(trim(p_page), ''), 200),
    p_category, trim(p_improve), nullif(trim(p_expected), ''), p_screenshot_path)
  returning id into v_id;

  return v_id;
end
$fn$;

-- Postgres grants EXECUTE to PUBLIC by default, so revoke from public first.
revoke all on function public.submit_feedback(text, text, text, text, text, text, text, text, uuid) from public, anon;
grant execute on function public.submit_feedback(text, text, text, text, text, text, text, text, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. reading it — admins only (see 011 for is_admin)
-- ---------------------------------------------------------------------------

create or replace function public.admin_get_feedback(
  p_limit  int default 100,
  p_offset int default 0
)
returns setof public.feedback
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $fn$
begin
  if not public.is_admin() then
    raise exception 'Not authorised' using errcode = '42501';
  end if;
  return query
    select * from public.feedback f
     order by f.created_at desc
     limit  least(greatest(coalesce(p_limit, 100), 1), 500)
     offset greatest(coalesce(p_offset, 0), 0);
end
$fn$;

revoke all on function public.admin_get_feedback(int, int) from public, anon;
grant execute on function public.admin_get_feedback(int, int) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. screenshots — a private storage bucket
-- ---------------------------------------------------------------------------
-- Private: nothing in it has a public address. Images only, 5 MB at most.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('feedback-screenshots', 'feedback-screenshots', false, 5242880,
        array['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- A member may add a file to their own folder (<their user id>/...). They
-- cannot read, replace or delete: there is no policy for those, so a
-- screenshot cannot be swapped after it was sent.
drop policy if exists "feedback screenshots: add own" on storage.objects;
create policy "feedback screenshots: add own"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'feedback-screenshots'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

-- Admins may read them, which is what lets the dashboard open one.
drop policy if exists "feedback screenshots: admins read" on storage.objects;
create policy "feedback screenshots: admins read"
  on storage.objects for select to authenticated
  using (bucket_id = 'feedback-screenshots' and public.is_admin());
