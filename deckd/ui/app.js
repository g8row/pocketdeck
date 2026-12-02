// PocketDeck Studio — vanilla JS built on g8row/design.
// Talks to deckd's localhost /api + live SSE /api/events with the page's session token.
const TOKEN = document.querySelector('meta[name="deck-token"]').content;
const $ = (id) => document.getElementById(id);
const toast = (msg, tone = "") => (window.g8row?.toast ? window.g8row.toast(msg, tone) : null);

const api = async (path, opts = {}) => {
  const r = await fetch(`/api${path}`, {
    ...opts,
    headers: { "x-deck-token": TOKEN, "content-type": "application/json", ...(opts.headers || {}) },
  });
  if (!r.ok && r.headers.get("content-type")?.includes("json")) throw new Error((await r.json()).error || r.statusText);
  if (!r.ok) throw new Error(r.statusText);
  return r;
};

const TILE_HEX = {
  blue: "#a8c7fa",
  violet: "#d0bcff",
  emerald: "#9ee6c3",
  amber: "#ffd27a",
  rose: "#ffb4a8",
  latte: "#f2c9a0",
  zinc: "#a1a1aa",
};
const ACCENT_TOKEN = {
  "#a8c7fa": "blue",
  "#d0bcff": "violet",
  "#9ee6c3": "emerald",
  "#ffd27a": "amber",
  "#ffb4a8": "rose",
  "#f2c9a0": "latte",
  "#ededed": "zinc",
};
const VALUE = {
  shell: ["command (runs in /bin/sh)", "cmd", "notify-send hello"],
  app: ["application name", "name", "Safari"],
  url: ["url", "url", "https://g8row.xyz"],
  applescript: ["applescript source", "script", 'display notification "hi"'],
  shortcut: ["shortcut name", "name", "Desk lights"],
};

let meta, cfg, saved, sel = -1;
let live = {};
let statusSnap = null;
let iconSlot = "icon";
let dragTileIdx = -1;

const dirty = () => JSON.stringify(cfg) !== saved;
function touch() {
  $("save").disabled = !dirty();
  $("saved").textContent = dirty() ? "unsaved changes — press save + push to sync the tablet" : "";
  render();
}

function applyAccentToDoc(hex) {
  const name = ACCENT_TOKEN[hex.toLowerCase()];
  if (name) {
    document.documentElement.dataset.accent = name;
    document.documentElement.style.removeProperty("--g-accent");
  } else {
    document.documentElement.style.setProperty("--g-accent", hex);
  }
}

// ---- quick host controls & live status --------------------------------------
function renderStatus(s) {
  statusSnap = s;
  if (!s) return;
  $("host-eyebrow").textContent = `pocketdeck · ${(s.host || "deckd").toLowerCase()}`;
  const chip = $("tabchip");
  const dot = $("tabdot");
  if (s.paused) {
    chip.className = "g-chip -warn";
    dot.className = "g-dot -warn -round";
    $("tabstate").textContent = "paused";
  } else if (s.tablet) {
    chip.className = "g-chip -ok";
    dot.className = "g-dot -ok -round -pulse";
    $("tabstate").textContent = `tablet connected${s.via ? ` (${s.via})` : ""}`;
  } else {
    chip.className = "g-chip";
    dot.className = "g-dot -round";
    $("tabstate").textContent = "tablet offline";
  }

  $("pause-lbl").textContent = s.paused ? "resume" : "pause";
  $("tab-via-label").textContent = s.paused ? "paused" : s.tablet ? (s.via || "connected") : "offline";
  $("spec-link").textContent = s.paused ? "paused by user" : s.tablet ? `connected via ${s.via || "loopback"}` : "waiting for usb / ssh / adb";
  const cl = s.agents || s.claude || { total: 0, waiting: 0, pending: 0 };
  const hostNote = cl.hosts && cl.hosts.length > 1 ? ` · ${cl.hosts.length} hosts` : "";
  $("spec-claude").textContent = cl.waiting
    ? `${cl.total} active · ${cl.waiting} waiting${hostNote}`
    : `${cl.total} active session${cl.total === 1 ? "" : "s"}${hostNote}`;
  $("spec-host").textContent = s.sys ? `${s.host} · cpu ${s.sys.cpu}% · ram ${s.sys.mem}%` : s.host || "—";
  const bat = s.tabletInfo?.battery;
  $("spec-bat").textContent = typeof bat === "number" ? `${bat}%${s.tabletInfo?.charging ? " ↑" : ""}` : "—";

  // Quick pane jumps
  const jp = $("quick-panes");
  jp.innerHTML = "";
  (s.panes || cfg?.panes || []).forEach((p) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "g-btn -sm -ghost";
    b.textContent = p;
    b.title = `show ${p} on tablet`;
    b.onclick = () => api("/nav", { method: "POST", body: JSON.stringify({ pane: p }) }).then(() => toast(`showing ${p}`, "ok"));
    jp.appendChild(b);
  });

  renderQuickControls(s);
}

