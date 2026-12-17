# Startup Command Center — shared mode (self-hosted build)

This is the published version of your app. It runs in **shared mode out of the box**:
everyone who opens the site with the link (plus the team password) chats, shares tasks
and draws on the whiteboard together, live — no Supabase account needed.

## What changed vs. your v3 zip

The app itself (`index.html`) is unchanged except for one thing: the `supabase-js`
CDN script and `config.js` were replaced by a small built-in client (`sbshim.js`)
that speaks to this site's own backend:

- `server.mjs` — a tiny Node server (single file, only dependency: `ws`) providing:
  - the data API for messages, side chats, tasks/folders, whiteboards, and the password vault
  - public file uploads (`/files/...`, up to 25 MB per file)
  - a realtime WebSocket relay: typing indicators, live cursors, live pen strokes,
    and instant "something changed" notifications (same events Supabase Realtime sends)
  - a polling fallback, so messages still sync every few seconds even if a network
    blocks WebSockets
- Content is still encrypted in the browser (AES-256-GCM with the team password)
  before it reaches the server — the server only ever stores ciphertext.
- First run seeds the same starting folders, tasks and "Main board" as
  `supabase-setup.sql`.

## Files

- `server.mjs` — the whole backend
- `public/index.html` — the app (patched to load the shim + inline config)
- `public/sbshim.js` — Supabase-compatible client
- `package.json` — one dependency: `ws`
- `start.sh` — starts the server on port 3000

## Run it anywhere

```bash
npm install
PORT=3000 node server.mjs        # data stored in ./data (set DATA_DIR to override)
```

Data lives in `DATA_DIR` (default `./data`). On the free ZCode Sites cloud the
storage is temporary: if the site restarts, the chat history, tasks and uploads
reset to the seeded start. For permanent storage, host this same code on any
always-on server with a persistent disk — or go back to your original zip +
Supabase (that path is unchanged and still documented in `README-original.md`).

## What's new in this build

- Video background by default: the site opens on a looping ambient video. The Background
  button (top right) is now a picker — Video / Stars / Storm / Off, plus "Upload a video…"
  (up to 25 MB, becomes the background for everyone), "Paste a video link…" (any direct
  .mp4/.webm address; Google Drive links are converted automatically but must be shared
  as "Anyone with the link" — if Drive refuses to serve it, upload the file instead) and
  "Reset". If no video can load, the app falls back to the starry sky automatically.
- Glassy skin 2.0: the chat, message bubbles, whiteboard, side-chat drawer and toolbar are
  more transparent with specular gloss highlights — the video shows through everything.
  A smoothness watchdog measures the frame rate and automatically lightens the blur on
  slow machines (glass-lite → no-blur) so it never lags.
- Calls rebuilt: the call panel now appears the instant you start a call — even if the
  microphone is blocked (you join listen-only and can retry with one click). The peer wire
  carries a camera m-line AND a screen m-line, so you can be on camera and share your
  screen at the same time (everyone sees your screen big with your camera in a corner
  picture-in-picture). The panel has a built-in live chat, so you can talk, watch and
  type at once. Call reliability: better STUN/TURN list, deterministic offerer roles,
  instant status tags (SCREEN / CAM / MUTED / LISTEN-ONLY) and connection dots.
- Seen receipts: hover any message to see exactly who read it and when. Your own messages
  show a small eye counter that updates live.
- Active members: the "Active" button (top right) shows who is online right now, which
  section they're in, and whether they're in a call.
- 3D member avatars: up to 4 floating holographic avatars on the left and right edges of
  the screen — you and the most recent teammates. Click someone else's avatar and yours
  attacks it: dash, impact sparks, damage numbers and HP bars; knockouts respawn after
  4 seconds. Everyone online sees the battle.
- Fixed video delivery: video and screen-share tracks sent mid-call now merge into the
  receiving side's stream correctly (a WebRTC track-merge fix), so remote video
  actually appears in the tiles.

- Calls stay reliable: TURN relays as well as STUN (they connect behind strict networks),
  the call panel shows a live "N connected" status with per-person dots (yellow
  connecting, green live, red failed), dropped connections retry once automatically, and
  if a network blocks WebSockets entirely, call signaling falls back to plain-HTTP
  polling (/api/live on the server) so calls still work.
- Voice messages: the mic button next to the chat input (and in side chats) records
  up to 2 minutes, then sends an inline player — play/pause, animated equalizer bars,
  running time. Works in Chrome, Edge, Firefox and Safari.
