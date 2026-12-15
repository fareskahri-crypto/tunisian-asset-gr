-- Run this once: Supabase dashboard > SQL Editor > New query > paste > Run

create table if not exists folders (
  id text primary key,
  name text not null check (char_length(name) between 1 and 60),
  created_at timestamptz default clock_timestamp()
);

create table if not exists tasks (
  id uuid primary key default gen_random_uuid(),
  folder_id text not null references folders(id) on delete cascade,
  text text not null check (char_length(text) between 1 and 300),
  done boolean not null default false,
  pinned boolean not null default false,
  deadline date,
  author text not null default 'Anonymous' check (char_length(author) <= 40),
  created_at timestamptz default clock_timestamp()
);

create table if not exists messages (
  id bigint generated always as identity primary key,
  author text not null default 'Anonymous' check (char_length(author) <= 40),
  body text not null check (char_length(body) between 1 and 500),
  created_at timestamptz default clock_timestamp()
);

-- Public access: anyone with the site can read, add, and update. No deletes from the site.
alter table folders enable row level security;
alter table tasks enable row level security;
alter table messages enable row level security;

create policy "read folders" on folders for select using (true);
create policy "add folders" on folders for insert with check (true);
create policy "read tasks" on tasks for select using (true);
create policy "add tasks" on tasks for insert with check (true);
create policy "update tasks" on tasks for update using (true) with check (true);
create policy "read messages" on messages for select using (true);
create policy "send messages" on messages for insert with check (true);

-- Live updates for everyone
alter publication supabase_realtime add table folders, tasks, messages;

-- Starting folders and tasks from the checklist
insert into folders (id, name) values
  ('branding', 'Branding & Identity'),
  ('online', 'Online Presence'),
  ('products', 'Products & Demos'),
  ('legal', 'Legal & Startup Label'),
  ('finance', 'Finance & Payments'),
  ('team', 'Team Organization'),
  ('clients', 'Clients & Networking'),
  ('comms', 'Communication & Tools');

insert into tasks (folder_id, text) values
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
  ('comms', 'Agree on how the team will communicate and share updates.');