function renderQuickControls(s) {
  const box = $("quick-controls");
  box.innerHTML = "";
  const c = s.controls || {};
  const f = s.focus || {};
  const defs = [
    { id: "mic.toggle", icon: "i-mic", label: "mic", sub: c.micMuted ? "muted" : "live", on: !!c.micMuted, accent: "rose", show: true },
    { id: "vol.mute", icon: "i-volume", label: "audio", sub: c.muted ? "muted" : typeof c.out === "number" ? `${c.out}%` : "on", on: !!c.muted, accent: "blue", show: true },
    { id: "caffeine.toggle", icon: "i-cup", label: "caffeine", sub: c.caffeine ? "awake" : "off", on: !!c.caffeine, accent: "latte", show: c.caffeine !== null && c.caffeine !== undefined },
    { id: "dnd.toggle", icon: "i-moon", label: s.platform === "darwin" ? "focus" : "dnd", sub: c.dnd ? "quiet" : "off", on: !!c.dnd, accent: "violet", show: c.dnd !== null && c.dnd !== undefined },
    { id: "nightlight.toggle", icon: "i-sun", label: s.platform === "darwin" ? "night shift" : "night light", sub: c.nightLight ? "warm" : "off", on: !!c.nightLight, accent: "amber", show: c.nightLight !== null && c.nightLight !== undefined },
    { id: "claude.approvals.toggle", icon: "i-spark", label: "approvals", sub: s.approvals ? "tablet" : "local", on: !!s.approvals, accent: "emerald", show: true },
    { id: "focus.toggle", icon: "i-timer", label: "focus", sub: f.left || "25:00", on: f.mode === "running", accent: "blue", show: true },
    { id: "screenshot", icon: "i-display", label: "screenshot", sub: "", on: false, show: true },
    { id: "lock", icon: "i-lock", label: "lock", sub: "", on: false, show: true },
    { id: "display.sleep", icon: "i-power", label: "sleep display", sub: "", on: false, show: true },
  ];

  for (const d of defs) {
    if (!d.show) continue;
    const b = document.createElement("button");
    b.type = "button";
    b.className = `g-btn -sm ctrl-btn${d.on ? " -tonal" : ""}`;
    if (d.accent) b.dataset.accent = d.accent;
    b.setAttribute("aria-pressed", String(d.on));
    b.innerHTML = `<svg class="g-icon"><use href="#${d.icon}"/></svg><span>${d.label}</span>${d.sub ? `<span class="ctrl-sub">${d.sub}</span>` : ""}`;
    b.onclick = async () => {
      try {
        await api("/control", { method: "POST", body: JSON.stringify({ id: d.id }) });
        if (d.id === "claude.approvals.toggle") {
          const r = await (await api("/config")).json();
          cfg = r.config;
          saved = JSON.stringify(cfg);
          renderLook();
        }
      } catch (e) {
        toast(`control failed: ${e.message}`, "bad");
      }
    };
    box.appendChild(b);
  }
}

$("btn-reconnect").onclick = async () => {
  try {
    await api("/transport/reconnect", { method: "POST" });
    toast("reconnecting tablet…", "ok");
  } catch (e) {
    toast(e.message, "bad");
  }
};

$("btn-pause").onclick = async () => {
  const endpoint = statusSnap?.paused ? "/daemon/resume" : "/daemon/pause";
  try {
    const r = await (await api(endpoint, { method: "POST" })).json();
    toast(r.paused ? "deckd paused" : "deckd resumed", r.paused ? "warn" : "ok");
  } catch (e) {
    toast(e.message, "bad");
  }
};

// ---- panes ------------------------------------------------------------------
function renderPanes() {
  const all = [...cfg.panes, ...Object.keys(meta.panes).filter((p) => !cfg.panes.includes(p))];
  $("strip").style.setProperty("--n", String(cfg.panes.length));
  $("strip").innerHTML = cfg.panes.map((p) => `<span>${p}</span>`).join("");
  $("pane-count").textContent = `drag to reorder · ${cfg.panes.length} of ${Object.keys(meta.panes).length} shown`;

  const ul = $("panelist");
  ul.innerHTML = "";
  all.forEach((p) => {
    const on = cfg.panes.includes(p);
    const li = document.createElement("li");
    li.className = on ? "" : "is-off";
    li.draggable = on;
    li.dataset.pane = p;
    li.innerHTML = `
      <span class="g-list-grip" aria-hidden="true">⠿</span>
      <span class="g-list-name">${p}</span>
      <span class="g-list-desc">${meta.panes[p]}</span>
      <div class="pane-actions">
        <button class="g-btn -sm -ghost" type="button" data-a="up" aria-label="move up" ${on ? "" : "disabled"}>↑</button>
        <button class="g-btn -sm -ghost" type="button" data-a="down" aria-label="move down" ${on ? "" : "disabled"}>↓</button>
        <button class="g-btn -sm -ghost" type="button" data-a="show" ${on ? "" : "disabled"}>show</button>
        <label class="g-switch"><input type="checkbox" role="switch" ${on ? "checked" : ""} aria-label="toggle ${p}"></label>
      </div>`;
    li.querySelector("input").onchange = (e) => {
      if (e.target.checked) cfg.panes.push(p);
      else if (cfg.panes.length > 1) cfg.panes = cfg.panes.filter((x) => x !== p);
      else { e.target.checked = true; toast("keep at least one pane", "warn"); return; }
      touch();
    };
    li.querySelectorAll("button").forEach((b) => (b.onclick = () => paneBtn(p, b.dataset.a)));
    li.ondragstart = (e) => { e.dataTransfer.setData("text/plain", p); li.classList.add("is-drag"); };
    li.ondragend = () => li.classList.remove("is-drag");
    li.ondragover = (e) => { if (on) e.preventDefault(); };
    li.ondrop = (e) => {
      e.preventDefault();
      const from = cfg.panes.indexOf(e.dataTransfer.getData("text/plain"));
      const to = cfg.panes.indexOf(p);
      if (from < 0 || to < 0 || from === to) return;
      const [x] = cfg.panes.splice(from, 1);
      cfg.panes.splice(to, 0, x);
      touch();
    };
    ul.appendChild(li);
  });
}

