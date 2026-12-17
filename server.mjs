/* ============================================================
   Startup Command Center — self-hosted shared backend
   Replaces Supabase for the published site: JSON table store,
   REST data API (PostgREST-like subset used by the app),
   public file uploads, and a WebSocket relay for realtime
   (broadcast signals + table change notifications).
   Serves the static app from ./public on 0.0.0.0:$PORT.
   ============================================================ */
import http from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, readdirSync } from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.join(__dirname, "public");
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, "data");
const DB_DIR = path.join(DATA_DIR, "db");
const FILES_DIR = path.join(DATA_DIR, "files");
for (const d of [DATA_DIR, DB_DIR, FILES_DIR]) if (!existsSync(d)) mkdirSync(d, { recursive: true });

const PORT = Number(process.env.PORT || 3000);
const HOST = "0.0.0.0";
const TABLES = ["folders", "tasks", "threads", "messages", "boards", "board_items", "vault", "events"];
const BK_DIR = path.join(DATA_DIR, "backups");
for (const d of [DATA_DIR, DB_DIR, FILES_DIR, BK_DIR]) if (!existsSync(d)) mkdirSync(d, { recursive: true });

const MAX_JSON = 20 * 1024 * 1024;      // encrypted payloads (avatars etc.) stay far below this
const MAX_UPLOAD = 26214400;            // 25 MB, like the Supabase bucket

/* ---------------- in-memory tables + JSON persistence ---------------- */
const db = {};
for (const t of TABLES) db[t] = [];
const meta = { seq: 0 };
let version = 0;

function persist(table) {
  try {
    const tmp = path.join(DB_DIR, table + ".tmp");
    writeFileSync(tmp, JSON.stringify(db[table]));
    renameSync(tmp, path.join(DB_DIR, table + ".json"));
    backupTable(table);
  } catch (e) { console.error("persist failed:", table, e.message); }
}

/* ---------------- safety backups (data must never disappear) ----------------
   Every table save also refreshes backups/<table>.latest.json (debounced), and
   every 10 minutes a rotating snapshot backups/<table>.<epoch>.json is taken
   (newest 10 kept). On boot, a table whose file is missing, corrupt or empty
   is healed from the newest backup that still has rows — so a crash, a bad
   deploy or a half-written file can no longer wipe the team's history. */
