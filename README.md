# Startup Command Center

Chat, whiteboard, tasks, calls and a 3D texture forge — one team workspace,
zero setup. This copy of the app is built for **static hosting** (GitHub Pages
or any CDN): it runs entirely in the browser and stores everything in your
browser's IndexedDB, so **your data can never be wiped by a redeploy** —
updating the site only replaces static files, never your data.

## Host it on GitHub Pages (2 minutes)

1. Create a new repository on GitHub (public or private).
2. Upload every file from this folder to the repository root
   (GitHub web UI: "Add file" → "Upload files" — or use git).
3. Open the repo → **Settings** → **Pages**.
4. Under "Build and deployment" choose **Deploy from a branch**,
   branch **main**, folder **/(root)**, then Save.
5. Wait ~1 minute, open `https://<your-user>.github.io/<repo-name>/`.

No build step, no environment variables, no database. Done.

## How data works in this build

- Everything (chat, whiteboard drawings, tasks, the entry log, uploaded
  images and files) is stored **in the browser**, encrypted with your team
  password (AES-256-GCM) before it is written.
- It survives every update, redeploy and browser restart — nothing on the
  hosting side can erase it.
- Tabs of the same browser sync live (messages, whiteboard strokes, calls,
  presence) over a BroadcastChannel.
- Each person's browser keeps its **own** copy: on pure static hosting
  there is no shared server, so two different computers do not sync with
  each other. Clearing the browser's site data deletes that browser's copy —
  use the **Download backup** button (in the Log panel) to export everything
  to a file anytime, and **Import backup** to restore it.

## Want real multi-user sync across devices?

Use the bundled **server-edition/** folder: a single-file Node backend
(`npm install && node server.mjs`) with the same app, real-time WebSockets,
shared uploads and JSON storage on disk. Host it free on Render, Railway,
fly.io or any small VPS — data survives restarts there, and every browser
also keeps an automatic encrypted backup of what it saw (the site can even
heal itself from any member's browser after a host reset).

## What's inside

- `index.html`, `sbshim.js` — the app (static build: built-in virtual server)
- `forge.html`, `forge.js`, `forge-gl.js` — the PBR Forge texture studio
- `bg-default.mp4` — the default ambient video background
- `server-edition/` — the optional self-hosted multi-user server
- `.nojekyll` — tells GitHub Pages to serve files as-is
