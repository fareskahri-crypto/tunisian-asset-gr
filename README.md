# Startup Command Center v3

A shared chat, task checklist, and infinite whiteboard for the team, hosted free on GitHub Pages. Everything syncs through a free Supabase database, and every message, task, and stroke is encrypted in the browser with the site password.

## Files

- `index.html`: the whole site (Chat, Tasks, Whiteboard)
- `config.js`: your Supabase keys
- `supabase-setup.sql`: complete database setup for a **new** project (includes everything: tables, security, storage, starting data)
- `supabase-upgrade.sql`: upgrade for a project that **already ran an older version** of this app
- `README.md`: this guide

## 1. Set up the shared database (about 5 minutes)

**New project:** go to supabase.com, create a project, open **SQL Editor > New query**, paste all of `supabase-setup.sql`, and click **Run**.

**Already using an older version of this app?** Paste `supabase-upgrade.sql` instead and run it. Your existing tasks, messages, and whiteboard content are kept and moved onto a first whiteboard.

Then open **Project Settings > API**, copy the **Project URL** and the **anon public** key, and paste them into `config.js` in place of `YOUR-PROJECT` and `YOUR-ANON-PUBLIC-KEY`.

## 2. Put it on GitHub

1. On github.com, click **New repository** (for example `startup-command-center`). Make it public.
2. Click **Add file > Upload files**. Drag in `index.html`, `config.js`, `supabase-setup.sql`, and `README.md`. Click **Commit changes**.
3. Open **Settings > Pages**. Under **Build and deployment**, choose **Deploy from a branch**, branch `main`, folder `/ (root)`, and save.
4. After a minute, the site is live at `https://YOUR-USERNAME.github.io/startup-command-center/`.

## 3. Test it

Open the link in two different browsers. Send a chat message from each side, start a side chat from a message, and draw on the whiteboard — changes appear live in both windows.

## What's inside

**Chat (the default page)**
- Everyone sets their own name and profile picture (top-right avatar button). It is saved in their browser and shown on every message they send.
- You can **edit and delete your own messages** — hover a message you sent for the pencil and trash buttons.
- **Side chats:** click the chat bubble on any message (or "＋ New side chat") to open a separate conversation in a slide-in drawer. The main chat stays clean; the linked message gets a "Side chat" link.
- **Image folders:** Attach > "Image folder" groups many images into one card. Hover for a preview, click to open the glossy gallery (click an image for the full view, add or remove images if it's yours).
- Paste a direct image or GIF link (ending in .png/.jpg/.gif/.webp) and it renders as a meme right in the chat.
- Drop any file on the chat to upload it. GIFs stay animated.

**Tasks**
- Folders, checkable tasks, pins, and optional deadlines.
- Tasks with a deadline show a **time progress bar** that shifts from green to red as time runs out, with "X days left" underneath. Past the deadline, the whole task turns red until it is done.

**Whiteboard (infinite)**
- Pan with **Space + drag**, middle-mouse drag, or two fingers; zoom with the wheel, pinch, or the − / + buttons. **Fit** zooms to everything on the board.
- **Pen** smoothing makes mouse lines curve cleanly instead of zig-zagging.
- **Eraser** shows a circle cursor at its real size; drag it over strokes, text, or images to remove them.
- **Select** tool: click an image to move it; drag the corner handles to resize; use the H / V buttons to flip it horizontally or vertically, or the ✕ to delete. Strokes and text can be moved too; double-click a text to change it.
- Add images and **GIFs** by upload, drag-and-drop, Ctrl+V paste, or a URL from any website (memes welcome).
- The board background is **white by default** — pick any custom color next to "Background".
- **Multiple boards:** choose a board from the dropdown, or click **New board** — the new board immediately becomes your current one and is remembered by your browser. You can delete a board you no longer need.

## Good to know

- There are no logins. Anyone with the password can read and write everything. The chat shows edit/delete buttons only on messages created in that browser (via a random per-browser id), which is a convenience, not real security — to truly lock things down, add Supabase Auth.
- Content (message text, names, tasks, strokes) is encrypted in the browser with AES-256-GCM before it reaches the database. Anyone browsing the Supabase tables sees only ciphertext. The password itself is never stored — only a salt and an encrypted check value.
- Files and images are public in the `uploads` bucket (up to 25 MB each): anyone with the exact link can view them.
- Images "imported from a URL" are hot-linked from the original website — if that site deletes or blocks the image, it disappears from the board/chat too.
- Tasks themselves cannot be deleted from the site (tick them done instead); messages can be deleted only by their author's browser; whiteboard content can be erased by anyone.
- If `config.js` still has the placeholder values, the site runs in single-browser mode and shows a notice at the top.
- The anon key in `config.js` is meant to be public. Never put the `service_role` key in any file on GitHub.
