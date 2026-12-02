/* g8row.js: optional behaviours for the g8row design system. pages read fine without it.
   everything is opt-in through data-attributes and runs again on g8row.init(rootEl) for new content.

     theme + accent   [data-g-theme-set="dark|light|auto"]  [data-g-theme-cycle]  [data-g-accent-set="violet"]
     pointer light    .g-card and .g-lit (hover devices only)
     ascii            [data-g-ridges]  [data-g-trace]  [data-g-glyph="clover|biscuit|flower|burst|scallop"]
     forms            input.g-range keeps its --v fill in sync
     dialogs          [data-g-open="#id"]  [data-g-close]   (backdrop click closes)
     copy             [data-g-copy="text or #selector"]
     clock            [data-g-clock] with [data-h] [data-m] [data-day] [data-date] children
     toast            g8row.toast("saved", "ok")

   animation runs at 15 fps at most, pauses off-screen and in background tabs,
   and draws one still frame under prefers-reduced-motion. */
(() => {
  const root = document.documentElement;
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const store = {
    get: k => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
  };

  // ------------------------------------------------------------ theme + accent
  const THEMES = ["dark", "light", "auto"];
  const THEME_ICON = { dark: "i-moon", light: "i-sun", auto: "i-contrast" };
  const theme = () => root.dataset.theme || "dark";
  const accent = () => root.dataset.accent || "blue";
  function syncControls() {
    for (const b of document.querySelectorAll("[data-g-theme-set]")) b.setAttribute("aria-pressed", String(b.dataset.gThemeSet === theme()));
    for (const b of document.querySelectorAll("[data-g-accent-set]")) {
      const on = b.dataset.gAccentSet === accent();
      if (b.matches("input")) b.checked = on; else b.setAttribute("aria-pressed", String(on));
    }
    for (const b of document.querySelectorAll("[data-g-theme-cycle]")) {
      b.setAttribute("aria-label", "theme: " + theme());
      b.dataset.gTip = "theme: " + theme();
      const use = b.querySelector("use");
      if (use) use.setAttribute("href", "#" + THEME_ICON[theme()]);
    }
  }
  function setTheme(t) { if (!THEMES.includes(t)) return; root.dataset.theme = t; store.set("g8row-theme", t); syncControls(); }
  function setAccent(a) { root.dataset.accent = a; store.set("g8row-accent", a); syncControls(); }
  // restore (put the same two lines inline in <head> to avoid a flash; see README)
  if (!root.dataset.theme && store.get("g8row-theme")) root.dataset.theme = store.get("g8row-theme");
  if (!root.dataset.accent && store.get("g8row-accent")) root.dataset.accent = store.get("g8row-accent");

  document.addEventListener("click", e => {
    const t = e.target.closest?.("[data-g-theme-set],[data-g-theme-cycle],[data-g-accent-set],[data-g-open],[data-g-close],[data-g-copy]");
    if (!t) return;
    if (t.dataset.gThemeSet) setTheme(t.dataset.gThemeSet);
    else if (t.hasAttribute("data-g-theme-cycle")) setTheme(THEMES[(THEMES.indexOf(theme()) + 1) % THEMES.length]);
    else if (t.dataset.gAccentSet) setAccent(t.dataset.gAccentSet);
    else if (t.dataset.gOpen) { const d = document.querySelector(t.dataset.gOpen); d?.showModal ? d.showModal() : d?.setAttribute("open", ""); }
    else if (t.hasAttribute("data-g-close")) { const d = t.closest("dialog"); d?.close ? d.close(t.value || "") : d?.removeAttribute("open"); }
    else if (t.dataset.gCopy) copy(t.dataset.gCopy);
  });
  // backdrop click closes a modal dialog
  document.addEventListener("click", e => {
    const d = e.target;
    if (d instanceof HTMLDialogElement && d.open && d.dataset.gDismiss !== "false") {
      const r = d.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) d.close();
    }
  });

  // ------------------------------------------------------------ toast + copy
  function toast(msg, tone = "", ms = 2600) {
    let box = document.querySelector(".g-toasts");
    if (!box) { box = document.createElement("div"); box.className = "g-toasts"; box.setAttribute("role", "status"); box.setAttribute("aria-live", "polite"); document.body.append(box); }
    const t = document.createElement("div");
    t.className = "g-toast" + (tone ? " -" + tone : "");
    t.textContent = msg;
    box.append(t);
    setTimeout(() => { t.classList.add("is-out"); setTimeout(() => t.remove(), 250); }, ms);
  }
  async function copy(src) {
    const text = src.startsWith("#") ? (document.querySelector(src)?.innerText ?? "") : src;
    try { await navigator.clipboard.writeText(text); toast("copied", "ok"); }
    catch { toast("copy failed", "bad"); }
  }

  // ------------------------------------------------------------ pointer light
  if (matchMedia("(hover: hover)").matches) {
    document.addEventListener("pointermove", e => {
      const c = e.target.closest?.(".g-card,.g-lit");
      if (!c) return;
      const r = c.getBoundingClientRect();
      c.style.setProperty("--mx", `${e.clientX - r.left}px`);
      c.style.setProperty("--my", `${e.clientY - r.top}px`);
    }, { passive: true });
  }

  // ------------------------------------------------------------ loop: fn(t) at most fps/s while el is on screen
  function loop(el, fps, fn) {
    let visible = false, timer = 0, elapsed = 0, last = 0;
    const tick = () => {
      timer = 0;
      if (!visible || document.hidden || still.matches) { last = 0; return; }
      const now = performance.now();
      if (last) elapsed += Math.min(now - last, 250);
      last = now;
      fn(elapsed / 1000);
      timer = setTimeout(() => requestAnimationFrame(tick), 1000 / fps);
    };
    const run = () => { if (!timer) tick(); };
    new IntersectionObserver(([e]) => { visible = e.isIntersecting; run(); }).observe(el);
    document.addEventListener("visibilitychange", run);
    still.addEventListener("change", run);
  }

  const grid = (rows, cols) => Array.from({ length: rows }, () => new Array(cols).fill(" "));
  const text = g => g.map(r => r.join("").replace(/\s+$/, "")).join("\n");
  const pre = cls => { const p = document.createElement("pre"); p.className = cls; p.setAttribute("aria-hidden", "true"); return p; };

  // ------------------------------------------------------------ ridges: an ascii ridge-line field of moving sine waves
  function ridges(el) {
    const C = +el.dataset.cols || 84, R = +el.dataset.rows || 34, L = +el.dataset.layers || 18, speed = +el.dataset.speed || 0.7;
    el.style.setProperty("--cols", C);
    el.setAttribute("aria-hidden", "true");
    const [dotsEl, linesEl, peaksEl] = [pre("-dots"), pre("-lines"), pre("-peaks")];
    el.replaceChildren(dotsEl, linesEl, peaksEl);
    const dots = grid(R, C);
    for (let y = 0; y < R; y += 2) for (let x = 0; x < C; x += 3) dots[y][x] = ".";
    dotsEl.textContent = text(dots);
    const frame = t => {
      const lines = grid(R, C), peaks = grid(R, C), top = new Array(C).fill(R);
      for (let i = L - 1; i >= 0; i--) {
        const depth = i / (L - 1), base = R * 0.35 + i * (R * 0.034), amp = 6 + depth * 10;
        const ys = new Array(C), hs = new Array(C);
        for (let x = 0; x < C; x++) {
          const u = (x / (C - 1)) * 2 - 1, env = Math.exp(-u * u * 2.6);
          const h = env * (0.55 * Math.sin(u * 5.2 + t * 0.9 + i * 0.45) + 0.3 * Math.sin(u * 11.7 - t * 1.4 + i * 0.8) + 0.15 * Math.sin(u * 23 + t * 2.1 + i * 1.7));
          hs[x] = env > 0.14 ? h : NaN;
          ys[x] = Math.round(base - Math.max(h, -0.2) * amp);
        }
        const next = top.slice();
        for (let x = 0; x < C; x++) {
          if (Number.isNaN(hs[x])) continue;
          const y = ys[x], prev = x > 0 && !Number.isNaN(hs[x - 1]) ? ys[x - 1] : y, after = x < C - 1 ? ys[x + 1] : y, dy = after - prev;
          const ch = dy <= -2 ? "/" : dy >= 2 ? "\\" : depth < 0.45 ? "." : "-";
          const hot = hs[x] > 0.42 && depth > 0.3;
          const lo = Math.min(y, prev + (prev < y ? 1 : 0)), hi = Math.max(y, prev - (prev > y ? 1 : 0));
          for (let yy = lo; yy <= hi; yy++) {
            if (yy < 0 || yy >= R || yy >= top[x]) continue;
            (hot ? peaks : lines)[yy][x] = yy === y ? ch : prev < y ? "\\" : "/";
            if (yy < next[x]) next[x] = yy;
          }
        }
        for (let x = 0; x < C; x++) top[x] = next[x];
      }
      linesEl.textContent = text(lines);
      peaksEl.textContent = text(peaks);
    };
    frame(2.4);
    loop(el, 15, t => frame(2.4 + t * speed));
  }

  // ------------------------------------------------------------ trace: a scrolling ascii seismograph
  // level: data-level="0..1" (live-updatable), or set el.g8rowLevel = () => number
  function trace(el) {
    const C = +el.dataset.cols || 48, R = +el.dataset.rows || 4, H = R * 2;
    el.setAttribute("aria-hidden", "true");
    const [dimEl, hotEl] = [pre("-dim"), pre("-hot")];
    el.replaceChildren(dimEl, hotEl);
    const heights = new Array(C).fill(1);
    let t = 0, lvl = 0;
    const level = () => (el.g8rowLevel ? el.g8rowLevel() : +(el.dataset.level ?? 0.5));
    const render = () => {
      const dim = grid(R, C), hot = grid(R, C);
      for (let y = 0; y < R; y++) {
        const rowTop = (R - y) * 2;
        for (let x = 0; x < C; x++) {
          const h = heights[x], prev = heights[x - 1] ?? h, next = heights[x + 1] ?? h;
          if (h >= rowTop) dim[y][x] = ":";
          else if (h >= rowTop - 2) hot[y][x] = next - prev >= 2 ? "/" : prev - next >= 2 ? "\\" : h === rowTop - 1 ? "-" : "_";
          else if (y === R - 1 && x % 4 === 0) dim[y][x] = ".";
        }
      }
      dimEl.textContent = text(dim); hotEl.textContent = text(hot);
    };
    const push = () => {
      t += 1 / 15;
      lvl += (Math.max(0, Math.min(1, level())) - lvl) * 0.15;
      const noise = 0.5 + 0.5 * Math.sin(t * 7.3) * Math.sin(t * 2.1 + 1.3);
      heights.shift();
      heights.push(Math.max(1, Math.min(H, Math.round(1 + lvl * (H - 2) * (0.45 + 0.55 * noise) + Math.random() * (0.4 + lvl * 2)))));
    };
    for (let i = 0; i < C; i++) push();
    render();
    loop(el, 15, () => { push(); render(); });
  }

  // ------------------------------------------------------------ glyph: an ascii-shaded m3 shape inside construction lines
  const SHAPES = { biscuit: [9, 0.1], cookie: [9, 0.1], clover: [4, 0.3], flower: [8, 0.16], burst: [12, 0.07], scallop: [6, 0.12] };
  const RAMP = " .,:;-=+*#%";
  function glyph(el) {
    const name = el.dataset.gGlyph in SHAPES ? el.dataset.gGlyph : "clover";
    const [n, a] = SHAPES[name];
    const fs = +el.dataset.fs || 10, rows = +el.dataset.rows || 34, cw = fs * 0.6, H = rows * fs, R = 0.42 * H;
    const cols = Math.floor((2 * R * 1.3) / cw), W = cols * cw;
    let Lx = -0.55, Ly = -0.7, Lz = 0.6; const ln = Math.hypot(Lx, Ly, Lz); Lx /= ln; Ly /= ln; Lz /= ln;
    const out = [];
    for (let row = 0; row < rows; row++) {
      let s = "";
      for (let col = 0; col < cols; col++) {
        const x = (col + 0.5) * cw - W / 2, y = (row + 0.5) * fs - H / 2, rho = Math.hypot(x, y), th = Math.atan2(y, x);
        const e = (R * (1 + a * Math.cos(n * th))) / (1 + a);
        if (rho < e) {
          const tt = rho / e, z = Math.sqrt(Math.max(0, 1 - tt * tt)) * 1.2, nx = x / e, ny = y / e, nl = Math.hypot(nx, ny, z);
          const b = Math.max(0, (nx * Lx + ny * Ly + z * Lz) / nl);
          s += tt > 0.93 ? "%" : RAMP[1 + Math.min(RAMP.length - 2, Math.floor(b * (RAMP.length - 2) + 0.5))];
        } else s += " ";
      }
      out.push(s.replace(/\s+$/, ""));
    }
    const cx = W / 2, cy = H / 2, r1 = R + 8, r2 = R * 1.32, ang = (-28 * Math.PI) / 180, dx = Math.cos(ang) * 2000, dy = Math.sin(ang) * 2000;
    const marks = [[cx, cy], [cx - r1, cy], [cx + r1, cy], [cx, cy - r1], [cx, cy + r1]];
    const f = v => v.toFixed(1);
    el.style.width = f(W) + "px"; el.style.height = f(H) + "px";
    el.setAttribute("aria-hidden", "true");
    el.innerHTML =
      `<svg viewBox="0 0 ${f(W)} ${f(H)}"><line x1="-3000" y1="${f(cy)}" x2="3000" y2="${f(cy)}"/><line x1="${f(cx)}" y1="-1500" x2="${f(cx)}" y2="1500"/>` +
      `<line class="dash" x1="${f(cx - dx)}" y1="${f(cy - dy)}" x2="${f(cx + dx)}" y2="${f(cy + dy)}"/><circle cx="${f(cx)}" cy="${f(cy)}" r="${f(r1)}"/>` +
      `<circle class="dash" cx="${f(cx)}" cy="${f(cy)}" r="${f(r2)}"/>` +
      marks.map(([mx, my]) => `<rect x="${f(mx - 3.5)}" y="${f(my - 3.5)}" width="7" height="7"/>`).join("") +
      `</svg><pre style="--fs:${fs}px">${out.join("\n")}</pre>` +
      `<span class="lbl" style="left:${f(cx)}px;top:${f(cy + r2 + 10)}px">${name} · n ${n} · a ${a.toFixed(2)}</span>`;
  }

  // ------------------------------------------------------------ range fill + clock
  const rangeFill = r => r.style.setProperty("--v", (r.value - (r.min || 0)) / ((r.max || 100) - (r.min || 0)));
  document.addEventListener("input", e => { if (e.target.matches?.("input.g-range")) rangeFill(e.target); });

  const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  function clock(el) {
    const tick = () => {
      const d = new Date(), q = s => el.querySelector(s), two = v => String(v).padStart(2, "0");
      if (q("[data-h]")) q("[data-h]").textContent = two(d.getHours());
      if (q("[data-m]")) q("[data-m]").textContent = two(d.getMinutes());
      if (q("[data-day]")) q("[data-day]").textContent = DAYS[d.getDay()];
      if (q("[data-date]")) q("[data-date]").textContent = d.getDate() + " " + d.toLocaleString("en", { month: "short" }).toLowerCase();
    };
    tick(); setInterval(tick, 10000);
  }

  // ------------------------------------------------------------ init
  function init(scope = document) {
    const each = (sel, fn) => scope.querySelectorAll(sel).forEach(el => { if (el.g8rowReady) return; el.g8rowReady = true; fn(el); });
    each("[data-g-ridges]", ridges);
    each("[data-g-trace]", trace);
    each("[data-g-glyph]", glyph);
    each("[data-g-clock]", clock);
    scope.querySelectorAll("input.g-range").forEach(rangeFill);
    syncControls();
  }
  window.g8row = { init, setTheme, setAccent, theme, accent, toast, copy, loop };
  document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", () => init()) : init();
})();