const bkTimers = {};
let bkLastSnap = {};
function backupTable(table) {
  clearTimeout(bkTimers[table]);
  bkTimers[table] = setTimeout(() => {
    try { writeFileSync(path.join(BK_DIR, table + ".latest.json"), JSON.stringify(db[table])); } catch (e) {}
  }, 1500);
}
function backupFlush() {
  for (const t of TABLES) {
    clearTimeout(bkTimers[t]);
    try { writeFileSync(path.join(BK_DIR, t + ".latest.json"), JSON.stringify(db[t])); } catch (e) {}
  }
}
process.on("SIGTERM", () => { try { backupFlush(); } catch (e) {} process.exit(0); });
process.on("SIGINT", () => { try { backupFlush(); } catch (e) {} process.exit(0); });
function backupSnapshots() {
  for (const t of TABLES) {
    const cur = JSON.stringify(db[t]);
    if (bkLastSnap[t] === cur) continue;
    bkLastSnap[t] = cur;
    try {
      writeFileSync(path.join(BK_DIR, t + "." + Date.now() + ".json"), cur);
      const snaps = readdirSync(BK_DIR)
        .filter(f => f.startsWith(t + ".") && f.endsWith(".json") && f !== t + ".latest.json")
        .map(f => ({ f, ts: Number(f.slice(t.length + 1, -5)) || 0 }))
        .sort((a, b) => b.ts - a.ts);
      for (const s of snaps.slice(10)) try { unlinkSync(path.join(BK_DIR, s.f)); } catch (e) {}
    } catch (e) {}
  }
}
setInterval(backupSnapshots, 10 * 60 * 1000).unref?.();
function readRowsSafe(fp) {
  try { const v = JSON.parse(readFileSync(fp, "utf8")); return Array.isArray(v) ? v : null; } catch (e) { return null; }
}
function healFromBackups(table) {
  const mains = readRowsSafe(path.join(DB_DIR, table + ".json"));
  if (mains && mains.length) return false;                    // live file is fine
  const candidates = [];
  const latest = path.join(BK_DIR, table + ".latest.json");
  if (existsSync(latest)) candidates.push([1e15, readRowsSafe(latest)]);
  try {
    for (const f of readdirSync(BK_DIR)) {
      const m = f.match(new RegExp("^" + table + "\\.(\\d+)\\.json$"));
      if (m) candidates.push([Number(m[1]) || 0, readRowsSafe(path.join(BK_DIR, f))]);
    }
  } catch (e) {}
  candidates.sort((a, b) => b[0] - a[0]);
  for (const [, rows] of candidates) {
    if (rows && rows.length) {
      db[table] = rows;
      try { persist(table); } catch (e) {}
      console.log(`[backup] restored ${table}: ${rows.length} rows from a safety backup`);
      return true;
    }
  }
  return false;
}
function persistMeta() {
  try { writeFileSync(path.join(DB_DIR, "meta.json"), JSON.stringify(meta)); } catch (e) {}
}
function loadAll() {
  for (const t of TABLES) {
    const f = path.join(DB_DIR, t + ".json");
    if (existsSync(f)) { try { const v = JSON.parse(readFileSync(f, "utf8")); if (Array.isArray(v)) db[t] = v; } catch (e) {} }
  }
  const m = path.join(DB_DIR, "meta.json");
  if (existsSync(m)) { try { Object.assign(meta, JSON.parse(readFileSync(m, "utf8"))); } catch (e) {} }
  meta.seq = Math.max(meta.seq || 0, ...db.messages.map(r => Number(r.id) || 0), 0);
}
loadAll();
for (const t of TABLES) { try { healFromBackups(t); } catch (e) {} }

/* ---------------- first-run seed (mirrors supabase-setup.sql) ----------------
   Fail-safe: a missing .seeded marker alone must NEVER re-seed over existing
   data (that once wiped the team's chat + whiteboard). We only seed when there
   is no data at all AND no backup has rows. */