function paneBtn(p, a) {
  const i = cfg.panes.indexOf(p);
  if (a === "show") return api("/nav", { method: "POST", body: JSON.stringify({ pane: p }) }).then(() => toast(`showing ${p}`, "ok"));
  if (i < 0) return;
  const j = a === "up" ? i - 1 : i + 1;
  if (j < 0 || j >= cfg.panes.length) return;
  [cfg.panes[i], cfg.panes[j]] = [cfg.panes[j], cfg.panes[i]];
  touch();
}

// ---- deck grid preview & editor ---------------------------------------------
const describe = (a) =>
  a.type === "builtin" ? meta.builtins[a.id] || a.id : a.type === "shell" ? `$ ${a.cmd}` : a.type === "url" ? a.url : a.type === "app" ? `open ${a.name}` : a.type === "shortcut" ? `shortcut ${a.name}` : "applescript";

function pack(tiles) {
  const items = [];
  tiles.forEach((t, i) => {
    const last = items[items.length - 1];
    if (t.group && last && tiles[last.idx[0]].group === t.group) last.idx.push(i);
    else items.push({ idx: [i], w: Math.min(4, t.w || 1), h: Math.min(3, t.h || 1) });
  });
  const used = [0, 1, 2].map(() => [false, false, false, false]);
  const fits = (c, r, w, h) => {
    if (c + w > 4 || r + h > 3) return false;
    for (let y = r; y < r + h; y++) for (let x = c; x < c + w; x++) if (used[y][x]) return false;
    return true;
  };
  for (const it of items) {
    for (const [w, h] of [[it.w, it.h], [1, 1]]) {
      const i = [...Array(12).keys()].find((k) => fits(k % 4, Math.floor(k / 4), w, h));
      if (i === undefined) continue;
      Object.assign(it, { col: i % 4, row: Math.floor(i / 4), w, h });
      for (let y = it.row; y < it.row + h; y++) for (let x = it.col; x < it.col + w; x++) used[y][x] = true;
      break;
    }
  }
  return items;
}

const PW = 512, PH = 271;
function boxes(items, pad = 10, gap = 8, railW = 66) {
  const placed = items.filter((it) => it.col !== undefined);
  const rails = [0, 1, 2, 3].map((c) => {
    const inCol = placed.filter((it) => it.col <= c && c < it.col + it.w);
    return inCol.length === 1 && inCol[0].w === 1 && inCol[0].h === 3 && inCol[0].idx.length > 1;
  });
  const free = PW - 2 * pad - gap * 3 - rails.filter(Boolean).length * railW;
  const cw = rails.map((r) => (r ? railW : free / rails.filter((x) => !x).length));
  const cx = cw.map((_, c) => pad + cw.slice(0, c).reduce((a, b) => a + b, 0) + gap * c);
  const rh = (PH - 2 * pad - gap * 2) / 3;
  const ry = (r) => pad + r * (rh + gap);
  for (const it of placed) {
    const x = cx[it.col], y = ry(it.row);
    it.box = { x, y, w: cx[it.col + it.w - 1] + cw[it.col + it.w - 1] - x, h: ry(it.row + it.h - 1) + rh - y };
  }
}

async function pullLive() {
  try {
    const st = await (await api("/state")).json();
    live = Object.fromEntries((st.deck?.tiles || []).map((t) => [t.id, t]));
    live.__focus = st.focus;
  } catch {}
}

const iconImg = (name, ink, big) => {
  const i = document.createElement("img");
  i.className = `ico${big ? " big" : ""}`;
  i.alt = "";
  i.src = `/icons/${name || "dot"}-${big ? 48 : 32}${ink ? "d" : "l"}.svg`;
  i.onerror = () => { i.onerror = null; i.src = `/icons/${name || "dot"}-32${ink ? "d" : "l"}.svg`; };
  return i;
};

const textSpan = (main, sub) => {
  const d = document.createElement("span");
  d.className = "txt";
  d.innerHTML = `<span class="t1"></span><span class="t2"></span>`;
  d.children[0].textContent = main;
  d.children[1].textContent = sub;
  return d;
};

const pick = (l) => {
  const o = {};
  if (!l) return o;
  for (const k of ["on", "sub", "live", "level"]) if (l[k] !== undefined && l[k] !== null) o[k] = l[k];
  return o;
};
const LIVE_TEXT = /^(focus\.|caffeine\.)/;

