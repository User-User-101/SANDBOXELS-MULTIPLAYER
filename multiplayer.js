// Sandboxels Multiplayer (prototype)
// Host-authoritative: the host runs the simulation, guests draw and see the host's world.
// Networking: WebRTC via PeerJS (public PeerJS broker is used only for the handshake).

(function () {
  const PEER_SRC = "https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js";
  const SYNC_MS = 150;      // delta sync / edit-scan interval
  const KEYFRAME_MS = 5000; // host sends a full snapshot this often to heal drift

  let peer = null;
  let role = null;          // null | "host" | "guest"
  let conns = [];           // host: all guest connections; guest: [hostConn]
  let last = new Map();     // host: last state sent to guests (key -> "element|temp")
  let mirror = new Map();   // guest: last state received from host (key -> element)
  let timers = [];

  const key = (x, y) => x * 4096 + y;
  const unkey = (k) => [k >> 12, k & 4095];

  // ---------- UI ----------
  let statusEl, hostBtn, joinBtn, leaveBtn, idInput;

  function setStatus(msg) {
    if (statusEl) statusEl.textContent = msg;
    console.log("[multiplayer]", msg);
  }

  function buildUI() {
    const box = document.createElement("div");
    box.style.cssText =
      "position:fixed;left:8px;bottom:8px;z-index:9999;background:rgba(20,20,20,.9);" +
      "color:#fff;font:12px sans-serif;padding:8px;border-radius:6px;max-width:240px;" +
      "display:flex;flex-direction:column;gap:6px;";
    const title = document.createElement("b");
    title.textContent = "Multiplayer";
    statusEl = document.createElement("div");
    statusEl.textContent = "Not connected";
    hostBtn = document.createElement("button");
    hostBtn.textContent = "Host a game";
    hostBtn.onclick = startHost;
    idInput = document.createElement("input");
    idInput.placeholder = "Host code";
    joinBtn = document.createElement("button");
    joinBtn.textContent = "Join";
    joinBtn.onclick = () => startGuest(idInput.value.trim());
    leaveBtn = document.createElement("button");
    leaveBtn.textContent = "Disconnect";
    leaveBtn.onclick = disconnect;
    [title, statusEl, hostBtn, idInput, joinBtn, leaveBtn].forEach((e) => box.appendChild(e));
    document.body.appendChild(box);
  }

  // ---------- world helpers ----------
  function setCell(x, y, name, temp) {
    if (!pixelMap[x] || y < 0 || y >= height) return;
    const p = pixelMap[x][y];
    if (name === null) {
      if (p) deletePixel(x, y);
      return;
    }
    if (!elements[name]) return; // unknown element (other mods differ)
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

  function startHost() {
    if (role) return setStatus("Already " + role);
    loadPeerJS(() => {
      peer = new Peer();
      peer.on("open", (id) => {
        role = "host";
        setStatus("Hosting. Code: " + id);
        try { navigator.clipboard.writeText(id); } catch (e) {}
        timers.push(setInterval(hostDelta, SYNC_MS));
        timers.push(setInterval(() => hostKeyframe(), KEYFRAME_MS));
      });
      peer.on("connection", (conn) => {
        conn.on("open", () => {
          conns.push(conn);
          setStatus("Hosting. Players: " + conns.length);
          hostKeyframe(conn);
        });
        conn.on("data", (msg) => {
          if (msg.t === "e") for (const [x, y, name, t] of decode(msg)) setCell(x, y, name, t);
        });
        conn.on("close", () => {
          conns = conns.filter((c) => c !== conn);
          setStatus("Hosting. Players: " + conns.length);
        });
      });
      peer.on("error", (e) => setStatus("Error: " + e.type));
    });
  }

  // ---------- guest ----------
  function guestApply(cells, full) {
    const seen = full ? new Set() : null;
    for (const [x, y, name, t] of cells) {
      setCell(x, y, name, t);
      const k = key(x, y);
      if (name === null) mirror.delete(k); else { mirror.set(k, name); if (full) seen.add(k); }
    }
    if (full) {
      for (const k of [...mirror.keys()]) {
        if (!seen.has(k)) { const [x, y] = unkey(k); setCell(x, y, null, 0); mirror.delete(k); }
      }
      // also remove local strays the host doesn't have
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
      mirror = cur; // assume accepted; host echo is idempotent
    }
  }

  function startGuest(hostId) {
    if (role) return setStatus("Already " + role);
    if (!hostId) return setStatus("Enter a host code first");
    loadPeerJS(() => {
      peer = new Peer();
      peer.on("open", () => {
        const conn = peer.connect(hostId, { reliable: true });
        conn.on("open", () => {
          role = "guest";
          conns = [conn];
          paused = true; // local simulation is disabled; the host's world is authoritative
          setStatus("Connected to host");
          timers.push(setInterval(() => { paused = true; }, 250));
          timers.push(setInterval(guestScan, SYNC_MS));
        });
        conn.on("data", (msg) => {
          if (msg.t === "f") {
            if (msg.w !== width || msg.h !== height)
              setStatus("Warning: grid size differs from host (" + msg.w + "x" + msg.h + ")");
            guestApply(decode(msg), true);
          } else if (msg.t === "d") {
            guestApply(decode(msg), false);
          }
        });
        conn.on("close", () => { setStatus("Host disconnected"); disconnect(true); });
      });
      peer.on("error", (e) => setStatus("Error: " + e.type));
    });
  }

  // ---------- shared ----------
  function disconnect(silent) {
    timers.forEach(clearInterval);
    timers = [];
    conns.forEach((c) => { try { c.close(); } catch (e) {} });
    conns = [];
    if (peer) { try { peer.destroy(); } catch (e) {} peer = null; }
    if (role === "guest") paused = false;
    role = null;
    last = new Map();
    mirror = new Map();
    if (!silent) setStatus("Not connected");
  }

  function loadPeerJS(cb) {
    if (window.Peer) return cb();
    setStatus("Loading networking library...");
    const s = document.createElement("script");
    s.src = PEER_SRC;
    s.onload = cb;
    s.onerror = () => setStatus("Failed to load PeerJS");
    document.head.appendChild(s);
  }

  runAfterLoad(buildUI);
})();
