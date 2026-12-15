-- Run once AFTER supabase-setup.sql: SQL Editor > New query > paste > Run

-- Chat: allow file-only messages and file attachments
alter table messages alter column body drop not null;
alter table messages drop constraint if exists messages_body_check;
alter table messages add constraint messages_body_check check (char_length(body) <= 5000);
alter table messages add column if not exists file_url text;
alter table messages add column if not exists file_name text;
alter table messages add column if not exists file_type text;
alter table messages add column if not exists file_size bigint;

-- Whiteboard: strokes, text, and images
create table if not exists board_items (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('stroke','text','image')),
  x numeric not null default 0,
  y numeric not null default 0,
  data jsonb not null default '{}'::jsonb,
  author text not null default 'Anonymous' check (char_length(author) <= 40),
  created_at timestamptz default clock_timestamp()
);
alter table board_items enable row level security;
create policy "read board" on board_items for select using (true);
create policy "add board" on board_items for insert with check (true);
create policy "erase board" on board_items for delete using (true);
alter publication supabase_realtime add table board_items;

-- File storage: public bucket, anyone can upload and view
insert into storage.buckets (id, name, public)
values ('uploads', 'uploads', true)
on conflict (id) do nothing;
create policy "read uploads" on storage.objects for select using (bucket_id = 'uploads');
create policy "upload files" on storage.objects for insert with check (bucket_id = 'uploads');
