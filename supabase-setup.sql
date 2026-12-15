-- ============================================================
-- Startup Command Center v3 — full setup for a NEW Supabase project
-- Run ONCE: Supabase dashboard > SQL Editor > New query > paste > Run.
-- (Upgrading an older project? Run supabase-upgrade.sql instead.)
-- ============================================================

create extension if not exists pgcrypto;

-- ---------- task folders and tasks ----------
create table if not exists folders (
  id text primary key,
  name text not null,
  created_at timestamptz default clock_timestamp()
);

create table if not exists tasks (
  id uuid primary key default gen_random_uuid(),
  folder_id text not null references folders(id) on delete cascade,
  text text not null,
  done boolean not null default false,
  pinned boolean not null default false,
  deadline date,
  author text not null default 'Anonymous',
  created_at timestamptz default clock_timestamp()
);

-- ---------- side chats ----------
create table if not exists threads (
  id text primary key,
  title text,
  parent bigint,
  created_at timestamptz default clock_timestamp()
);

-- ---------- chat messages ----------
-- The browser encrypts author, avatar, body, data and file info before
-- sending, so these columns never hold readable content.
create table if not exists messages (
  id bigint generated always as identity primary key,
  thread text references threads(id) on delete cascade,
  kind text not null default 'msg' check (kind in ('msg','folder')),
  owner text,                       -- random per-browser id, used for edit/delete rights
  edited boolean not null default false,
  author text default 'Anonymous',
  avatar text,
  body text,
  data text,                        -- encrypted JSON (image folder payload)
  file_url text,
  file_name text,
  file_type text,
  file_size bigint,
  created_at timestamptz default clock_timestamp()
);

-- ---------- whiteboards and their content ----------
create table if not exists boards (
  id text primary key,
  name text,
  bg text default '#ffffff',
  created_at timestamptz default clock_timestamp()
);

create table if not exists board_items (
  id uuid primary key default gen_random_uuid(),
  board_id text references boards(id) on delete cascade,
  kind text not null check (kind in ('stroke','text','image')),
  x numeric not null default 0,
  y numeric not null default 0,
  data jsonb not null default '{}'::jsonb,   -- {"c": "<encrypted json>"}
  author text default 'Anonymous',
  created_at timestamptz default clock_timestamp()
);

-- ---------- password vault (salt + encrypted check value, never the password) ----------
create table if not exists vault (
  id int primary key default 1 check (id = 1),
  salt text not null,
  verifier text not null
);

create index if not exists messages_thread_idx on messages(thread);
create index if not exists board_items_board_idx on board_items(board_id);

-- ---------- public access ----------
-- There are no logins: the password gate + client-side encryption protect
-- the content, so these policies simply allow the site to work.
alter table folders enable row level security;
alter table tasks enable row level security;
alter table threads enable row level security;
alter table messages enable row level security;
alter table boards enable row level security;
alter table board_items enable row level security;
alter table vault enable row level security;

drop policy if exists "read folders" on folders;
create policy "read folders" on folders for select using (true);
drop policy if exists "add folders" on folders;
create policy "add folders" on folders for insert with check (true);

drop policy if exists "read tasks" on tasks;
create policy "read tasks" on tasks for select using (true);
drop policy if exists "add tasks" on tasks;
create policy "add tasks" on tasks for insert with check (true);
drop policy if exists "update tasks" on tasks;
create policy "update tasks" on tasks for update using (true) with check (true);

drop policy if exists "read threads" on threads;
create policy "read threads" on threads for select using (true);
drop policy if exists "add threads" on threads;
create policy "add threads" on threads for insert with check (true);
drop policy if exists "del threads" on threads;
create policy "del threads" on threads for delete using (true);

drop policy if exists "read messages" on messages;
create policy "read messages" on messages for select using (true);
drop policy if exists "send messages" on messages;
create policy "send messages" on messages for insert with check (true);
drop policy if exists "edit messages" on messages;
create policy "edit messages" on messages for update using (true) with check (true);
drop policy if exists "del messages" on messages;
create policy "del messages" on messages for delete using (true);

drop policy if exists "read boards" on boards;
create policy "read boards" on boards for select using (true);
drop policy if exists "add boards" on boards;
create policy "add boards" on boards for insert with check (true);
drop policy if exists "edit boards" on boards;
create policy "edit boards" on boards for update using (true) with check (true);
drop policy if exists "del boards" on boards;
create policy "del boards" on boards for delete using (true);

