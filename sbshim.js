/* ============================================================
   sbshim.js — self-hosted stand-in for supabase-js
   Implements exactly the API surface the app uses
   (from()/insert/update/delete, storage, realtime channels),
   backed by this site's own server: REST for data, WebSocket
   for realtime (broadcast + change notifications), with an
   automatic polling fallback if the socket cannot connect.
   ============================================================ */
(function () {
  "use strict";

  /* ---------------- shared realtime state ---------------- */
  var VIRTUAL = false;   /* true when the static build runs its own in-page server */
  var vSend = null;      /* virtual-mode broadcast sender (set by the static module below) */
  var ws = null, wsState = "closed", everConnected = false;
  var reconnectTimer = null, reconnectDelay = 800;
  var pollTimer = null, lastVersion = null;
  var livePollTimer = null, liveLast = -1;
  var channels = {}; // name -> { handlers: [], onSub: [] }

  function wsURL() {
    return (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws";
  }
  function wsSend(obj) {
    if (VIRTUAL) { if (vSend && obj && obj.t === "bc") vSend(obj.ch, obj.ev, obj.payload); return; }
    if (ws && wsState === "open") { try { ws.send(JSON.stringify(obj)); } catch (e) {} }
  }
  function firePg(table, eventType) {
    for (var name in channels) {
      var c = channels[name];
      for (var i = 0; i < c.handlers.length; i++) {
        var h = c.handlers[i];
        if (h.kind === "pg") { try { h.cb({ table: table, eventType: eventType, schema: "public" }); } catch (e) {} }
      }
    }
  }
  function resyncAll() {
    // Synthetic full-refresh events: the app's handlers re-fetch everything.
    firePg("messages", "UPDATE");
    firePg("threads", "UPDATE");
    firePg("board_items", "UPDATE");
    firePg("boards", "UPDATE");
    firePg("folders", "UPDATE");
  }
  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(function () {
      fetch("/api/version", { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (j) {
        if (lastVersion != null && j && j.v !== lastVersion) resyncAll();
        lastVersion = j ? j.v : null;
      }).catch(function () {});
    }, 4000);
  }
  function stopPolling() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }
  /* ---- REST live mailbox polling (only while the WebSocket is down) ----
     Delivers the same broadcast messages the WS relay would carry (call signaling,
     joins, leaves) so calls still work on networks that block WebSockets. */
  function deliverBC(ch, ev, payload) {
    var c = channels[ch]; if (!c) return;
    for (var j = 0; j < c.handlers.length; j++) {
      var h = c.handlers[j];
      if (h.kind === "broadcast" && h.ev === ev) {
        try { h.cb({ type: "broadcast", event: ev, payload: payload }); } catch (e) {}
      }
    }
  }
  function startLivePoll() {
    if (livePollTimer) return;
    livePollTimer = setInterval(function () {
      fetch("/api/live?since=" + liveLast, { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (j) {
        if (!j) return;
        if (liveLast < 0) { liveLast = j.seq; return; } // first poll: just sync position, don't replay history
        liveLast = j.seq;
        var me = null;
        try { me = window.__ccTabId || null; } catch (e) {}
        for (var i = 0; i < (j.msgs || []).length; i++) {
          var m = j.msgs[i];
          if (me && m.from === me) continue; // own messages never echo back
          deliverBC(m.ch, m.ev, m.payload);
        }
      }).catch(function () {});
    }, 2000);
  }
  function stopLivePoll() { if (livePollTimer) { clearInterval(livePollTimer); livePollTimer = null; } liveLast = -1; }
  /* App-side fallback send: used when the live channel is not subscribed. */
  window.__liveREST = function (ch, ev, payload) {
    var body;
    try { body = JSON.stringify({ ch: ch, ev: ev, payload: payload, from: (window.__ccTabId || "") }); }
    catch (e) { return Promise.resolve(null); }
    return fetch("/api/live", { method: "POST", headers: { "content-type": "application/json" }, body: body }).catch(function () {});
  };
  function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      reconnectDelay = Math.min(Math.round(reconnectDelay * 1.6), 12000);
      connect();
    }, reconnectDelay);
  }
  function connect() {
    if (VIRTUAL) { wsState = "virtual"; startPolling(); return; }  /* static build: BroadcastChannel carries realtime */
    if (wsState !== "closed") return;
    wsState = "connecting";
    try { ws = new WebSocket(wsURL()); } catch (e) { ws = null; wsState = "closed"; scheduleReconnect(); startPolling(); startLivePoll(); return; }
    ws.onopen = function () {
      wsState = "open";
      var first = !everConnected;
      everConnected = true;
      for (var name in channels) wsSend({ t: "sub", ch: name });
      stopPolling();
      stopLivePoll();
      if (!first) resyncAll(); // missed changes while disconnected
    };
    ws.onmessage = function (ev) {
      var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (!m || typeof m !== "object") return;
      if (m.t === "suback") {
        reconnectDelay = 800;
        var c = channels[m.ch];
        if (c) for (var i = 0; i < c.onSub.length; i++) { try { c.onSub[i]("SUBSCRIBED"); } catch (e) {} }
        return;
      }
      if (m.t === "bc") {
        var ch = channels[m.ch];
        if (!ch) return;
        for (var j = 0; j < ch.handlers.length; j++) {
          var h = ch.handlers[j];
          if (h.kind === "broadcast" && h.ev === m.ev) {
            try { h.cb({ type: "broadcast", event: m.ev, payload: m.payload }); } catch (e) {}
          }
        }
        return;
      }
      if (m.t === "change") { firePg(m.table, m.eventType); return; }
    };
    ws.onclose = function () { wsState = "closed"; ws = null; scheduleReconnect(); startPolling(); startLivePoll(); };
    ws.onerror = function () { /* onclose follows */ };
  }

  /* ---------------- REST helper ---------------- */
  function apiError(status, msg) { return { data: null, error: { message: msg || ("Request failed (" + status + ")") } }; }
  function req(method, url, body, contentType) {
    return fetch(url, {
      method: method,
      headers: body != null ? { "content-type": contentType || "application/json" } : undefined,
      body: body != null ? body : undefined,
    }).then(function (r) {
      if (!r.ok) {
        return r.json().catch(function () { return null; }).then(function (j) {
          var msg = j && j.error && (j.error.message || j.error);
          return apiError(r.status, typeof msg === "string" ? msg : null);
        });
      }
      return r.json().then(function (data) { return { data: data, error: null }; }, function () { return { data: null, error: null }; });
    }).catch(function (e) { return apiError(0, e && e.message); });
  }

  /* ---------------- query builder ---------------- */
  function builder(table) {
    var b = {
      _table: table, _filters: [], _order: null, _limit: null, _single: null,
      _mode: "select", _row: null, _patch: null, _wantRows: false, _done: null,
    };
    function filterQS() {
      var p = [];
      for (var i = 0; i < b._filters.length; i++) {
        var f = b._filters[i];
        p.push(f.op + "=" + encodeURIComponent(f.c + ":" + f.v));
      }
      return p.join("&");
    }
    b.select = function () { if (b._mode === "insert") b._wantRows = true; return b; };
    b.is = function (c, v) { b._filters.push({ op: "is", c: c, v: v === null ? "null" : String(v) }); return b; };
    b.eq = function (c, v) { b._filters.push({ op: "eq", c: c, v: v == null ? "" : String(v) }); return b; };
    b.lt = function (c, v) { b._filters.push({ op: "lt", c: c, v: String(v) }); return b; };
    b.gt = function (c, v) { b._filters.push({ op: "gt", c: c, v: String(v) }); return b; };
    b.order = function (c, o) { b._order = { c: c, asc: !(o && o.ascending === false) }; return b; };
    b.limit = function (n) { b._limit = n; return b; };
    b.maybeSingle = function () { b._single = "maybe"; return b; };
    b.single = function () { b._single = "yes"; return b; };
    b.insert = function (row) { b._mode = "insert"; b._row = row; return b; };
    b.update = function (patch) { b._mode = "update"; b._patch = patch; return b; };
    b.delete = function () { b._mode = "delete"; return b; };

    function run() {
      if (b._mode === "select") {
        var p = [filterQS()];
        if (b._order) p.push("order=" + encodeURIComponent(b._order.c + ":" + (b._order.asc ? "asc" : "desc")));
        if (b._limit != null) p.push("limit=" + encodeURIComponent(String(b._limit)));
        if (b._single) p.push("single=" + encodeURIComponent(b._single === "yes" ? "1" : "maybe"));
        return req("GET", "/api/db/" + b._table + "?" + p.filter(Boolean).join("&"));
      }
      if (b._mode === "insert") {
        return req("POST", "/api/db/" + b._table + (b._wantRows ? "?ret=1" : ""), JSON.stringify(b._row)).then(function (r) {
          if (r.error) return { data: null, error: r.error };
          if (b._wantRows) {
            var row = Array.isArray(r.data) ? r.data[0] : r.data;
            return { data: row ? [row] : null, error: null }; // array shape matches the app's insert handling
          }
          return { data: null, error: null };
        });
      }
      if (b._mode === "update" || b._mode === "delete") {
        var qs = filterQS() || "eq=id:";
        return req(b._mode === "update" ? "PATCH" : "DELETE", "/api/db/" + b._table + "?" + qs,
          b._mode === "update" ? JSON.stringify(b._patch) : null);
      }
      return Promise.resolve({ data: null, error: { message: "Unknown mode" } });
    }
    b.then = function (onOk, onErr) {
      if (!b._done) b._done = run();
      return b._done.then(onOk, onErr);
    };
    return b;
  }

  /* ---------------- client ---------------- */
  window.supabase = {
    createClient: function () {
      return {
        from: builder,
        storage: {
          from: function (bucket) {
            return {
              upload: function (filePath, file, opts) {
                var type = (opts && opts.contentType) || (file && file.type) || "application/octet-stream";
                var u = "/api/upload?bucket=" + encodeURIComponent(bucket) + "&path=" + encodeURIComponent(filePath);
                return fetch(u, { method: "POST", headers: { "content-type": type }, body: file }).then(function (r) {
                  if (!r.ok) {
                    return r.json().catch(function () { return null; }).then(function (j) {
                      var msg = j && j.error && (j.error.message || j.error);
                      return { data: null, error: { message: typeof msg === "string" ? msg : ("Upload failed (" + r.status + ")") } };
                    });
                  }
                  return r.json().then(function (j) { return { data: { path: j && j.path }, error: null }; });
                }).catch(function (e) { return { data: null, error: { message: e && e.message || "Upload failed" } }; });
              },
              getPublicUrl: function (filePath) {
                var enc = String(filePath).split("/").map(encodeURIComponent).join("/");
                return { data: { publicUrl: "/files/" + encodeURIComponent(bucket) + "/" + enc } };
              },
            };
          },
        },
        channel: function (name, opts) {
          if (!channels[name]) channels[name] = { handlers: [], onSub: [] };
          var c = channels[name];
          var api = {
            on: function (kind, filter, cb) {
              if (kind === "broadcast") c.handlers.push({ kind: "broadcast", ev: filter && filter.event, cb: cb });
              else if (kind === "postgres_changes") c.handlers.push({ kind: "pg", ev: filter && filter.event, cb: cb });
              return api;
            },
            send: function (msg) {
              if (msg && msg.type === "broadcast") wsSend({ t: "bc", ch: name, ev: msg.event, payload: msg.payload });
              return "ok";
            },
            subscribe: function (cb) {
              if (cb) c.onSub.push(cb);
              if (VIRTUAL) { try { cb("SUBSCRIBED"); } catch (e) {} return api; }
              connect();
              if (ws && wsState === "open") wsSend({ t: "sub", ch: name });
              return api;
            },
          };
          return api;
        },
      };
    },
  };

  /* ============================================================
     Static mode: a virtual server inside the page
     ------------------------------------------------------------
     When the app is built for static hosting (GitHub Pages, any
     CDN), window.__CC_STATIC__ is set before this script loads.
     window.fetch is wrapped: every /api/... and /files/... request
     is answered locally from IndexedDB, and tabs of the same
     browser sync live over a BroadcastChannel — the same REST
     surface, the same realtime events, zero network. Data never
     leaves the browser and survives every redeploy.
     ============================================================ */
  if (window.__CC_STATIC__) (function () {
    "use strict";
    var TAB = "t" + Math.random().toString(36).slice(2, 10);
    try { window.__ccTabId = TAB; } catch (e) {}

    /* ---------- IndexedDB (kv + files) ---------- */
    var dbP = new Promise(function (res) {
      var q;
      try { q = indexedDB.open("cc-static-server", 1); } catch (e) { res(null); return; }
      q.onupgradeneeded = function () {
        var d = q.result;
        if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv");
        if (!d.objectStoreNames.contains("files")) d.createObjectStore("files");
      };
      q.onsuccess = function () { res(q.result); };
      q.onerror = function () { res(null); };
      q.onblocked = function () { res(null); };
    });
    function idbGet(store, key) {
      return dbP.then(function (db) {
        if (!db) return null;
        return new Promise(function (res) {
          try {
            var t = db.transaction(store, "readonly"), q = t.objectStore(store).get(key);
            q.onsuccess = function () { res(q.result == null ? null : q.result); };
            q.onerror = function () { res(null); };
          } catch (e) { res(null); }
        });
      });
    }
    function idbPut(store, key, val) {
      return dbP.then(function (db) {
        if (!db) return false;
        return new Promise(function (res) {
          try {
            var t = db.transaction(store, "readwrite");
            t.objectStore(store).put(val, key);
            t.oncomplete = function () { res(true); };
            t.onerror = function () { res(false); };
          } catch (e) { res(false); }
        });
      });
    }
    function idbAllKeys(store) {
      return dbP.then(function (db) {
        if (!db) return [];
        return new Promise(function (res) {
          var out = [];
          try {
            var t = db.transaction(store, "readonly"), cur = t.objectStore(store).openCursor();
            cur.onsuccess = function () { var c = cur.result; if (!c) { res(out); return; } out.push(c.key); c.continue(); };
            t.onerror = function () { res(out); };
          } catch (e) { res(out); }
        });
      });
    }

    /* ---------- tables ----------
       Every write goes through mutateTable(): ONE readwrite transaction that
       loads the table fresh from IndexedDB, applies the change and stores it
       back — atomic, so two tabs writing at once can never clobber each other. */
    var TABLES = ["folders", "tasks", "threads", "messages", "boards", "board_items", "vault", "events"];
    var db = {};
    for (var ti = 0; ti < TABLES.length; ti++) db[TABLES[ti]] = [];
    var meta = { seq: 0 }, version = 1;
    var bootSeeded = { v: false, counts: { tasks: 0, folders: 0, boards: 0 } };

    function uid() { return (crypto.randomUUID ? crypto.randomUUID() : "id-" + Date.now() + "-" + Math.random().toString(36).slice(2)); }
    function mutateTable(table, fn) {
      return dbP.then(function (dbx) {
        var apply = function (arr) {
          fn(arr);
          db[table] = arr;
          if (table === "messages") {
            for (var i = 0; i < arr.length; i++) { var n = Number(arr[i] && arr[i].id) || 0; if (n > meta.seq) meta.seq = n; }
          }
        };
        if (!dbx) { apply(db[table].slice()); return Promise.resolve(true); }
        return new Promise(function (res) {
          try {
            var tx = dbx.transaction("kv", "readwrite"), st = tx.objectStore("kv");
            var g = st.get(table);
            g.onsuccess = function () {
              var arr = Array.isArray(g.result) ? g.result : [];
              apply(arr);
              st.put(arr, table);
              if (table === "messages") st.put({ seq: meta.seq }, "meta");
            };
            tx.oncomplete = function () { res(true); };
            tx.onerror = function () { res(false); };
          } catch (e) { res(false); }
        });
      });
    }
    function reloadTable(table) {
      if (TABLES.indexOf(table) < 0) return Promise.resolve();
      return idbGet("kv", table).then(function (v) {
        if (Array.isArray(v)) db[table] = v;
        if (table === "messages") {
          for (var i = 0; i < db.messages.length; i++) { var n = Number(db.messages[i] && db.messages[i].id) || 0; if (n > meta.seq) meta.seq = n; }
        }
      });
    }
    /* shared insert rules (same as server.mjs insertRow) */
    function insertInto(arr, table, row) {
      var r = {}; for (var k in row) r[k] = row[k];
      if (r.id == null || r.id === "") {
        if (table === "messages") { meta.seq = (meta.seq || 0) + 1; r.id = meta.seq; }
        else r.id = uid();
      } else if (table === "messages") {
        meta.seq = Math.max(meta.seq || 0, Number(r.id) || 0);
      }
      if (r.created_at == null) r.created_at = new Date().toISOString();
      if (table === "messages" && r.thread === undefined) r.thread = null;
      if (table === "messages" && r.kind === undefined) r.kind = "msg";
      arr.push(r);
      if (table === "events" && arr.length > 800) arr.splice(0, arr.length - 800);
      return r;
    }

    /* ---------- first-run seed (same starting data + stable ids as server.mjs) ---------- */
    function seed() {
      var t0 = Date.now() - 86400000;
      var folders = [
        ["branding", "Branding & Identity"], ["online", "Online Presence"],
        ["products", "Products & Demos"], ["legal", "Legal & Startup Label"],
        ["finance", "Finance & Payments"], ["team", "Team Organization"],
        ["clients", "Clients & Networking"], ["comms", "Communication & Tools"],
      ];
      var tasks = [
        ["branding", "Create the company logo."], ["branding", "Design professional business cards."],
        ["branding", "Establish the brand identity and visual style."],
        ["online", "Finish the official website."], ["online", "Create the Facebook page."],
        ["online", "Create the Instagram page."], ["online", "Create the LinkedIn page."],
        ["online", "Create the Behance page."], ["online", "Set up a dedicated WhatsApp Business number."],
        ["online", "Start publishing content on social media."],
        ["products", "Finish the 3D Assets demo."], ["products", "Finish the 3D Textures demo."],
        ["products", "Complete the product demonstrations."],
        ["products", "Prepare product examples and visuals for public presentation."],
        ["legal", "Research the Startup Label requirements and application process."],
        ["legal", "Understand the legal requirements for registering the business."],
        ["legal", "Choose the appropriate legal structure with qualified local guidance."],
        ["legal", "List tax and administrative obligations."],
        ["finance", "Decide how to accept customer payments."], ["finance", "Set up revenue tracking."],
        ["finance", "Set up expense tracking."], ["finance", "Create a system for tracking taxes and invoices."],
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
      return mutateTable("folders", function (arr) {
        folders.forEach(function (p, i) { arr.push({ id: p[0], name: p[1], created_at: new Date(t0 + i * 1000).toISOString() }); });
      }).then(function () {
        return mutateTable("tasks", function (arr) {
          tasks.forEach(function (p, i) {
            /* stable seed ids — see server.mjs: auto-heal dedupes by id after a reset */
            arr.push({ id: "seed-" + p[0] + "-" + (i + 1), folder_id: p[0], text: p[1], done: false, pinned: false, deadline: null, author: "Anonymous", created_at: new Date(t0 + 10000 + i * 1000).toISOString() });
          });
        });
      }).then(function () {
        return mutateTable("boards", function (arr) {
          arr.push({ id: "seed-board-main", name: "Main board", bg: "#ffffff", created_at: new Date(t0).toISOString() });
        });
      }).then(function () {
        bootSeeded.v = true;
        bootSeeded.counts = { tasks: db.tasks.length, folders: db.folders.length, boards: db.boards.length };
        return idbPut("kv", ".seeded", String(Date.now()));
      });
    }

    var ready = Promise.all(TABLES.map(function (t) {
      return idbGet("kv", t).then(function (v) { if (Array.isArray(v)) db[t] = v; });
    })).then(function () {
      return idbGet("kv", "meta");
    }).then(function (m) {
      if (m && typeof m === "object") meta.seq = m.seq || 0;
      return idbGet("kv", ".seeded");
    }).then(function (s) {
      var any = TABLES.some(function (t) { return db[t] && db[t].length; });
      if (!s && !any) { return seed(); }
      return null;
    });

    /* ---------- cross-tab realtime (BroadcastChannel) ----------
       Another tab's write reloads the affected table from IndexedDB before the
       change events fire, so every tab always answers with fresh data. */
    var bc = null;
    try { bc = new BroadcastChannel("cc-vsync"); } catch (e) {}
    if (bc) bc.onmessage = function (ev) {
      var m = ev.data;
      if (!m || m.from === TAB) return;
      if (m.t === "change") {
        reloadTable(m.table).then(function () {
          version++;
          try { firePg(m.table, m.eventType || "UPDATE"); } catch (e) {}
        });
      } else if (m.t === "bc") {
        version++;
        try { deliverBC(m.ch, m.ev, m.payload); } catch (e) {}
      }
    };
    function bcastSend(ch, ev, payload) {
      try { if (bc) bc.postMessage({ t: "bc", from: TAB, ch: ch, ev: ev, payload: payload }); } catch (e) {}
    }
    function emitChange(table, eventType) {
      version++;
      try { firePg(table, eventType); } catch (e) {}   /* this tab hears its own change, like the real server */
      try { if (bc) bc.postMessage({ t: "change", from: TAB, table: table, eventType: eventType }); } catch (e) {}
    }

    /* ---------- filter/sort helpers (ported from server.mjs) ---------- */
    function parseFilters(sp) {
      var out = [];
      try {
        sp.forEach(function (v, k) {
          if (["is", "eq", "lt", "gt"].indexOf(k) < 0) return;
          var i = v.indexOf(":");
          if (i < 1) return;
          out.push({ op: k, col: v.slice(0, i), val: v.slice(i + 1) });
        });
      } catch (e) {}
      return out;
    }
    function matchFilters(row, filters) {
      for (var i = 0; i < filters.length; i++) {
        var f = filters[i], v = row[f.col];
        if (f.op === "is") {
          if (f.val === "null") { if (v !== null && v !== undefined) return false; }
          else if (String(v == null ? "" : v) !== f.val) return false;
        } else if (f.op === "eq") {
          if (String(v == null ? "" : v) !== f.val) return false;
        } else {
          var an = Number(v), bn = Number(f.val), cmp;
          if (v != null && f.val !== "" && !isNaN(an) && !isNaN(bn)) cmp = an < bn ? -1 : an > bn ? 1 : 0;
          else cmp = String(v == null ? "" : v).localeCompare(f.val);
          if (f.op === "lt" && !(cmp < 0)) return false;
          if (f.op === "gt" && !(cmp > 0)) return false;
        }
      }
      return true;
    }
    function sortRows(rows, order) {
      if (!order) return rows;
      var dir = order.asc ? 1 : -1;
      return rows.slice().sort(function (a, b) {
        var av = a[order.c], bv = b[order.c], cmp;
        var an = Number(av), bn = Number(bv);
        if (av != null && bv != null && !isNaN(an) && !isNaN(bn) && String(av) !== "" && String(bv) !== "") cmp = an - bn;
        else cmp = String(av == null ? "" : av).localeCompare(String(bv == null ? "" : bv));
        if (cmp !== 0) return cmp * dir;
        var ia = Number(a.id), ib = Number(b.id);
        if (a.id != null && b.id != null && !isNaN(ia) && !isNaN(ib)) return (ia - ib) * dir;
        return String(a.id == null ? "" : a.id).localeCompare(String(b.id == null ? "" : b.id)) * dir;
      });
    }
    function safeSegs(p) {
      return String(p).split("/").map(function (s) { return s.trim(); }).filter(function (s) { return s && s !== "." && s !== ".."; });
    }

    /* ---------- request bodies ---------- */
    function bodyText(init) {
      var b = init.body;
      if (b == null) return Promise.resolve("");
      if (typeof b === "string") return Promise.resolve(b);
      if (b instanceof Blob) return b.text();
      if (b instanceof ArrayBuffer) return Promise.resolve(new TextDecoder().decode(b));
      if (b.text) return b.text();
      return Promise.resolve(String(b));
    }
    function bodyBlob(init) {
      var b = init.body;
      if (b == null) return Promise.resolve(new Blob([]));
      if (b instanceof Blob) return Promise.resolve(b);
      if (b instanceof ArrayBuffer) return Promise.resolve(new Blob([b]));
      if (typeof b === "string") return Promise.resolve(new Blob([b], { type: "text/plain" }));
      if (b.arrayBuffer) return b.arrayBuffer().then(function (ab) { return new Blob([ab]); });
      return Promise.resolve(new Blob([String(b)]));
    }
    function blobB64(blob) {
      return new Promise(function (res) {
        try {
          var r = new FileReader();
          r.onload = function () { res(String(r.result).split(",")[1] || ""); };
          r.onerror = function () { res(""); };
          r.readAsDataURL(blob);
        } catch (e) { res(""); }
      });
    }
    var EXT_TYPES = {
      ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
      ".webp": "image/webp", ".avif": "image/avif", ".bmp": "image/bmp", ".svg": "image/svg+xml",
      ".mp4": "video/mp4", ".webm": "video/webm", ".mp3": "audio/mpeg", ".pdf": "application/pdf",
      ".txt": "text/plain; charset=utf-8", ".json": "application/json",
    };
    function guessType(name) {
      var i = String(name).lastIndexOf(".");
      var ext = i >= 0 ? String(name).slice(i).toLowerCase() : "";
      return EXT_TYPES[ext] || "application/octet-stream";
    }
    function filePut(key, blob, type) { return idbPut("files", key, { blob: blob, type: type || guessType(key), ts: Date.now() }); }

    /* ---------- the router ---------- */
    function J(obj, status) {
      return new Response(JSON.stringify(obj), { status: status || 200, headers: { "content-type": "application/json; charset=utf-8" } });
    }
    function NF() { return new Response("Not found", { status: 404 }); }
    function handles(pathname) {
      if (/\/api\/(version|counts|backup|heal|live|upload)$/.test(pathname)) return true;
      if (/\/api\/db\/[a-z_]+$/.test(pathname)) return true;
      if (pathname.indexOf("/files/") >= 0) return true;
      return false;
    }
    function route(u, init) {
      var p = u.pathname, sp = u.searchParams, mth = (init.method || "GET").toUpperCase();
      var mm = p.match(/\/api\/db\/([a-z_]+)$/);
      if (mm && TABLES.indexOf(mm[1]) >= 0) {
        var table = mm[1], filters = parseFilters(sp);
        if (mth === "GET") {
          var rows = db[table].filter(function (r) { return matchFilters(r, filters); });
          var ord = sp.get("order");
          if (ord) { var oi = ord.indexOf(":"); if (oi > 0) rows = sortRows(rows, { c: ord.slice(0, oi), asc: ord.slice(oi + 1) !== "desc" }); }
          var lim = sp.get("limit");
          if (lim && Number(lim) >= 0) rows = rows.slice(0, Number(lim));
          var single = sp.get("single");
          return Promise.resolve(J(single ? (rows[0] == null ? null : rows[0]) : rows));
        }
        if (mth === "POST") {
          return bodyText(init).then(function (txt) {
            var row; try { row = JSON.parse(txt); } catch (e) { return J({ error: { message: "Invalid JSON body" } }, 400); }
            if (Array.isArray(row) || row === null || typeof row !== "object") return J({ error: { message: "Expected a single row object" } }, 400);
            var out = { err: null, row: null };
            return mutateTable(table, function (arr) {
              if (table === "vault" && arr.length) { out.err = "Vault already exists"; return; }
              out.row = insertInto(arr, table, row);
            }).then(function () {
              if (out.err) return J({ error: { message: out.err } }, 409);
              emitChange(table, "INSERT");
              return J(sp.get("ret") ? out.row : { data: null, error: null });
            });
          });
        }
        if (mth === "PATCH") {
          return bodyText(init).then(function (txt) {
            var patch; try { patch = JSON.parse(txt); } catch (e) { return J({ error: { message: "Invalid JSON body" } }, 400); }
            if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return J({ error: { message: "Expected a patch object" } }, 400);
            if ("id" in patch) delete patch.id;
            var n = { v: 0 };
            return mutateTable(table, function (arr) {
              for (var i = 0; i < arr.length; i++) if (matchFilters(arr[i], filters)) { Object.assign(arr[i], patch); n.v++; }
            }).then(function () {
              emitChange(table, "UPDATE");
              return J({ updated: n.v });
            });
          });
        }
        if (mth === "DELETE") {
          var n2 = { v: 0 }, cascade = [];
          return mutateTable(table, function (arr) {
            var doomed = arr.filter(function (r) { return matchFilters(r, filters); });
            if (!doomed.length) return;
            var kill = new Set(doomed);
            for (var i = arr.length - 1; i >= 0; i--) if (kill.has(arr[i])) arr.splice(i, 1);
            n2.v = doomed.length;
            if (table === "threads") cascade.push(["messages", new Set(doomed.map(function (r) { return r.id; })), "thread"]);
            if (table === "boards") cascade.push(["board_items", new Set(doomed.map(function (r) { return r.id; })), "board_id"]);
            if (table === "folders") cascade.push(["tasks", new Set(doomed.map(function (r) { return r.id; })), "folder_id"]);
          }).then(function () {
            var chain = Promise.resolve();
            cascade.forEach(function (c) {
              chain = chain.then(function () {
                return mutateTable(c[0], function (arr) {
                  for (var i = arr.length - 1; i >= 0; i--) if (c[1].has(arr[i][c[2]])) arr.splice(i, 1);
                });
              });
            });
            return chain.then(function () {
              emitChange(table, "DELETE");
              cascade.forEach(function (c) { emitChange(c[0], "DELETE"); });
              return J({ deleted: n2.v });
            });
          });
        }
        return Promise.resolve(J({ error: { message: "Method not allowed" } }, 405));
      }
      if (/\/api\/version$/.test(p) && mth === "GET") return Promise.resolve(J({ v: version }));
      if (/\/api\/counts$/.test(p) && mth === "GET") {
        var out = {}; TABLES.forEach(function (t) { out[t] = db[t].length; });
        out.seedBoot = bootSeeded.v;
        out.seedCounts = bootSeeded.counts;
        return Promise.resolve(J(out));
      }
      if (/\/api\/upload$/.test(p) && mth === "POST") {
        var bucket = safeSegs(sp.get("bucket") || "uploads")[0] || "uploads";
        var segs = safeSegs(sp.get("path") || "");
        if (!segs.length) return Promise.resolve(J({ error: { message: "Invalid upload path" } }, 400));
        var ct = "application/octet-stream";
        try {
          var h = init.headers || {};
          ct = (typeof h.get === "function" ? h.get("content-type") : (h["content-type"] || h["Content-Type"])) || ct;
        } catch (e) {}
        return bodyBlob(init).then(function (blob) {
          return filePut(bucket + "/" + segs.join("/"), blob, ct).then(function () { return J({ path: segs.join("/") }); });
        });
      }
      if (p.indexOf("/files/") >= 0 && mth === "GET") {
        var key = decodeURIComponent(p.slice(p.indexOf("/files/") + 7));
        return idbGet("files", key).then(function (rec) {
          if (rec && rec.blob) return new Response(rec.blob, { headers: { "content-type": rec.type || "application/octet-stream" } });
          return NF();
        });
      }
      if (/\/api\/live$/.test(p) && mth === "POST") {
        return bodyText(init).then(function (txt) {
          var lm; try { lm = JSON.parse(txt || "{}"); } catch (e) { lm = null; }
          if (lm && lm.ch) bcastSend(lm.ch, lm.ev, lm.payload);
          return J({ n: 1 });
        });
      }
      if (/\/api\/live$/.test(p) && mth === "GET") return Promise.resolve(J({ seq: version, msgs: [] })); /* BroadcastChannel already delivers live */
      if (/\/api\/backup$/.test(p) && mth === "GET") {
        return idbAllKeys("files").then(function (keys) {
          var files = {};
          var chain = Promise.resolve();
          keys.forEach(function (k) {
            chain = chain.then(function () {
              return idbGet("files", k).then(function (rec) {
                if (rec && rec.blob) return blobB64(rec.blob).then(function (b64) { if (b64) files[k] = b64; });
              });
            });
          });
          return chain.then(function () {
            return J({ app: "startup-command-center", taken_at: new Date().toISOString(), tables: db, files: files });
          });
        });
      }
      if ((/\/api\/backup$/.test(p) || /\/api\/heal$/.test(p)) && mth === "POST") {
        var isBackup = /\/api\/backup$/.test(p);
        return bodyText(init).then(function (txt) {
          var j; try { j = JSON.parse(txt); } catch (e) { return J({ error: { message: "Invalid JSON body" } }, 400); }
          if (!j || typeof j !== "object" || !j.tables) return J({ error: { message: "Not a backup file (missing tables)" } }, 400);
          var tabs = j.tables;
          var touched = [];
          var chain = Promise.resolve();
          TABLES.forEach(function (t2) {
            if (!Array.isArray(tabs[t2])) return;
            if (t2 === "vault") { /* handled below */ return; }
            chain = chain.then(function () {
              return mutateTable(t2, function (arr) {
                if (isBackup) { arr.length = 0; tabs[t2].forEach(function (r) { arr.push(r); }); touched.push(t2); }
                else {
                  var added = 0;
                  for (var i3 = 0; i3 < tabs[t2].length; i3++) {
                    var row = tabs[t2][i3];
                    if (!row || typeof row !== "object" || row.id == null) continue;
                    var ex = null;
                    for (var i5 = 0; i5 < arr.length; i5++) { if (String(arr[i5].id) === String(row.id)) { ex = arr[i5]; break; } }
                    if (ex) {
                      /* stable-id seed rows: the backup's version wins (restores edits, never duplicates) */
                      if (String(row.id).indexOf("seed-") === 0) { Object.assign(ex, row); added++; }
                      continue;
                    }
                    insertInto(arr, t2, row); added++;
                  }
                  if (added) touched.push(t2);
                }
              });
            });
          });
          if (j.vault && typeof j.vault === "object" && j.vault.salt) {
            chain = chain.then(function () {
              return mutateTable("vault", function (arr) {
                var cur = arr[0];
                if (!isBackup && cur && cur.salt === j.vault.salt) return;
                arr.length = 0;
                arr.push({ id: 1, salt: j.vault.salt, verifier: j.vault.verifier, created_at: new Date().toISOString() });
                touched.push("vault");
              });
            });
          }
          var filesRestored = 0;
          if (j.files && typeof j.files === "object") {
            Object.keys(j.files).forEach(function (rel) {
              var clean = String(rel).indexOf("/files/") === 0 ? String(rel).slice(7) : String(rel);
              var segs2 = safeSegs(clean);
              var b64 = j.files[rel];
              if (!segs2.length || typeof b64 !== "string" || b64.length > 26214400) return;
              chain = chain.then(function () {
                return idbGet("files", segs2.join("/")).then(function (ex) {
                  if (ex) return null;
                  filesRestored++;
                  var bin = atob(b64), arr2 = new Uint8Array(bin.length);
                  for (var i4 = 0; i4 < bin.length; i4++) arr2[i4] = bin.charCodeAt(i4);
                  return filePut(segs2.join("/"), new Blob([arr2]));
                });
              });
            });
          }
          return chain.then(function () {
            version++;
            touched.forEach(function (t4) { emitChange(t4, "UPDATE"); });
            return J(isBackup ? { ok: true } : { inserted: touched, filesRestored: filesRestored });
          });
        });
      }
      return Promise.resolve(NF());
    }

    /* ---------- install the fetch patch (before the app boots) ---------- */
    var realFetch = window.fetch ? window.fetch.bind(window) : null;
    window.fetch = function (input, init) {
      var u;
      try { u = new URL(typeof input === "string" ? input : ((input && input.url) || ""), location.href); } catch (e) { u = null; }
      if (!u || !handles(u.pathname)) return realFetch ? realFetch(input, init) : Promise.reject(new Error("fetch unavailable"));
      return ready.then(function () { return route(u, init || {}); }).catch(function () { return NF(); });
    };

    /* ---------- sendBeacon (leave events) ---------- */
    if (navigator.sendBeacon) {
      var origBeacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = function (url, data) {
        try {
          if (typeof url === "string" && /\/api\/db\/events/.test(url)) {
            (data && data.text ? data.text() : Promise.resolve(typeof data === "string" ? data : "")).then(function (t) {
              var row; try { row = JSON.parse(t); } catch (e) { return; }
              ready.then(function () {
                mutateTable("events", function (arr) { insertInto(arr, "events", row); }).then(function () {
                  emitChange("events", "INSERT");
                });
              });
            }).catch(function () {});
            return true;
          }
        } catch (e) {}
        return origBeacon(url, data);
      };
    }

    /* ---------- serve /files/... to elements that load URLs directly ----------
       The background video and images imported from a server backup point at
       /files/... — rewrite those to blob: URLs out of the local store. */
    var urlDone = {}, urlPending = new Set();
    function fileURL(path) {
      if (urlDone[path] !== undefined) return Promise.resolve(urlDone[path]);
      if (urlPending.has(path)) return Promise.resolve(null);
      urlPending.add(path);
      return idbGet("files", decodeURIComponent(path.slice(7))).then(function (rec) {
        urlPending.delete(path);
        urlDone[path] = (rec && rec.blob) ? URL.createObjectURL(rec.blob) : null;
        return urlDone[path];
      }).catch(function () { urlPending.delete(path); urlDone[path] = null; return null; });
    }
    function swapSrc(el) {
      if (!el || !el.getAttribute) return;
      var v = el.getAttribute("src");
      if (typeof v !== "string" || v.indexOf("/files/") !== 0) return;
      fileURL(v).then(function (bu) {
        if (bu) {
          el.setAttribute("src", bu);
          var par = el.closest && el.closest("video");
          if (par) { try { par.load(); } catch (e) {} }
        }
      });
    }
    try {
      var mo = new MutationObserver(function (muts) {
        for (var i = 0; i < muts.length; i++) {
          var m = muts[i];
          if (m.type === "attributes") { swapSrc(m.target); continue; }
          for (var j = 0; j < m.addedNodes.length; j++) {
            var n = m.addedNodes[j];
            if (!n || n.nodeType !== 1) continue;
            if (n.getAttribute && typeof n.getAttribute("src") === "string") swapSrc(n);
            if (n.querySelectorAll) {
              var list = n.querySelectorAll("[src]");
              for (var k = 0; k < list.length; k++) swapSrc(list[k]);
            }
          }
        }
      });
      mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
    } catch (e) {}
    var imgSrcDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
    if (imgSrcDesc && imgSrcDesc.set) {
      try {
        Object.defineProperty(HTMLImageElement.prototype, "src", {
          configurable: true, enumerable: imgSrcDesc.enumerable,
          get: function () { return imgSrcDesc.get.call(this); },
          set: function (v) {
            if (typeof v === "string" && v.indexOf("/files/") === 0) {
              var self = this;
              fileURL(v).then(function (bu) { imgSrcDesc.set.call(self, bu || v); });
              return;
            }
            imgSrcDesc.set.call(this, v);
          },
        });
      } catch (e) {}
    }

    /* ---------- activate virtual mode for the outer shim ---------- */
    VIRTUAL = true;
    vSend = bcastSend;
  })();
})();