function renderTiles() {
  const g = $("tiles");
  g.innerHTML = "";
  const items = pack(cfg.tiles);
  boxes(items);
  const pct = (v, of) => `${(v / of) * 100}%`;

  for (const it of items.filter((x) => x.box)) {
    const wrap = document.createElement("div");
    wrap.className = "it";
    const b = it.box;
    Object.assign(wrap.style, { left: pct(b.x, PW), top: pct(b.y, PH), width: pct(b.w, PW), height: pct(b.h, PH) });
    const vertical = b.h > b.w;
    if (vertical) wrap.style.flexDirection = "column";
    const n = it.idx.length;

    it.idx.forEach((i, k) => {
      const t = { ...cfg.tiles[i], ...pick(live[cfg.tiles[i].id]) };
      const on = !!(t.on || t.fill);
      const color = TILE_HEX[t.color] || TILE_HEX.zinc;
      const el = document.createElement("button");
      el.type = "button";
      el.draggable = true;
      el.title = `${t.label} — ${describe(cfg.tiles[i].action)} (drag to reorder)`;
      el.setAttribute("aria-label", `edit ${t.label}`);
      if (i === sel) el.classList.add("sel");

      el.onclick = () => {
        sel = i;
        openEditor();
        renderTiles();
        $("editor").scrollIntoView({ block: "nearest", behavior: "smooth" });
      };
      el.ondragstart = (e) => {
        dragTileIdx = i;
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", String(i));
      };
      el.ondragover = (e) => {
        if (dragTileIdx >= 0 && dragTileIdx !== i) {
          e.preventDefault();
          el.classList.add("drag-over");
        }
      };
      el.ondragleave = () => el.classList.remove("drag-over");
      el.ondrop = (e) => {
        e.preventDefault();
        el.classList.remove("drag-over");
        if (dragTileIdx < 0 || dragTileIdx === i) return;
        const [moved] = cfg.tiles.splice(dragTileIdx, 1);
        cfg.tiles.splice(i, 0, moved);
        sel = i;
        dragTileIdx = -1;
        openEditor();
        touch();
      };
      el.ondragend = () => { dragTileIdx = -1; };

      const ic = t.on && t.iconOn ? t.iconOn : t.icon;
      if (n > 1) {
        el.classList.add("seg");
        const R = "999px", r = "8px";
        el.style.borderRadius = k === 0 ? (vertical ? `${R} ${R} ${r} ${r}` : `${R} ${r} ${r} ${R}`) : k === n - 1 ? (vertical ? `${r} ${r} ${R} ${R}` : `${r} ${R} ${R} ${r}`) : r;
        if (on) { el.style.background = color; el.classList.add("fill"); }
        el.append(t.icon ? iconImg(ic, on) : textSpan(t.label.toLowerCase(), ""));
        wrap.appendChild(el);
        const lvl = it.idx.map((j) => live[cfg.tiles[j].id]?.level).find((v) => typeof v === "number");
        if (k === 0 && vertical && n === 2 && lvl !== undefined) {
          const l = document.createElement("span");
          l.className = "lvl";
          l.textContent = lvl;
          wrap.appendChild(l);
        }
        return;
      }
      if (t.shape === "slider") {
        el.classList.add("term", "sl");
        const p = typeof t.level === "number" ? Math.max(0, Math.min(100, Math.round(t.level))) : null;
        el.style.borderColor = p !== null && p > 0 ? color : "#3a3a3a";
        const top = document.createElement("span");
        top.className = "sl-top";
        top.innerHTML = `<span class="sl-ttl"></span><span class="sl-val"></span>`;
        top.children[0].textContent = t.label.toLowerCase();
        top.children[0].style.color = p !== null && p > 0 ? color : "#8a8a8a";
        top.children[1].textContent = p !== null ? `${p}%` : (t.sub || "n/a");
        const row = document.createElement("span");
        row.className = "sl-row";
        const cells = 18;
        const lit = p !== null ? Math.round((p / 100) * cells) : 0;
        const bar = document.createElement("span");
        bar.className = "sl-bar";
        bar.innerHTML = `<span style="color:${color}"></span><span style="color:#3a3a3a"></span>`;
        bar.children[0].textContent = "█".repeat(lit);
        bar.children[1].textContent = "░".repeat(cells - lit);
        row.append(iconImg(ic, false), bar);
        el.append(top, row);
      } else if (t.shape === "circle") {
        el.classList.add("circ");
        const d = Math.min(b.w, b.h) - 6;
        el.style.width = el.style.height = `calc(var(--px) * ${d})`;
        if (on) { el.style.background = color; el.classList.add("fill"); }
        el.append(iconImg(ic, on, true));
        const s = document.createElement("span");
        s.className = "t2";
        s.style.color = on ? "#101010" : color;
        s.textContent = on ? (t.sub || t.label).toUpperCase() : `● ${(t.sub || t.label).toLowerCase()}`;
        el.append(s);
      } else if (it.w > 1 || t.sub || LIVE_TEXT.test(cfg.tiles[i].action.id || "")) {
        el.classList.add("pill");
        if (it.w > 1) el.classList.add("wide");
        const focusing = t.live === "focus" || /^focus\./.test(cfg.tiles[i].action.id || "");
        const f = live.__focus || {};
        const lit = on || (focusing && f.mode === "running");
        if (lit) { el.style.background = color; el.classList.add("fill"); }
        const chip = document.createElement("span");
        chip.className = "chip";
        chip.style.height = `calc(var(--px) * ${Math.min(b.h - 12, it.w > 1 ? 64 : 50)})`;
        chip.style.background = lit ? "#101010" : color;
        chip.append(iconImg(ic, !lit));
        const [main, sub] = focusing
          ? [f.left || "25:00", f.mode === "running" ? "focus" : t.label.toLowerCase()]
          : it.w === 1 && t.sub ? [t.sub.toLowerCase(), t.label.toLowerCase()] : [t.label.toLowerCase(), (t.sub || "").toLowerCase()];
        el.append(chip, textSpan(main, sub));
      } else {
        el.classList.add("itile");
        if (on) { el.style.background = color; el.classList.add("fill"); }
        el.append(t.icon ? iconImg(ic, on) : textSpan(t.label.toLowerCase(), ""));
        if (!on) {
          const m = document.createElement("span");
          m.className = "mark";
          m.style.background = color;
          el.append(m);
        }
      }
      wrap.appendChild(el);
    });
    g.appendChild(wrap);
  }
  const dropped = items.filter((it) => !it.box).flatMap((it) => it.idx.map((i) => cfg.tiles[i].label));
  $("dropped").textContent = dropped.length ? `no room for: ${dropped.join(", ")} — shrink or remove a tile` : `${cfg.tiles.length} / 12 tiles`;
  $("addtile").disabled = cfg.tiles.length >= 12;
}