const anyExisting = TABLES.some(t => db[t] && db[t].length);
const bootSeeded = { v: false, counts: { tasks: 0, folders: 0, boards: 0 } };
if (!existsSync(path.join(DB_DIR, ".seeded")) && !anyExisting) {
  const t0 = Date.now() - 86400000;
  const folders = [
    ["branding", "Branding & Identity"], ["online", "Online Presence"],
    ["products", "Products & Demos"], ["legal", "Legal & Startup Label"],
    ["finance", "Finance & Payments"], ["team", "Team Organization"],
    ["clients", "Clients & Networking"], ["comms", "Communication & Tools"],
  ];
  folders.forEach(([id, name], i) => db.folders.push({ id, name, created_at: new Date(t0 + i * 1000).toISOString() }));
  const tasks = [
    ["branding", "Create the company logo."],
    ["branding", "Design professional business cards."],
    ["branding", "Establish the brand identity and visual style."],
    ["online", "Finish the official website."],
    ["online", "Create the Facebook page."],
    ["online", "Create the Instagram page."],
    ["online", "Create the LinkedIn page."],
    ["online", "Create the Behance page."],
    ["online", "Set up a dedicated WhatsApp Business number."],
    ["online", "Start publishing content on social media."],
    ["products", "Finish the 3D Assets demo."],
    ["products", "Finish the 3D Textures demo."],
    ["products", "Complete the product demonstrations."],
    ["products", "Prepare product examples and visuals for public presentation."],
    ["legal", "Research the Startup Label requirements and application process."],
    ["legal", "Understand the legal requirements for registering the business."],
    ["legal", "Choose the appropriate legal structure with qualified local guidance."],
    ["legal", "List tax and administrative obligations."],
    ["finance", "Decide how to accept customer payments."],
    ["finance", "Set up revenue tracking."],
    ["finance", "Set up expense tracking."],
    ["finance", "Create a system for tracking taxes and invoices."],
    ["finance", "Evaluate Flouci for business payments."],
    ["finance", "List necessary paid AI subscriptions for 3D modeling."],
    ["finance", "Use free AI tools for now where practical."],
    ["finance", "Set a future budget for software and AI subscriptions."],
    ["team", "Define each team member's role and responsibilities."],
    ["team", "Assign specific tasks to each member."],
    ["team", "Create a shared calendar with deadlines."],
    ["team", "Start tracking time spent on tasks."],
    ["team", "Agree on priorities and weekly goals."],
    ["team", "Create a clear team work plan."],
    ["clients", "Contact Raya (teacher) about possible client introductions."],
    ["clients", "Contact the teacher who organized the previous event."],
    ["clients", "Reach out to other useful professional contacts."],
    ["clients", "Secure at least one initial client."],
    ["clients", "Start building a client portfolio and collecting feedback."],
    ["comms", "Choose a team collaboration app to replace WhatsApp for work."],
    ["comms", "Set up the workspace and invite all members, including Doha."],
    ["comms", "Create channels or spaces for projects and announcements."],
    ["comms", "Set up shared files and task tracking."],
    ["comms", "Agree on how the team will communicate and share updates."],
  ];
  /* Stable seed ids ("seed-<folder>-<n>"): after a host reset the fresh seed recreates
     the SAME ids, so a browser's auto-heal dedupes by id instead of doubling the list. */
  tasks.forEach(([f, text], i) => db.tasks.push({
    id: "seed-" + f + "-" + (i + 1), folder_id: f, text, done: false, pinned: false,
    deadline: null, author: "Anonymous", created_at: new Date(t0 + 10000 + i * 1000).toISOString(),
  }));
  db.boards.push({ id: "seed-board-main", name: "Main board", bg: "#ffffff", created_at: new Date(t0).toISOString() });
  for (const t of ["folders", "tasks", "boards"]) persist(t);
  bootSeeded.v = true;
  bootSeeded.counts = { tasks: db.tasks.length, folders: db.folders.length, boards: db.boards.length };
  try { writeFileSync(path.join(DB_DIR, ".seeded"), String(Date.now())); } catch (e) {}
  console.log("Seeded first-run data (folders, tasks, main board).");
} else if (!existsSync(path.join(DB_DIR, ".seeded"))) {
  /* data already exists: just restore the marker, never touch the data */
  try { writeFileSync(path.join(DB_DIR, ".seeded"), String(Date.now())); } catch (e) {}
  console.log("Found existing data without a seed marker — kept it untouched.");
}

