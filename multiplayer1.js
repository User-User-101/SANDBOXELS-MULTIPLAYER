// Sandboxels Multiplayer v2 (prototype)
// - "Play Online" auto-joins a room. The room name maps to a fixed PeerJS ID:
//   the first player to claim it becomes the host, everyone else joins as a guest.
// - If the host leaves, a remaining player automatically takes over as host.
// - Host-authoritative: the host simulates, guests draw and see the host's world.
// - Profile (name) is stored in localStorage. It is NOT a verified account.

(function () {
  const PEER_SRC = "https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js";
  const ID_PREFIX = "sbx-mp-v1-";
  const SYNC_MS = 150;
  const KEYFRAME_MS = 5000;

  // ---------- state ----------
  let peer = null;
  let role = null;            // null | "host" | "guest"
  let conns = [];
  let last = new Map();       // host: last state broadcast
  let mirror = new Map();     // guest: last state received from host
  let timers = [];
  let busy = false;           // a connection attempt is in progress
  let wantOnline = false;     // user intent; drives auto-reconnect / host takeover
  let currentRoom = "public";

  const store = {
    get(k, d) { try { const v = localStorage.getItem("sbxmp_" + k); return v === null ? d : v; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem("sbxmp_" + k, v); } catch (e) {} },
  };
  let myName = store.get("name", "Player" + Math.floor(100 + Math.random() * 900));

  const key = (x, y) => x * 4096 + y;
  const unkey = (k) => [k >> 12, k & 4095];
  const cleanRoom = (r) => (r || "public").toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 32) || "public";

  // ---------- UI ----------
  let dotEl, statusEl, nameInput, roomInput, mainBtn, autoBox, playersEl, bodyEl, titleEl;

  function el(tag, css, text) {
    const e = document.createElement(tag);
    if (css) e.style.cssText = css;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function setState(state, msg) {
    const colors = { offline: "#ff5555", connecting: "#ffbb33", online: "#44ee77" };
    dotEl.style.background = colors[state];
    dotEl.style.boxShadow = "0 0 8px " + colors[state];
    statusEl.textContent = msg;
    if (state === "offline") {
      mainBtn.textContent = "\u25B6 PLAY ONLINE";
      mainBtn.style.background = "linear-gradient(#3fdc6a,#1fa84a)";
      mainBtn.style.animation = "sbxmpPulse 1.6s infinite";
      playersEl.textContent = "";
    } else {
      mainBtn.textContent = state === "connecting" ? "\u2716 Cancel" : "\u2716 Leave";
      mainBtn.style.background = "linear-gradient(#ee5555,#b52a2a)";
      mainBtn.style.animation = "none";
    }
    console.log("[multiplayer]", state, msg);
  }

  function updatePlayers(list) {
    playersEl.textContent = "";
    list.forEach((n, i) => {
      playersEl.appendChild(el("div", "padding:2px 0;", (i === 0 ? "\uD83D\uDC51 " : "\uD83D\uDC64 ") + n));
    });
    titleEl.textContent = "\uD83C\uDF10 MULTIPLAYER" + (list.length ? "  (" + list.length + " online)" : "");
  }

  function buildUI() {
    const style = document.createElement("style");
    style.textContent =
      "@keyframes sbxmpPulse{0%{box-shadow:0 0 0 0 rgba(63,220,106,.8)}70%{box-shadow:0 0 0 14px rgba(63,220,106,0)}100%{box-shadow:0 0 0 0 rgba(63,220,106,0)}}" +
      "#sbxmp input{width:100%;box-sizing:border-box;padding:6px;border-radius:4px;border:1px solid #556;background:#111827;color:#fff;font-size:14px;}" +
      "#sbxmp label{font-size:11px;color:#9fb3c8;text-transform:uppercase;letter-spacing:.5px;}";
    document.head.appendChild(style);

    const box = el("div",
      "position:fixed;left:12px;bottom:12px;z-index:99999;width:270px;background:#0f1724;color:#fff;" +
      "font:14px sans-serif;border:2px solid #38bdf8;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.6);overflow:hidden;");
    box.id = "sbxmp";

    const header = el("div",
      "display:flex;align-items:center;gap:8px;padding:10px 12px;cursor:pointer;" +
      "background:linear-gradient(90deg,#0ea5e9,#6366f1);font-weight:bold;font-size:15px;");
    dotEl = el("span", "width:12px;height:12px;border-radius:50%;display:inline-block;flex:none;border:2px solid #fff;");
    titleEl = el("span", "flex:1;", "\uD83C\uDF10 MULTIPLAYER");
    const arrow = el("span", "", "\u25BE");
    header.append(dotEl, titleEl, arrow);
    header.onclick = () => {
      const hidden = bodyEl.style.display === "none";
      bodyEl.style.display = hidden ? "flex" : "none";
      arrow.textContent = hidden ? "\u25BE" : "\u25B8";
    };

    bodyEl = el("div", "display:flex;flex-direction:column;gap:8px;padding:12px;");
    statusEl = el("div", "font-size:13px;color:#cde;min-height:16px;", "Not connected");

    const nameLabel = el("label", "", "Your name");
    nameInput = el("input");
    nameInput.value = myName;
    nameInput.maxLength = 16;
    nameInput.onchange = () => {
      myName = nameInput.value.trim().slice(0, 16) || myName;
      nameInput.value = myName;
      store.set("name", myName);
    };

    const roomLabel = el("label", "", "Room (share the name with friends)");
    roomInput = el("input");
    roomInput.value = store.get("room", "public");
    roomInput.maxLength = 32;
    roomInput.onchange = () => store.set("room", cleanRoom(roomInput.value));

    mainBtn = el("button",
      "padding:12px;font-size:16px;font-weight:bold;color:#fff;border:none;border-radius:8px;cursor:pointer;");
    mainBtn.onclick = () => {
      if (wantOnline) return leave();
      nameInput.onchange();
      const room = cleanRoom(roomInput.value);
      roomInput.value = room;
      store.set("room", room);
      wantOnline = true;
      joinRoom(room);
    };

    const autoWrap = el("label", "display:flex;gap:6px;align-items:center;text-transform:none;font-size:12px;");
    autoBox = el("input");
    autoBox.type = "checkbox";
    autoBox.style.width = "auto";
    autoBox.checked = store.get("auto", "0") === "1";
    autoBox.onchange = () => store.set("auto", autoBox.checked ? "1" : "0");
    autoWrap.append(autoBox, document.createTextNode("Auto-join this room on startup"));

    playersEl = el("div", "font-size:13px;max-height:120px;overflow:auto;");

    bodyEl.append(statusEl, nameLabel, nameInput, roomLabel, roomInput, mainBtn, autoWrap, playersEl);
    box.append(header, bodyEl);
    document.body.appendChild(box);
    setState("offline", "Not connected");
  }

  // ---------- world helpers ----------
  function setCell(x, y, name, temp) {
    if (!pixelMap[x] || y < 0 || y >= height) return;
    const p = pixelMap[x][y];
    if (name === null) {
      if (p) deletePixel(x, y);
      return;
    }
    if (!elements[name]) return;
    if (p) {
      if (p.element === name) { p.temp = temp; return; }
      deletePixel(x, y);
    }
    createPixel(name, x, y);
    const np = pixelMap[x] && pixelMap[x][y];
    if (np) np.temp = temp;
  }

  function encode(cells) {
    const names = [], idx = {}, flat = [];
    for (const [x, y, name, temp] of cells) {
      let i = -1;
      if (name !== null) {
        if (idx[name] === undefined) { idx[name] = names.length; names.push(name); }
        i = idx[name];
      }
      flat.push(x, y, i, temp);
    }
    return { n: names, c: flat };
  }

  function decode(msg) {
    const cells = [];
    for (let i = 0; i < msg.c.length; i += 4) {
      const ni = msg.c[i + 2];
      cells.push([msg.c[i], msg.c[i + 1], ni < 0 ? null : msg.n[ni], msg.c[i + 3]]);
    }
    return cells;
  }

  // ---------- connection flow ----------
  function loadPeerJS(cb) {
    if (window.Peer) return cb();
    const s = document.createElement("script");
    s.src = PEER_SRC;
    s.onload = cb;
    s.onerror = () => fail("Could not load networking library");
    document.head.appendChild(s);
  }

  function joinRoom(room) {
    if (busy || role) return;
    busy = true;
    currentRoom = room;
    setState("connecting", "Connecting to room \u201C" + room + "\u201D...");
    loadPeerJS(() => tryHost(room, 0));
  }

  // Step 1: try to claim the room's well-known ID. If we get it, we are the host.
  function tryHost(room, attempt) {
    if (!wantOnline) return;
    const p = new Peer(ID_PREFIX + room);
    peer = p;
    let opened = false;
    p.on("open", () => { opened = true; becomeHost(p); });
    p.on("error", (e) => {
      if (peer !== p) return;
      if (e.type === "unavailable-id" && !opened) {
        p.destroy();
        peer = null;
        tryGuest(room, attempt); // someone already hosts it
      } else if (opened) {
        console.warn("[multiplayer] host error", e.type);
      } else {
        fail("Connection error: " + e.type);
      }
    });
  }

  // Step 2: the room already has a host, so connect to it as a guest.
  function tryGuest(room, attempt) {
    if (!wantOnline) return;
    const p = new Peer();
    peer = p;
    let opened = false;
    const timeout = setTimeout(() => {
      if (!opened && peer === p) fail("Could not reach the host");
    }, 12000);

    p.on("open", () => {
      const conn = p.connect(ID_PREFIX + room, { reliable: true });
      conn.on("open", () => {
        opened = true;
        clearTimeout(timeout);
        becomeGuest(conn);
      });
      conn.on("data", onGuestData);
      conn.on("close", () => {
        if (role !== "guest") return;
        // Host left: free everything, then race to become the new host.
        cleanup();
        if (wantOnline) {
          setState("connecting", "Host left. Taking over...");
          setTimeout(() => joinRoom(currentRoom), 400 + Math.random() * 1200);
        } else {
          setState("offline", "Not connected");
        }
      });
    });
    p.on("error", (e) => {
      if (peer !== p) return;
      clearTimeout(timeout);
      if (e.type === "peer-unavailable" && !opened) {
        // Host vanished between the two steps. Try to claim the room again.
        p.destroy();
        peer = null;
        if (attempt < 3) setTimeout(() => tryHost(room, attempt + 1), 300 + Math.random() * 700);
        else fail("Could not find or create the room");
      } else if (!opened) {
        fail("Connection error: " + e.type);
      }
    });
  }

  function fail(msg) {
    wantOnline = false;
    cleanup();
    setState("offline", msg);
  }

  function leave() {
    wantOnline = false;
    cleanup();
    setState("offline", "Not connected");
  }

  function cleanup() {
    const wasGuest = role === "guest";
    role = null;
    busy = false;
    timers.forEach(clearInterval);
    timers = [];
    const cs = conns;
    conns = [];
    cs.forEach((c) => { try { c.close(); } catch (e) {} });
    if (peer) { try { peer.destroy(); } catch (e) {} peer = null; }
    if (wasGuest) paused = false;
    last = new Map();
    mirror = new Map();
  }

  // ---------- host ----------
  function hostState() {
    const m = new Map();
    for (const p of currentPixels) {
      if (p.del) continue;
      m.set(key(p.x, p.y), p.element + "|" + Math.round(p.temp));
    }
    return m;
  }

  function broadcast(msg) {
    for (const c of conns) if (c.open) c.send(msg);
  }

  function hostPlayers() {
    return [myName, ...conns.map((c) => c.playerName || "Guest")];
  }

  function broadcastPlayers() {
    const list = hostPlayers();
    updatePlayers(list);
    broadcast({ t: "p", list });
  }

  function hostDelta() {
    if (conns.length === 0) return;
    const cur = hostState();
    const cells = [];
    for (const [k, v] of cur) {
      if (last.get(k) !== v) {
        const [x, y] = unkey(k);
        const [name, t] = v.split("|");
        cells.push([x, y, name, +t]);
      }
    }
    for (const k of last.keys()) {
      if (!cur.has(k)) { const [x, y] = unkey(k); cells.push([x, y, null, 0]); }
    }
    last = cur;
    if (cells.length) broadcast({ t: "d", ...encode(cells) });
  }

  function hostKeyframe(target) {
    const cur = hostState();
    const cells = [];
    for (const [k, v] of cur) {
      const [x, y] = unkey(k);
      const [name, t] = v.split("|");
      cells.push([x, y, name, +t]);
    }
    last = cur;
    const msg = { t: "f", w: width, h: height, ...encode(cells) };
    if (target) target.send(msg); else broadcast(msg);
  }

  function becomeHost(p) {
    role = "host";
    busy = false;
    setState("online", "Hosting room \u201C" + currentRoom + "\u201D");
    updatePlayers(hostPlayers());
    timers.push(setInterval(hostDelta, SYNC_MS));
    timers.push(setInterval(() => hostKeyframe(), KEYFRAME_MS));

    p.on("connection", (conn) => {
      conn.on("open", () => {
        conns.push(conn);
        hostKeyframe(conn);
        broadcastPlayers();
      });
      conn.on("data", (msg) => {
        if (msg.t === "hello") {
          conn.playerName = String(msg.name || "Guest").slice(0, 16);
          broadcastPlayers();
        } else if (msg.t === "e") {
          for (const [x, y, name, t] of decode(msg)) setCell(x, y, name, t);
        }
      });
      conn.on("close", () => {
        conns = conns.filter((c) => c !== conn);
        if (role === "host") broadcastPlayers();
      });
    });
  }

  // ---------- guest ----------
  function becomeGuest(conn) {
    role = "guest";
    busy = false;
    conns = [conn];
    paused = true; // the host's simulation is the only one that runs
    setState("online", "Connected to room \u201C" + currentRoom + "\u201D");
    conn.send({ t: "hello", name: myName });
    timers.push(setInterval(() => { paused = true; }, 250));
    timers.push(setInterval(guestScan, SYNC_MS));
  }

  function onGuestData(msg) {
    if (role !== "guest") return;
    if (msg.t === "f") {
      if (msg.w !== width || msg.h !== height)
        statusEl.textContent = "Warning: grid size differs from host (" + msg.w + "x" + msg.h + ")";
      guestApply(decode(msg), true);
    } else if (msg.t === "d") {
      guestApply(decode(msg), false);
    } else if (msg.t === "p") {
      updatePlayers(msg.list);
    }
  }

  function guestApply(cells, full) {
    const seen = full ? new Set() : null;
    for (const [x, y, name, t] of cells) {
      setCell(x, y, name, t);
      const k = key(x, y);
      if (name === null) mirror.delete(k);
      else { mirror.set(k, name); if (full) seen.add(k); }
    }
    if (full) {
      for (const k of [...mirror.keys()]) {
        if (!seen.has(k)) mirror.delete(k);
      }
      for (const p of [...currentPixels]) {
        if (!seen.has(key(p.x, p.y))) setCell(p.x, p.y, null, 0);
      }
    }
  }

  // Anything in the local world that differs from the host mirror is a player edit.
  function guestScan() {
    if (!conns[0] || !conns[0].open) return;
    const cur = new Map();
    const edits = [];
    for (const p of currentPixels) {
      if (p.del) continue;
      const k = key(p.x, p.y);
      cur.set(k, p.element);
      if (mirror.get(k) !== p.element) edits.push([p.x, p.y, p.element, Math.round(p.temp)]);
    }
    for (const k of mirror.keys()) {
      if (!cur.has(k)) { const [x, y] = unkey(k); edits.push([x, y, null, 0]); }
    }
    if (edits.length) {
      conns[0].send({ t: "e", ...encode(edits) });
      mirror = cur;
    }
  }

  // ---------- start ----------
  runAfterLoad(() => {
    buildUI();
    if (store.get("auto", "0") === "1") {
      wantOnline = true;
      joinRoom(cleanRoom(roomInput.value));
    }
  });
})();