function renderIconPicker() {
  const t = cfg.tiles[sel];
  if (!t) return;
  $("lbl-icon").textContent = t.icon || "none";
  $("lbl-iconon").textContent = t.iconOn || "none";
  const cur = t[iconSlot] || "";
  const box = $("icon-picker");
  box.innerHTML = "";
  for (const name of ["", ...meta.icons]) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "icon-opt";
    b.title = name || "none";
    b.setAttribute("aria-selected", String(name === cur));
    if (!name) b.textContent = "—";
    else {
      const img = document.createElement("img");
      img.src = `/icons/${name}-32l.svg`;
      img.alt = name;
      b.appendChild(img);
    }
    b.onclick = () => {
      if (name) t[iconSlot] = name;
      else delete t[iconSlot];
      renderIconPicker();
      touch();
    };
    box.appendChild(b);
  }
}

$("icon-target").onchange = (e) => {
  iconSlot = e.target.value;
  renderIconPicker();
};

function openEditor() {
  const t = cfg.tiles[sel];
  $("editor").hidden = !t;
  if (!t) return;
  $("edtitle").textContent = t.label.toLowerCase() || "tile";
  $("f-label").value = t.label;
  $("f-sub").value = t.sub || "";
  $("f-type").value = t.action.type;

  const fc = $("f-colors");
  fc.innerHTML = "";
  meta.colors.forEach((c) => {
    const lbl = document.createElement("label");
    lbl.className = "g-swatch";
    lbl.dataset.accent = c;
    lbl.title = c;
    const inp = document.createElement("input");
    inp.type = "radio";
    inp.name = "tile-color";
    inp.checked = c === t.color;
    inp.setAttribute("aria-label", c);
    inp.onchange = () => { t.color = c; touch(); };
    lbl.appendChild(inp);
    fc.appendChild(lbl);
  });

  $("f-size").value = `${t.w || 1}x${t.h || 1}`;
  $("f-group").value = t.group || "";
  $("f-fill").checked = !!t.fill;
  $("f-term").checked = t.look === "term";
  for (const r of $("f-shape-seg").querySelectorAll("input")) r.checked = r.value === (t.shape || "");

  for (const o of $("f-type").options) {
    o.hidden = meta.platform !== "darwin" && (o.value === "applescript" || o.value === "shortcut") && o.value !== t.action.type;
  }
  $("f-builtin").innerHTML = Object.entries(meta.builtins)
    .map(([k, v]) => `<option value="${k}">${k} — ${v}</option>`)
    .join("");
  renderIconPicker();
  syncActionFields();
  $("edresult").textContent = "";
}

function syncActionFields() {
  const t = cfg.tiles[sel];
  const a = t.action;
  $("w-builtin").hidden = a.type !== "builtin";
  $("w-value").hidden = a.type === "builtin";
  if (a.type === "builtin") $("f-builtin").value = a.id;
  else {
    const [label, key, ph] = VALUE[a.type];
    $("f-valuelabel").textContent = label;
    $("f-value").placeholder = ph;
    $("f-value").value = a[key] || "";
  }
}

$("addtile").onclick = () => {
  cfg.tiles.push({ id: `tile-${Date.now() % 100000}`, label: "New", color: "blue", icon: "bolt", action: { type: "shell", cmd: "" } });
  sel = cfg.tiles.length - 1;
  openEditor();
  touch();
  $("editor").scrollIntoView({ block: "nearest", behavior: "smooth" });
};

$("preset-os").onclick = () => {
  const isMac = meta.platform === "darwin";
  cfg.tiles = [
    { id: "vol.up", label: "Vol +", color: "zinc", icon: "vol-up", group: "volume", h: 3, action: { type: "builtin", id: "vol.up" } },
    { id: "vol.down", label: "Vol −", color: "zinc", icon: "vol-down", group: "volume", action: { type: "builtin", id: "vol.down" } },
    { id: "mic.toggle", label: "Mic", color: "rose", icon: "mic", iconOn: "mic-off", h: 2, shape: "circle", action: { type: "builtin", id: "mic.toggle" } },
    { id: "dnd.toggle", label: isMac ? "Focus" : "DND", color: "violet", icon: "bell-off", look: "term", action: { type: "builtin", id: "dnd.toggle" } },
    { id: "caffeine.toggle", label: "Caffeine", color: "latte", icon: "cup", action: { type: "builtin", id: "caffeine.toggle" } },
    { id: "brightness.set", label: "Bright", color: "amber", icon: "brightness", w: 2, shape: "slider", look: "term", action: { type: "builtin", id: "brightness.set" } },
    { id: "screenshot", label: "Screenshot", color: "emerald", icon: "crop", action: { type: "builtin", id: "screenshot" } },
    { id: "nightlight.toggle", label: isMac ? "Shift" : "Night", color: "amber", icon: "moon", look: "term", action: { type: "builtin", id: "nightlight.toggle" } },
    { id: "lock", label: "Lock", color: "violet", icon: "lock", group: "away", fill: true, action: { type: "builtin", id: "lock" } },
    { id: "display.sleep", label: "Sleep display", color: "zinc", icon: "display", group: "away", action: { type: "builtin", id: "display.sleep" } },
  ];
  sel = -1;
  $("editor").hidden = true;
  touch();
  toast(`loaded ${isMac ? "macos" : "linux"} preset — press save + push`, "ok");
};