drop policy if exists "read board" on board_items;
create policy "read board" on board_items for select using (true);
drop policy if exists "add board" on board_items;
create policy "add board" on board_items for insert with check (true);
drop policy if exists "edit board" on board_items;
create policy "edit board" on board_items for update using (true) with check (true);
drop policy if exists "erase board" on board_items;
create policy "erase board" on board_items for delete using (true);

drop policy if exists "read vault" on vault;
create policy "read vault" on vault for select using (true);
drop policy if exists "create vault once" on vault;
create policy "create vault once" on vault for insert with check (not exists (select 1 from vault));

-- ---------- live updates ----------
do $$
declare t text;
begin
  foreach t in array array['folders','tasks','threads','messages','boards','board_items'] loop
    begin
      execute format('alter publication supabase_realtime add table %I', t);
    exception when duplicate_object then null;
    end;
  end loop;
end $$;

-- ---------- file storage: public bucket for chat and whiteboard uploads ----------
insert into storage.buckets (id, name, public, file_size_limit)
values ('uploads', 'uploads', true, 26214400)   -- 25 MB per file (GIFs can be big)
on conflict (id) do update set public = true, file_size_limit = 26214400;

drop policy if exists "read uploads" on storage.objects;
create policy "read uploads" on storage.objects for select using (bucket_id = 'uploads');
drop policy if exists "upload files" on storage.objects;
create policy "upload files" on storage.objects for insert with check (bucket_id = 'uploads');

-- ---------- starting folders, tasks, and the first whiteboard ----------
insert into folders (id, name) values
  ('branding', 'Branding & Identity'),
  ('online', 'Online Presence'),
  ('products', 'Products & Demos'),
  ('legal', 'Legal & Startup Label'),
  ('finance', 'Finance & Payments'),
  ('team', 'Team Organization'),
  ('clients', 'Clients & Networking'),
  ('comms', 'Communication & Tools')
on conflict (id) do nothing;

insert into tasks (folder_id, text)
select v.f, v.t from (values
  ('branding', 'Create the company logo.'),
  ('branding', 'Design professional business cards.'),
  ('branding', 'Establish the brand identity and visual style.'),
  ('online', 'Finish the official website.'),
  ('online', 'Create the Facebook page.'),
  ('online', 'Create the Instagram page.'),
  ('online', 'Create the LinkedIn page.'),
  ('online', 'Create the Behance page.'),
  ('online', 'Set up a dedicated WhatsApp Business number.'),
  ('online', 'Start publishing content on social media.'),
  ('products', 'Finish the 3D Assets demo.'),
  ('products', 'Finish the 3D Textures demo.'),
  ('products', 'Complete the product demonstrations.'),
  ('products', 'Prepare product examples and visuals for public presentation.'),
  ('legal', 'Research the Startup Label requirements and application process.'),
  ('legal', 'Understand the legal requirements for registering the business.'),
  ('legal', 'Choose the appropriate legal structure with qualified local guidance.'),
  ('legal', 'List tax and administrative obligations.'),
  ('finance', 'Decide how to accept customer payments.'),
  ('finance', 'Set up revenue tracking.'),
  ('finance', 'Set up expense tracking.'),
  ('finance', 'Create a system for tracking taxes and invoices.'),
  ('finance', 'Evaluate Flouci for business payments.'),
  ('finance', 'List necessary paid AI subscriptions for 3D modeling.'),
  ('finance', 'Use free AI tools for now where practical.'),
  ('finance', 'Set a future budget for software and AI subscriptions.'),
  ('team', 'Define each team member’s role and responsibilities.'),
  ('team', 'Assign specific tasks to each member.'),
  ('team', 'Create a shared calendar with deadlines.'),
  ('team', 'Start tracking time spent on tasks.'),
  ('team', 'Agree on priorities and weekly goals.'),
  ('team', 'Create a clear team work plan.'),
  ('clients', 'Contact Raya (teacher) about possible client introductions.'),
  ('clients', 'Contact the teacher who organized the previous event.'),
  ('clients', 'Reach out to other useful professional contacts.'),
  ('clients', 'Secure at least one initial client.'),
  ('clients', 'Start building a client portfolio and collecting feedback.'),
  ('comms', 'Choose a team collaboration app to replace WhatsApp for work.'),
  ('comms', 'Set up the workspace and invite all members, including Doha.'),
  ('comms', 'Create channels or spaces for projects and announcements.'),
  ('comms', 'Set up shared files and task tracking.'),
  ('comms', 'Agree on how the team will communicate and share updates.')
) as v(f, t)
where not exists (select 1 from tasks);

insert into boards (id, name, bg)
select gen_random_uuid()::text, 'Main board', '#ffffff'
where not exists (select 1 from boards);
