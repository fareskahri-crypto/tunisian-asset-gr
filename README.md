# Startup Command Center

A shared checklist and chat for the team, hosted free on GitHub Pages. Tasks and chat are shared through a free Supabase database.

## Files
- `index.html`: the whole site (Tasks and Chat)
- `config.js`: your Supabase keys
- `supabase-setup.sql`: creates the database and the starting tasks
- `README.md`: this guide

## 1. Set up the shared database (about 5 minutes)
1. Go to supabase.com, sign up, and create a new project.
2. Open **SQL Editor > New query**, paste the whole contents of `supabase-setup.sql`, and click **Run**.
3. Open **Project Settings > API**. Copy the **Project URL** and the **anon public** key.
4. Open `config.js` and paste those two values in place of `YOUR-PROJECT` and `YOUR-ANON-PUBLIC-KEY`.

## 2. Put it on GitHub
1. On github.com, click **New repository** (for example `startup-command-center`). Make it public.
2. Click **Add file > Upload files**. Drag in `index.html`, `config.js`, `supabase-setup.sql`, and `README.md`. Click **Commit changes**.
3. Open **Settings > Pages**. Under **Build and deployment**, choose **Deploy from a branch**, branch `main`, folder `/ (root)`, and save.
4. After a minute, the site is live at `https://YOUR-USERNAME.github.io/startup-command-center/`.

## 3. Test it
Open the link in two different browsers. Add a task in one, and it should appear in the other within a second. Pin a task and check the left panel. Send a chat message from each side.

## How it works
- **Tasks:** Each folder is a category. Anyone can tick tasks, pin them to the left panel, add a task with an optional deadline, or create a new folder. Tasks past their deadline show as Overdue.
- **Pinned panel:** Everything pinned shows on the left, so visitors see what needs attention first.
- **Chat:** Anyone who opens the site can read and post messages. Each person can set a name at the top right. It is saved in their browser only.

## Good to know
- There are no logins. Anyone with the link can add, edit, and tick tasks, and post in chat. To limit that later, add Supabase Auth.
- The site cannot delete tasks or messages. Delete them in the Supabase **Table Editor** if needed.
- If `config.js` still has the placeholder values, the site runs in single-browser mode and shows a notice at the top.
- The anon key in `config.js` is meant to be public. Never put the `service_role` key in any file on GitHub.