/* ---------------- helpers ---------------- */
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0; let done = false;
    req.on("data", c => {
      if (done) return;
      size += c.length;
      if (size > limit) { done = true; reject(new Error("Payload too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on("error", e => { if (!done) { done = true; reject(e); } });
  });
}
function parseFilters(searchParams) {
  const out = [];
  for (const [k, v] of searchParams.entries()) {
    if (!["is", "eq", "lt", "gt"].includes(k)) continue;
    const i = v.indexOf(":");
    if (i < 1) continue;
    out.push({ op: k, col: v.slice(0, i), val: v.slice(i + 1) });
  }
  return out;
}
function matchFilters(row, filters) {
  for (const f of filters) {
    const v = row[f.col];
    if (f.op === "is") {
      if (f.val === "null") { if (v !== null && v !== undefined) return false; }
      else if (String(v ?? "") !== f.val) return false;
    } else if (f.op === "eq") {
      if (String(v ?? "") !== f.val) return false;
    } else { // lt | gt
      const an = Number(v), bn = Number(f.val);
      let cmp;
      if (v != null && f.val !== "" && !Number.isNaN(an) && !Number.isNaN(bn)) cmp = an < bn ? -1 : an > bn ? 1 : 0;
      else cmp = String(v ?? "").localeCompare(f.val);
      if (f.op === "lt" && !(cmp < 0)) return false;
      if (f.op === "gt" && !(cmp > 0)) return false;
    }
  }
  return true;
}
function sortRows(rows, order) {
  if (!order) return rows;
  const dir = order.asc ? 1 : -1;
  return rows.slice().sort((a, b) => {
    const av = a[order.c], bv = b[order.c];
    let cmp;
    const an = Number(av), bn = Number(bv);
    if (av != null && bv != null && !Number.isNaN(an) && !Number.isNaN(bn) && String(av) !== "" && String(bv) !== "") cmp = an - bn;
    else cmp = String(av ?? "").localeCompare(String(bv ?? ""));
    if (cmp !== 0) return cmp * dir;
    const ia = a.id, ib = b.id;
    const na = Number(ia), nb = Number(ib);
    if (ia != null && ib != null && !Number.isNaN(na) && !Number.isNaN(nb) && String(ia) !== "" && String(ib) !== "") return (na - nb) * dir;
    return String(ia ?? "").localeCompare(String(ib ?? "")) * dir;
  });
}
function insertRow(table, row) {
  if (table === "vault" && db.vault.length) return { error: { message: "Vault already exists" } };
  const r = { ...row };
  if (r.id == null || r.id === "") {
    if (table === "messages") { meta.seq = (meta.seq || 0) + 1; r.id = meta.seq; }
    else r.id = crypto.randomUUID();
  } else if (table === "messages") {
    /* restored rows keep their id — the sequence must move past it so future
       messages never collide with a restored one */
    meta.seq = Math.max(meta.seq || 0, Number(r.id) || 0);
  }
  if (r.created_at == null) r.created_at = new Date().toISOString();
  if (table === "messages" && r.thread === undefined) r.thread = null;
  if (table === "messages" && r.kind === undefined) r.kind = "msg";
  db[table].push(r);
  if (table === "events" && db.events.length > 800) db.events.splice(0, db.events.length - 800); /* entry log: keep the newest 800 */
  return { row: r };
}
function deleteCascade(table, filters) {
  const doomed = db[table].filter(r => matchFilters(r, filters));
  if (!doomed.length) return 0;
  const kill = new Set(doomed);
  db[table] = db[table].filter(r => !kill.has(r));
  if (table === "threads") { const ids = new Set(doomed.map(r => r.id)); db.messages = db.messages.filter(m => !ids.has(m.thread)); }
  if (table === "boards") { const ids = new Set(doomed.map(r => r.id)); db.board_items = db.board_items.filter(i => !ids.has(i.board_id)); }
  if (table === "folders") { const ids = new Set(doomed.map(r => r.id)); db.tasks = db.tasks.filter(t => !ids.has(t.folder_id)); }
  return doomed.length;
}

/* ---------------- WebSocket relay ---------------- */
const wss = new WebSocketServer({ noServer: true });
const clients = new Set();

/* ---------------- REST live mailbox (fallback when a client's WebSocket is blocked) ----
   Broadcasts are mirrored here (minus high-frequency cursor/stroke chatter) so a
   client stuck on HTTP polling still receives call signaling, joins and leaves.
   Purely in-memory: nothing is persisted, no database change. */
const liveBox = [];
let liveSeq = 0;
const LIVE_SKIP = new Set(["cursor", "typing", "stroke-start", "stroke-move", "stroke-end", "seen", "battle", "ping"]);
function pushLive(ch, ev, payload, from) {
  if (payload && typeof payload === "object" && LIVE_SKIP.has(payload.k)) return;
  liveSeq++;
  liveBox.push({ n: liveSeq, ch: ch.slice(0, 100), ev: String(ev == null ? "" : ev).slice(0, 60), payload, from: from || null, ts: Date.now() });
  if (liveBox.length > 400) liveBox.splice(0, liveBox.length - 400);
}

function emitChange(table, eventType) {
  version++;
  const msg = JSON.stringify({ t: "change", table, eventType });
  for (const c of clients) {
    if (c.chans.has("command-center") && c.sock.readyState === 1) {
      try { c.sock.send(msg); } catch (e) {}
    }
  }
}
const server = http.createServer(handleRequest);
server.on("upgrade", (req, sock) => {
  let url;
  try { url = new URL(req.url, "http://x"); } catch (e) { sock.destroy(); return; }
  if (url.pathname !== "/ws") { sock.destroy(); return; }
  wss.handleUpgrade(req, sock, Buffer.alloc(0), ws => {
    const c = { sock: ws, chans: new Set() };
    clients.add(c);
    ws.on("message", data => {
      if (data.length > 200000) return; // sanity cap on live signals
      let m; try { m = JSON.parse(data.toString()); } catch (e) { return; }
      if (!m || typeof m !== "object") return;
      if (m.t === "sub" && typeof m.ch === "string" && m.ch.length < 100) {
        c.chans.add(m.ch);
        try { ws.send(JSON.stringify({ t: "suback", ch: m.ch })); } catch (e) {}
      } else if (m.t === "bc" && typeof m.ch === "string") {
        const out = JSON.stringify({ t: "bc", ch: m.ch, ev: m.ev, payload: m.payload });
        pushLive(m.ch, m.ev, m.payload, (m.payload && m.payload.tab) || null);
        for (const o of clients) {
          if (o !== c && o.chans.has(m.ch) && o.sock.readyState === 1) {
            try { o.sock.send(out); } catch (e) {}
          }
        }
      }
    });
    ws.on("close", () => clients.delete(c));
    ws.on("error", () => {});
  });
});

/* ---------------- static files ---------------- */
const STATIC_FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/sbshim.js": ["sbshim.js", "text/javascript; charset=utf-8"],
  "/bg-default.mp4": ["bg-default.mp4", "video/mp4"],
  "/forge.html": ["forge.html", "text/html; charset=utf-8"],
  "/forge.js": ["forge.js", "text/javascript; charset=utf-8"],
  "/forge-gl.js": ["forge-gl.js", "text/javascript; charset=utf-8"],
};
const EXT_TYPES = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".avif": "image/avif", ".bmp": "image/bmp", ".svg": "image/svg+xml",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mp3": "audio/mpeg", ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8", ".json": "application/json",
};
function guessType(fp) {
  return EXT_TYPES[path.extname(fp).toLowerCase()] || "application/octet-stream";
}
function safeSegs(p) {
  return String(p).split("/").map(s => s.trim()).filter(s => s && s !== "." && s !== "..");
}