- Orders & decisions: hover any message to mark it as an ORDER (flag) or a DECISION
  (check) — everyone sees the colored badge, and the "Orders / Decisions" chips above
  the chat filter the feed to just those messages.
- The whiteboard got a left-edge GIF dock: hover the pink GIF tab on the left side of
  the board and the meme panel slides out — search 230+ GIFs, upload, or paste a URL,
  click to place.
- Change notifications with counts: when someone edits any section while you're
  elsewhere, you get a toast + optional desktop notification with the exact numbers
  ("Whiteboard: +2 images, +1 GIF", "Tasks: 3 completed", "Chat: 5 new messages —
  Doha, Ali"), plus a red counter badge on each tab.
- The database and everything else are untouched: same tables, same API, same
  encryption; old messages keep their old look.

## Bulletproof data (new)

The chat, the whiteboard, the tasks and the entry log can no longer be lost —
not to a host reset, a redeploy or a crash:

- **Every browser keeps an encrypted safety copy** of everything it sees
  (IndexedDB, hundreds of MB of budget — messages, side chats, whiteboard
  drawings and notes, tasks, folders, the entry log, the password vault, and
  every uploaded file up to 25 MB).
- **Auto-heal**: the moment any browser notices the site's data is gone (the
  password vault is missing or different — normal edits and deletions never
  trigger it), it silently pushes everything back BEFORE the lock screen even
  opens. The team password keeps working, the chat and whiteboard reappear,
  uploaded files are re-uploaded, and a toast confirms what was recovered.
  No clicks needed, no data lost, no duplicated seed tasks.
- The server itself also keeps rotating on-disk backups and heals corrupt or
  empty tables at boot (newest snapshot wins).
- Manual escape hatches: **Download backup / Import backup** in the Log panel.

## Static build for GitHub Pages (new)

The GitHub zip contains a static build (root `index.html` + `sbshim.js`): the
whole app — chat, whiteboard, tasks, calls between tabs, the entry log, the
Forge — runs with **zero backend**, storing everything in the browser's
IndexedDB and syncing tabs live over a BroadcastChannel. Host it on GitHub
Pages as-is; see the README inside the zip. The `server-edition/` folder of
that zip is this very self-hosted version for real multi-device teams.

## PBR Forge (new page: /forge.html)

A real-time PBR texture studio, opened with the **Forge** button in the header
(its own full-screen page). Built as a zero-dependency WebGL2 app — no
framework, no CDN, everything renders on the GPU, so it stays smooth even on
weak machines:

- **Real-time 3D viewer**: drag to orbit, wheel to zoom, double-click to reset,
  optional turntable. Sphere / Cube / Torus shapes, Studio / Dark / Outdoor /
  Neutral environments. Renders only when something changes (0% GPU when idle),
  device-pixel-ratio capped at 2, and an automatic quality scaler drops the
  internal resolution if a machine can't hold the frame budget.
- **Preview modes**: *Lit 3D* (fast), *Raytraced* (GPU raytracer in the pixel
  shader: soft shadows, ambient occlusion, one true reflection bounce, a glossy
  studio floor that mirrors the object) and *Tiling* (N×N wrap check).
- **Pipeline**: procedural samples (plaster, concrete, wood, fabric) or drop /
  paste / browse your own image (JPG/PNG/WebP/BMP/GIF, auto-scaled to 2048).
  Seamless/tileable with Offset (hard/soft) or Mirror methods and a seam-blend
  slider; optional 2× upscale; output size 512–2048; engine presets
  (Generic/Plaster/Marble/Metal/Fabric) drive normal strength, roughness and AO.
- **Adjust · Crop & tone**: crop zoom, wrap-around offsets, brightness,
  contrast, gamma — applied before map generation so height/roughness/AO follow.
- **Map inspection**: keys 1-6 (albedo / normal / roughness / height / AO /
  tiling), 0 or Esc to exit. Other keys: E = ZIP, F = fullscreen, R = reset
  camera, Space = turntable.
- **Download ZIP**: albedo.png, normal.png (OpenGL-style), roughness.png,
  height.png, ao.png, params.json and a viewport preview.jpg — packed in the
  browser with a built-in ZIP writer.
- **Save / Load settings**: JSON round-trip of the whole state, including an
  uploaded source image.
- **Fail-safes**: WebGL2 missing → clear message (pipeline + ZIP still work),
  GPU context loss → auto-recovery, broken `canvas.toBlob` (some embedded
  browsers) → automatic `toDataURL` fallback so exports never hang, oversized
  images auto-downscaled, every action is error-guarded with a toast.

