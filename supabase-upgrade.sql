-- ============================================================
-- Startup Command Center v3 — UPGRADE for an EXISTING project
-- Run this ONCE if your Supabase project already ran the older
-- supabase-setup.sql / supabase-upgrade.sql / supabase-security.sql.
-- Brand-new project? Run supabase-setup.sql instead (it includes all of this).
-- Supabase dashboard > SQL Editor > New query > paste > Run.
-- ============================================================

create extension if not exists pgcrypto;

-- ---------- 1) messages: side chats, image folders, edit/delete ----------
alter table messages add column if not exists thread text;
alter table messages add column if not exists kind text not null default 'msg';
alter table messages add column if not exists owner text;
alter table messages add column if not exists edited boolean not null default false;
alter table messages add column if not exists avatar text;
alter table messages add column if not exists data text;

-- Encrypted payloads are longer than the original limits: drop them all.
alter table messages drop constraint if exists messages_body_check;
alter table messages drop constraint if exists messages_author_check;
alter table messages alter column body drop not null;

do $$ begin
  alter table messages add constraint messages_kind_check check (kind in ('msg','folder'));
exception when duplicate_object then null; end $$;

-- ---------- 2) side chats ----------
create table if not exists threads (
  id text primary key,
  title text,
  parent bigint,
  created_at timestamptz default clock_timestamp()
);

-- ---------- 3) multiple whiteboards ----------
create table if not exists boards (
  id text primary key,
  name text,
  bg text default '#ffffff',
  created_at timestamptz default clock_timestamp()
);
alter table board_items add column if not exists board_id text;
alter table board_items drop constraint if exists board_items_author_check;

-- Move everything already on the whiteboard onto a first board so nothing is lost.
insert into boards (id, name, bg)
select gen_random_uuid()::text, 'Main board', '#ffffff'
where not exists (select 1 from boards);

update board_items
set board_id = (select id from boards order by created_at limit 1)
where board_id is null;

do $$ begin
  alter table board_items alter column board_id set not null;
exception when check_violation then null; end $$;

create index if not exists messages_thread_idx on messages(thread);
create index if not exists board_items_board_idx on board_items(board_id);

-- Foreign keys so deleting a side chat or a board cleans up its content
do $$ begin
  alter table messages add constraint messages_thread_fkey
    foreign key (thread) references threads(id) on delete cascade;
exception when duplicate_object then null; end $$;

do $$ begin
  alter table board_items add constraint board_items_board_fkey
    foreign key (board_id) references boards(id) on delete cascade;
exception when duplicate_object then null; end $$;

-- ---------- 4) password vault (in case supabase-security.sql was never run) ----------
create table if not exists vault (
  id int primary key default 1 check (id = 1),
  salt text not null,
  verifier text not null
);
alter table folders drop constraint if exists folders_name_check;
alter table tasks drop constraint if exists tasks_text_check;
alter table tasks drop constraint if exists tasks_author_check;

-- ---------- 5) tasks: deadline column (for the progress bars) ----------
alter table tasks add column if not exists deadline date;

-- messages: file upload columns (in case the old version lacked them)
alter table messages add column if not exists file_url text;
alter table messages add column if not exists file_name text;
alter table messages add column if not exists file_type text;
alter table messages add column if not exists file_size bigint;

-- ---------- 6) access policies ----------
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

-- messages: now editable and deletable (the site only shows these buttons
-- on messages created in the same browser, via the "owner" column)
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

drop policy if exists "edit board" on board_items;
create policy "edit board" on board_items for update using (true) with check (true);

drop policy if exists "read vault" on vault;
create policy "read vault" on vault for select using (true);
drop policy if exists "create vault once" on vault;
create policy "create vault once" on vault for insert with check (not exists (select 1 from vault));

-- board_items: make sure all four actions are allowed on older projects
drop policy if exists "read board" on board_items;
create policy "read board" on board_items for select using (true);
drop policy if exists "add board" on board_items;
create policy "add board" on board_items for insert with check (true);
drop policy if exists "edit board" on board_items;
create policy "edit board" on board_items for update using (true) with check (true);
drop policy if exists "erase board" on board_items;
create policy "erase board" on board_items for delete using (true);

-- boards: deleting a board cleans its content
drop policy if exists "del boards" on boards;
create policy "del boards" on boards for delete using (true);

-- ---------- 7) live updates for all tables ----------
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

-- ---------- 8) file storage: raise the limit so GIFs fit ----------
insert into storage.buckets (id, name, public, file_size_limit)
values ('uploads', 'uploads', true, 26214400)   -- 25 MB per file
on conflict (id) do update set public = true, file_size_limit = 26214400;

drop policy if exists "read uploads" on storage.objects;
create policy "read uploads" on storage.objects for select using (bucket_id = 'uploads');
drop policy if exists "upload files" on storage.objects;
create policy "upload files" on storage.objects for insert with check (bucket_id = 'uploads');