/* ---------------- request handling ---------------- */
async function handleRequest(req, res) {
  let url;
  try { url = new URL(req.url, "http://x"); } catch (e) { res.writeHead(400); res.end(); return; }
  const p = url.pathname;
  try {
    /* ---- static app ---- */
    if (req.method === "GET" && STATIC_FILES[p]) {
      const [file, ct] = STATIC_FILES[p];
      const fp = path.join(PUB, file);
      try {
        const data = await fsp.readFile(fp);
        res.writeHead(200, { "content-type": ct, "content-length": data.length, "cache-control": "no-cache", "x-content-type-options": "nosniff" });
        res.end(data);
      } catch (e) { res.writeHead(404); res.end("Not found"); }
      return;
    }
    if (p === "/favicon.ico") { res.writeHead(204); res.end(); return; }

    /* ---- version (polling fallback for realtime) ---- */
    if (p === "/api/version" && req.method === "GET") { json(res, 200, { v: version }); return; }

    /* ---- table counts (lets a browser notice the site lost data) ---- */
    if (p === "/api/counts" && req.method === "GET") {
      const out = {}; for (const t of TABLES) out[t] = db[t].length;
      out.seedBoot = bootSeeded.v;                     /* true when THIS instance seeded at boot (fresh reset) */
      out.seedCounts = bootSeeded.counts;              /* how many rows the fresh baseline holds */
      json(res, 200, out); return;
    }

    /* ---- full backup download / restore (data must survive anything) ---- */
    if (p === "/api/backup" && req.method === "GET") {
      try {
        const files = {};
        const walk = (dir, prefix) => {
          for (const ent of readdirSync(dir, { withFileTypes: true })) {
            const rel = prefix ? prefix + "/" + ent.name : ent.name;
            if (ent.isDirectory()) walk(path.join(dir, ent.name), rel);
            else if (ent.name.endsWith(".ctype")) continue;
            else { try { files[rel] = readFileSync(path.join(dir, ent.name)).toString("base64"); } catch (e) {} }
          }
        };
        if (existsSync(FILES_DIR)) walk(FILES_DIR, "");
        const body = JSON.stringify({ app: "startup-command-center", taken_at: new Date().toISOString(), tables: db, files });
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-disposition": "attachment; filename=\"command-center-backup.json\"" });
        res.end(body);
      } catch (e) { json(res, 500, { error: { message: e.message || "Backup failed" } }); }
      return;
    }
    if (p === "/api/backup" && req.method === "POST") {
      const body = await readBody(req, 50 * 1024 * 1024);
      let j; try { j = JSON.parse(body.toString("utf8")); } catch (e) { json(res, 400, { error: { message: "Invalid JSON body" } }); return; }
      if (!j || typeof j !== "object" || !j.tables || typeof j.tables !== "object") { json(res, 400, { error: { message: "Not a backup file (missing tables)" } }); return; }
      try {
        for (const t of TABLES) {
          if (Array.isArray(j.tables[t])) { db[t] = j.tables[t]; persist(t); }
        }
        meta.seq = Math.max(meta.seq || 0, ...db.messages.map(r => Number(r.id) || 0), 0);
        persistMeta();
        if (j.files && typeof j.files === "object") {
          for (const [rel, b64] of Object.entries(j.files)) {
            const segs = safeSegs(rel);
            if (!segs.length || typeof b64 !== "string" || b64.length > 26214400) continue;
            const fp = path.join(FILES_DIR, ...segs);
            if (!fp.startsWith(FILES_DIR + path.sep)) continue;
            await fsp.mkdir(path.dirname(fp), { recursive: true });
            await fsp.writeFile(fp, Buffer.from(b64, "base64"));
            try { await fsp.writeFile(fp + ".ctype", guessType(fp)); } catch (e) {}
          }
        }
        version++;
        for (const t of TABLES) emitChange(t, "UPDATE");
        json(res, 200, { ok: true });
      } catch (e) { json(res, 500, { error: { message: e.message || "Restore failed" } }); }
      return;
    }

    /* ---- heal: a browser pushes back rows/files the site lost (merge, never delete) ----
       Sent automatically by any team member's browser when it notices the site's data
       shrank (host reset, bad deploy). Rows are inserted only if their id is missing,
       the vault is replaced only when it differs, and files are written only when the
       file does not exist — so concurrent heals are safe and idempotent. */
    if (p === "/api/heal" && req.method === "POST") {
      const body = await readBody(req, 64 * 1024 * 1024);
      let j; try { j = JSON.parse(body.toString("utf8")); } catch (e) { json(res, 400, { error: { message: "Invalid JSON body" } }); return; }
      if (!j || typeof j !== "object") { json(res, 400, { error: { message: "Bad heal body" } }); return; }
      try {
        const out = { inserted: {}, vault: false, filesRestored: 0 };
        const tabs = (j.tables && typeof j.tables === "object") ? j.tables : {};
        for (const t of TABLES) {
          if (t === "vault") continue;
          const rows = tabs[t];
          if (!Array.isArray(rows) || !rows.length) continue;
          const have = new Set(db[t].map(r => String(r.id)));
          let n = 0;
          for (const row of rows) {
            if (!row || typeof row !== "object" || row.id == null) continue;
            if (have.has(String(row.id))) {
              /* stable-id seed rows: the backup's version wins (restores done/edits
                 after a reset without ever duplicating) */
              if (String(row.id).startsWith("seed-")) {
                const ex = db[t].find(r => String(r.id) === String(row.id));
                if (ex) { Object.assign(ex, row); n++; }
              }
              continue;
            }
            const r2 = insertRow(t, { ...row });   /* insertRow keeps the id, caps events, bumps the message seq */
            if (r2.row) n++;
          }
          if (n) { persist(t); if (t === "messages") persistMeta(); emitChange(t, "INSERT"); out.inserted[t] = n; }
        }
        if (j.vault && typeof j.vault === "object" && j.vault.salt) {
          const cur = db.vault[0];
          if (!cur || cur.salt !== j.vault.salt) {
            db.vault = [{ ...j.vault, id: 1, created_at: j.vault.created_at || new Date().toISOString() }];
            persist("vault");
            out.vault = true;
            emitChange("vault", "UPDATE");
          }
        }
        /* when real boards were just restored, drop the empty re-seeded placeholder board
           so the team doesn't end up with two "Main board"s after a reset */
        if (out.inserted.boards) {
          const used = new Set(db.board_items.map(i => String(i.board_id)));
          const doomed = db.boards.filter(b => String(b.id).startsWith("seed-board-") && !used.has(String(b.id)));
          if (doomed.length) {
            const kill = new Set(doomed);
            db.boards = db.boards.filter(b => !kill.has(b));
            persist("boards");
            emitChange("boards", "DELETE");
          }
        }
        if (j.files && typeof j.files === "object") {
          for (const [rel, b64] of Object.entries(j.files)) {
            const clean = String(rel).startsWith("/files/") ? String(rel).slice(7) : String(rel);
            const segs = safeSegs(clean);
            if (!segs.length || typeof b64 !== "string" || b64.length > 26214400) continue;
            const fp = path.join(FILES_DIR, ...segs);
            if (!fp.startsWith(FILES_DIR + path.sep)) continue;
            if (existsSync(fp)) continue;          /* only restore what is really missing */
            await fsp.mkdir(path.dirname(fp), { recursive: true });
            await fsp.writeFile(fp, Buffer.from(b64, "base64"));
            try { await fsp.writeFile(fp + ".ctype", guessType(fp)); } catch (e) {}
            out.filesRestored++;
          }
        }
        version++;
        if (out.filesRestored) { /* file changes are not table changes, but bump so polls notice */
          for (const t of Object.keys(out.inserted)) emitChange(t, "UPDATE");
        }
        json(res, 200, out);
      } catch (e) { json(res, 500, { error: { message: e.message || "Heal failed" } }); }
      return;
    }

    /* ---- live mailbox: POST a broadcast (WS-blocked clients), GET what you missed ---- */
    if (p === "/api/live" && req.method === "POST") {
      const body = await readBody(req, 200000);
      let m; try { m = JSON.parse(body.toString("utf8")); } catch (e) { json(res, 400, { error: { message: "Invalid JSON body" } }); return; }
      if (!m || typeof m !== "object" || typeof m.ch !== "string" || !m.ch) { json(res, 400, { error: { message: "Bad live message" } }); return; }
      pushLive(m.ch, m.ev, m.payload, m.from || ((m.payload && m.payload.tab) || null));
      if (m.ev != null) { // relay to everyone whose WebSocket works, too
        const out = JSON.stringify({ t: "bc", ch: m.ch, ev: m.ev, payload: m.payload });
        for (const o of clients) {
          if (o.chans.has(m.ch) && o.sock.readyState === 1) { try { o.sock.send(out); } catch (e) {} }
        }
      }
      json(res, 200, { n: liveSeq });
      return;
    }
    if (p === "/api/live" && req.method === "GET") {
      const since = Number(url.searchParams.get("since") || -1);
      json(res, 200, { seq: liveSeq, msgs: Number.isFinite(since) ? liveBox.filter(x => x.n > since) : [] });
      return;
    }

    /* ---- data API ---- */
    const m = p.match(/^\/api\/db\/([a-z_]+)$/);
    if (m && TABLES.includes(m[1])) {
      const table = m[1];
      const filters = parseFilters(url.searchParams);
      if (req.method === "GET") {
        let rows = db[table].filter(r => matchFilters(r, filters));
        const ord = url.searchParams.get("order");
        if (ord) { const i = ord.indexOf(":"); if (i > 0) rows = sortRows(rows, { c: ord.slice(0, i), asc: ord.slice(i + 1) !== "desc" }); }
        const lim = url.searchParams.get("limit");
        if (lim && Number(lim) >= 0) rows = rows.slice(0, Number(lim));
        const single = url.searchParams.get("single");
        if (single) json(res, 200, rows[0] ?? null);
        else json(res, 200, rows);
        return;
      }
      if (req.method === "POST") {
        const body = await readBody(req, MAX_JSON);
        let row; try { row = JSON.parse(body.toString("utf8")); } catch (e) { json(res, 400, { error: { message: "Invalid JSON body" } }); return; }
        if (Array.isArray(row) || row === null || typeof row !== "object") { json(res, 400, { error: { message: "Expected a single row object" } }); return; }
        const r = insertRow(table, row);
        if (r.error) { json(res, 409, { error: r.error }); return; }
        persist(table);
        if (table === "messages") persistMeta();
        emitChange(table, "INSERT");
        json(res, 200, url.searchParams.get("ret") ? r.row : { data: null, error: null });
        return;
      }
      if (req.method === "PATCH") {
        const body = await readBody(req, MAX_JSON);
        let patch; try { patch = JSON.parse(body.toString("utf8")); } catch (e) { json(res, 400, { error: { message: "Invalid JSON body" } }); return; }
        if (patch === null || typeof patch !== "object" || Array.isArray(patch)) { json(res, 400, { error: { message: "Expected a patch object" } }); return; }
        if ("id" in patch) delete patch.id; // never allow id rewrite
        let n = 0;
        for (const row of db[table]) if (matchFilters(row, filters)) { Object.assign(row, patch); n++; }
        persist(table);
        emitChange(table, "UPDATE");
        json(res, 200, { updated: n });
        return;
      }
      if (req.method === "DELETE") {
        const n = deleteCascade(table, filters);
        persist(table);
        if (table === "threads") persist("messages");
        if (table === "boards") persist("board_items");
        if (table === "folders") persist("tasks");
        emitChange(table, "DELETE");
        json(res, 200, { deleted: n });
        return;
      }
      json(res, 405, { error: { message: "Method not allowed" } });
      return;
    }

    /* ---- uploads ---- */
    if (p === "/api/upload" && req.method === "POST") {
      const bucket = safeSegs(url.searchParams.get("bucket") || "uploads")[0] || "uploads";
      const segs = safeSegs(url.searchParams.get("path") || "");
      if (!segs.length) { json(res, 400, { error: { message: "Invalid upload path" } }); return; }
      const body = await readBody(req, MAX_UPLOAD);
      const dir = path.join(FILES_DIR, bucket, ...segs.slice(0, -1));
      await fsp.mkdir(dir, { recursive: true });
      const fp = path.join(FILES_DIR, bucket, ...segs);
      await fsp.writeFile(fp, body);
      await fsp.writeFile(fp + ".ctype", String(req.headers["content-type"] || "application/octet-stream"));
      version++;
      json(res, 200, { path: segs.join("/") });
      return;
    }

    /* ---- public files ---- */
    if (p.startsWith("/files/") && req.method === "GET") {
      let rel; try { rel = decodeURIComponent(p.slice("/files/".length)); } catch (e) { res.writeHead(400); res.end(); return; }
      const segs = safeSegs(rel);
      if (!segs.length) { res.writeHead(404); res.end(); return; }
      const fp = path.join(FILES_DIR, ...segs);
      if (!fp.startsWith(FILES_DIR + path.sep)) { res.writeHead(403); res.end(); return; }
      try {
        const data = await fsp.readFile(fp);
        let ct = guessType(fp);
        try { ct = (await fsp.readFile(fp + ".ctype", "utf8")).trim() || ct; } catch (e) {}
        res.writeHead(200, {
          "content-type": ct, "content-length": data.length,
          "cache-control": "public, max-age=31536000, immutable",
          "x-content-type-options": "nosniff", "content-disposition": "inline",
        });
        res.end(data);
      } catch (e) { res.writeHead(404); res.end("Not found"); }
      return;
    }

    res.writeHead(404); res.end("Not found");
  } catch (e) {
    if (!res.headersSent) { try { json(res, 500, { error: { message: e.message || "Server error" } }); } catch (e2) {} }
    else try { res.end(); } catch (e2) {}
  }
}

server.listen(PORT, HOST, () => {
  console.log(`Startup Command Center server listening on http://${HOST}:${PORT}`);
  console.log(`Data directory: ${DATA_DIR}`);
});