$("btn-export").onclick = () => {
  const blob = new Blob([JSON.stringify(cfg, null, 2) + "\n"], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "deck.config.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

$("file-import").onchange = async (e) => {
  const f = e.target.files?.[0];
  e.target.value = "";
  if (!f) return;
  try {
    const raw = JSON.parse(await f.text());
    const r = await (await api("/config", { method: "PUT", body: JSON.stringify(raw) })).json();
    cfg = r.config;
    saved = JSON.stringify(cfg);
    sel = -1;
    $("editor").hidden = true;
    touch();
    toast("imported and pushed config", "ok");
  } catch (err) {
    toast(`import failed: ${err.message}`, "bad");
  }
};

const setOpt = (k, v) => { const t = cfg.tiles[sel]; if (v) t[k] = v; else delete t[k]; touch(); };
$("f-label").oninput = (e) => { cfg.tiles[sel].label = e.target.value; $("edtitle").textContent = (e.target.value || "tile").toLowerCase(); touch(); };
$("f-sub").oninput = (e) => setOpt("sub", e.target.value);
$("f-group").oninput = (e) => setOpt("group", e.target.value.trim());
$("f-fill").onchange = (e) => setOpt("fill", e.target.checked);
$("f-term").onchange = (e) => setOpt("look", e.target.checked ? "term" : "");
$("f-shape-seg").onchange = (e) => setOpt("shape", e.target.value);
$("f-size").onchange = (e) => {
  const [w, h] = e.target.value.split("x").map(Number);
  const t = cfg.tiles[sel];
  if (w > 1) t.w = w; else delete t.w;
  if (h > 1) t.h = h; else delete t.h;
  touch();
};
$("f-type").onchange = (e) => {
  const type = e.target.value;
  cfg.tiles[sel].action = type === "builtin" ? { type, id: Object.keys(meta.builtins)[0] } : { type, [VALUE[type][1]]: "" };
  syncActionFields();
  touch();
};
$("f-builtin").onchange = (e) => { cfg.tiles[sel].action.id = e.target.value; touch(); };
$("f-value").oninput = (e) => { const a = cfg.tiles[sel].action; a[VALUE[a.type][1]] = e.target.value; touch(); };
$("edclose").onclick = () => { sel = -1; $("editor").hidden = true; renderTiles(); };

const moveTile = (d) => {
  const j = sel + d;
  if (j < 0 || j >= cfg.tiles.length) return;
  [cfg.tiles[sel], cfg.tiles[j]] = [cfg.tiles[j], cfg.tiles[sel]];
  sel = j;
  touch();
};
$("edleft").onclick = () => moveTile(-1);
$("edright").onclick = () => moveTile(1);

$("eddel-ask").onclick = () => {
  const t = cfg.tiles[sel];
  if (!t) return;
  $("confirm-del-title").textContent = `remove "${t.label.toLowerCase()}"?`;
  $("confirm-del").showModal();
};
$("confirm-del-ok").onclick = () => {
  if (sel < 0) return;
  cfg.tiles.splice(sel, 1);
  sel = -1;
  $("editor").hidden = true;
  touch();
  toast("tile removed", "bad");
};

$("edtest").onclick = async () => {
  $("edresult").textContent = "running…";
  try {
    const r = await (await api("/tile/test", { method: "POST", body: JSON.stringify(cfg.tiles[sel]) })).json();
    $("edresult").textContent = r.ok ? "ran ✓" : `failed: ${r.error}`;
    toast(r.ok ? "action ran" : `failed: ${r.error}`, r.ok ? "ok" : "bad");
  } catch (e) {
    $("edresult").textContent = `failed: ${e.message}`;
    toast(`failed: ${e.message}`, "bad");
  }
};

// ---- look + claude ----------------------------------------------------------
function renderLook() {
  applyAccentToDoc(cfg.accent);
  const acc = $("accents");
  acc.innerHTML = "";
  const mapName = { sky: "blue", lilac: "violet", mint: "emerald", sun: "amber", coral: "rose", paper: "zinc" };
  Object.entries(meta.accents).forEach(([name, hex]) => {
    const lbl = document.createElement("label");
    lbl.className = "g-swatch";
    lbl.dataset.accent = mapName[name] || "blue";
    lbl.title = name;
    const inp = document.createElement("input");
    inp.type = "radio";
    inp.name = "app-accent";
    inp.checked = hex.toLowerCase() === cfg.accent.toLowerCase();
    inp.setAttribute("aria-label", name);
    inp.onchange = () => { cfg.accent = hex; touch(); };
    lbl.appendChild(inp);
    acc.appendChild(lbl);
  });
  if (document.activeElement !== $("accent")) $("accent").value = cfg.accent;
  const ag = cfg.agents || cfg.claude;
  $("c-flash").checked = ag.flash;
  $("c-sound").checked = ag.sound;
  $("c-approvals").checked = ag.approvals;
  if (document.activeElement !== $("c-timeout")) $("c-timeout").value = ag.approvalTimeoutSec;
  if (document.activeElement !== $("c-editor")) $("c-editor").value = ag.editor;
  if (document.activeElement !== $("f-minutes")) $("f-minutes").value = cfg.focus.minutes;
}

$("accent").oninput = (e) => {
  if (/^#[0-9a-f]{6}$/i.test(e.target.value)) {
    cfg.accent = e.target.value.toLowerCase();
    touch();
  }
};
const setAgentOpt = (k, v) => {
  if (cfg.agents) cfg.agents[k] = v;
  if (cfg.claude) cfg.claude[k] = v;
  touch();
};
["flash", "sound", "approvals"].forEach((k) => ($(`c-${k}`).onchange = (e) => setAgentOpt(k, e.target.checked)));
$("c-timeout").oninput = (e) => setAgentOpt("approvalTimeoutSec", Number(e.target.value) || 10);
$("c-editor").oninput = (e) => setAgentOpt("editor", e.target.value);
$("f-minutes").oninput = (e) => { cfg.focus.minutes = Number(e.target.value) || 25; touch(); };

// ---- multi-harness manager (Claude Code, Gemini CLI, OpenCode) --------------
async function loadHooks() {
  try {
    const h = await (await api("/agents/harnesses")).json();
    const active = ["claude", "agy", "gemini", "opencode"].filter((k) => h[k]?.installed);
    const chip = $("hooks-chip");
    const dot = $("hooks-dot");
    if (active.length > 0) {
      chip.className = "g-chip -ok";
      dot.className = "g-dot -ok -round";
      $("hooks-badge").textContent = active.join(" · ");
    } else {
      chip.className = "g-chip";
      dot.className = "g-dot -round";
      $("hooks-badge").textContent = "none installed";
    }
    if ($("remote-agent-mode")) {
      $("remote-agent-mode").textContent = h.remote?.lan ? `ssh :${h.remote.sshPort} · lan ${h.remote.bind}` : `ssh :${h.remote?.sshPort || 7778}`;
    }

    const box = $("harness-list");
    if (!box) return;
    box.innerHTML = "";
    const defs = [
      { id: "claude", title: "claude code", file: "~/.claude/settings.json", st: h.claude, hasGate: true },
      { id: "agy", title: "antigravity (agy)", file: "~/.gemini/config/hooks.json", st: h.agy, hasGate: false },
      { id: "gemini", title: "gemini cli", file: "~/.gemini/settings.json", st: h.gemini, hasGate: true },
      { id: "opencode", title: "opencode", file: "~/.config/opencode/plugins/pocketdeck.js", st: h.opencode, hasGate: true },
    ];
    for (const d of defs) {
      const st = d.st || {};
      const row = document.createElement("div");
      row.className = "g-row -between";
      row.style.gap = "10px";
      row.style.paddingTop = "6px";
      row.style.borderTop = "1px solid var(--g-line)";
      const badge = st.installed ? (st.gateInstalled ? "active + gate" : "active") : st.installedCount > 0 ? `partial (${st.installedCount}/${st.totalStandard})` : "not installed";
      const cls = st.installed ? "-ok" : st.installedCount > 0 ? "-warn" : "";
      row.innerHTML = `
        <div>
          <div class="g-row" style="gap:8px"><strong>${d.title}</strong><span class="g-chip ${cls}" style="padding:1px 8px;font-size:11px">${badge}</span></div>
          <div class="g-mono g-mute" style="font-size:11px;margin-top:2px">${st.path || d.file}</div>
        </div>
        <div class="g-row" style="gap:6px">
          <button class="g-btn -sm -tonal" type="button" data-h="${d.id}" data-act="install">install</button>
          ${d.hasGate ? `<button class="g-btn -sm" type="button" data-h="${d.id}" data-act="gate">+ gate</button>` : ""}
          ${st.installed || st.installedCount > 0 ? `<button class="g-btn -sm -ghost" type="button" data-h="${d.id}" data-act="remove">remove</button>` : ""}
        </div>`;
      row.querySelectorAll("button").forEach((b) => {
        b.onclick = async () => {
          const harness = b.dataset.h;
          const act = b.dataset.act;
          try {
            if (act === "remove") {
              await api("/agents/uninstall", { method: "POST", body: JSON.stringify({ harness }) });
              toast(`${harness} removed`, "warn");
            } else {
              await api("/agents/install", { method: "POST", body: JSON.stringify({ harness, enableGate: act === "gate" }) });
              toast(`${harness} installed${act === "gate" ? " (+ gate)" : ""}`, "ok");
            }
            await loadHooks();
          } catch (e) {
            toast(`${harness} failed: ${e.message}`, "bad");
          }
        };
      });
      box.appendChild(row);
    }
  } catch {}
}

if ($("agents-test")) {
  $("agents-test").onclick = async () => {
    try {
      await api("/agents/test", { method: "POST", body: JSON.stringify({ harness: "custom" }) });
      toast("sent test session to tablet", "ok");
    } catch (e) {
      toast(`test failed: ${e.message}`, "bad");
    }
  };
}

// ---- capabilities, transport, logs ------------------------------------------
async function loadCapabilities() {
  try {
    const cap = await (await api("/capabilities")).json();
    $("host-summary").textContent = cap.host;
    if (document.activeElement !== $("tr-ssh")) $("tr-ssh").value = cap.transport?.sshTarget ?? "root@172.16.42.1";
    $("tr-adb").checked = cap.transport?.adbEnabled !== false;
    const sd = cap.systemd;
    $("systemd-banner").hidden = !sd;
    if (sd) {
      $("systemd-state").textContent = sd.active ? "active · enabled" : sd.enabled ? "enabled" : "not installed";
      $("systemd-desc").textContent = sd.enabled
        ? `installed at ${sd.unitPath} (starts with graphical-session.target).`
        : `install pocketdeck.service (${sd.execPath} --background) for graphical-session.target.`;
      $("btn-install-systemd").textContent = sd.enabled ? "reinstall systemd service" : "install systemd service";
    }

    const tb = $("cap-rows");
    tb.innerHTML = "";
    for (const item of cap.items || []) {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td style="width:20px"><span class="g-dot -round ${item.ok ? "-ok" : "-warn"}"></span></td>
        <td class="-mono" style="width:130px">${item.label}</td>
        <td>${item.detail}${item.hint ? `<span class="cap-hint">${item.hint}</span>` : ""}</td>`;
      tb.appendChild(tr);
    }
  } catch {}
}

$("cap-refresh").onclick = () => loadCapabilities().then(() => toast("capabilities refreshed"));

$("tr-apply").onclick = async () => {
  try {
    await api("/transport", {
      method: "PUT",
      body: JSON.stringify({ sshTarget: $("tr-ssh").value.trim(), adbEnabled: $("tr-adb").checked }),
    });
    toast("transport updated", "ok");
  } catch (e) {
    toast(e.message, "bad");
  }
};

$("btn-install-systemd").onclick = async () => {
  try {
    await api("/systemd/install", { method: "POST" });
    await loadCapabilities();
    toast("pocketdeck.service installed", "ok");
  } catch (e) {
    toast(e.message, "bad");
  }
};

function appendLog(entry) {
  const box = $("log-console");
  const line = document.createElement("div");
  line.className = "log-line";
  const t = document.createElement("span");
  t.className = "log-t";
  t.textContent = entry.t;
  const m = document.createElement("span");
  m.textContent = entry.msg;
  line.append(t, m);
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.appendChild(line);
  while (box.childElementCount > 250) box.firstElementChild.remove();
  if (atBottom) box.scrollTop = box.scrollHeight;
}

async function loadLogs() {
  try {
    const { logs } = await (await api("/logs")).json();
    $("log-console").innerHTML = "";
    for (const e of logs || []) appendLog(e);
  } catch {}
}

// ---- save, screenshot, SSE --------------------------------------------------
$("save").onclick = async () => {
  try {
    const r = await (await api("/config", { method: "PUT", body: JSON.stringify(cfg) })).json();
    cfg = r.config;
    saved = JSON.stringify(cfg);
    sel = Math.min(sel, cfg.tiles.length - 1);
    touch();
    toast("pushed to tablet", "ok");
    setTimeout(shot, 900);
  } catch (e) {
    toast(`save failed: ${e.message}`, "bad");
  }
};

let shotUrl;
async function shot() {
  try {
    const b = await (await api("/screenshot")).blob();
    if (shotUrl) URL.revokeObjectURL(shotUrl);
    shotUrl = URL.createObjectURL(b);
    $("screen").src = shotUrl;
  } catch {
    $("noshot").innerHTML = '<svg><use href="#i-display"/></svg>tablet not reachable over ssh or adb';
  }
}
$("shot").onclick = shot;
setInterval(() => { if ($("live").checked && !document.hidden) shot(); }, 3000);

function connectEvents() {
  const es = new EventSource(`/api/events?token=${encodeURIComponent(TOKEN)}`);
  es.addEventListener("status", async (e) => {
    try {
      const s = JSON.parse(e.data);
      renderStatus(s);
      if (!document.hidden) {
        const before = JSON.stringify(live);
        await pullLive();
        if (JSON.stringify(live) !== before) renderTiles();
      }
    } catch {}
  });
  es.addEventListener("log", (e) => {
    try { appendLog(JSON.parse(e.data)); } catch {}
  });
  es.addEventListener("config", (e) => {
    try {
      const { config } = JSON.parse(e.data);
      if (!dirty()) {
        cfg = config;
        saved = JSON.stringify(cfg);
        render();
      }
    } catch {}
  });
  es.onerror = () => {
    es.close();
    setTimeout(connectEvents, 3000);
  };
}

// Highlight active nav item on scroll
const navLinks = [...document.querySelectorAll(".g-nav.-sticky a")];
const navObs = new IntersectionObserver(
  (entries) => {
    for (const ent of entries) {
      if (!ent.isIntersecting) continue;
      navLinks.forEach((a) => {
        if (a.getAttribute("href") === `#${ent.target.id}`) a.setAttribute("aria-current", "page");
        else a.removeAttribute("aria-current");
      });
    }
  },
  { rootMargin: "-25% 0px -65% 0px" },
);
document.querySelectorAll("section[id]").forEach((s) => navObs.observe(s));

function render() {
  renderPanes();
  renderTiles();
  renderLook();
}

(async () => {
  meta = await (await api("/meta")).json();
  if (meta.platform === "darwin") {
    VALUE.shell[2] = "say hello";
    VALUE.app = ["application name", "name", "Safari"];
  } else {
    VALUE.shell[2] = "notify-send hello";
    VALUE.app = ["application (name, .desktop id or command)", "name", "Firefox"];
  }
  const r = await (await api("/config")).json();
  cfg = r.config;
  saved = JSON.stringify(cfg);
  $("cfgpath").textContent = r.path.split("/").slice(-2).join("/");
  await Promise.all([pullLive(), loadHooks(), loadCapabilities(), loadLogs()]);
  renderStatus(await (await api("/status")).json());
  render();
  shot();
  connectEvents();
})();
