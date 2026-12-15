-- Run once AFTER supabase-setup.sql and supabase-upgrade.sql
-- SQL Editor > New query > paste > Run

-- 1) Encrypted text is longer than the original text, so remove the length limits
alter table folders drop constraint if exists folders_name_check;
alter table tasks drop constraint if exists tasks_text_check;
alter table tasks drop constraint if exists tasks_author_check;
alter table messages drop constraint if exists messages_author_check;
alter table messages drop constraint if exists messages_body_check;
alter table board_items drop constraint if exists board_items_author_check;

-- 2) Password vault: stores only a random salt and an encrypted check value, never the password
create table if not exists vault (
  id int primary key default 1 check (id = 1),
  salt text not null,
  verifier text not null
);
alter table vault enable row level security;
create policy "read vault" on vault for select using (true);
-- Only one vault row can ever exist, so nobody can replace the password later
create policy "create vault once" on vault for insert with check (not exists (select 1 from vault));
