// deckd — the computer half of PocketDeck (macOS or Linux;
// OS-specific bits live in platform/, tablet transports in transport.ts).
//
//   tablet (PocketJS host, link.rs) ──TCP 127.0.0.1:7777 over `adb reverse` or `ssh -R`──▶ deckd
//   Claude Code hooks ──HTTP POST 127.0.0.1:7778/claude──▶ deckd
//
// Responsibilities: keep the adb tunnel up, push provider state, run tapped
// actions, and hot-reload the deck UI (rebuild on source change → push the
// bundle → the host swaps it in place).
//
//   bun main.ts            run (watches apps/desk and rebuilds on change)
//   DECKD_NO_WATCH=1       don't watch/rebuild; push the existing dist bundle

import { $, type Socket } from "bun";
import { existsSync, mkdirSync, watch, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { actions, builtinInfo, builtinState, readHostState } from "./config.ts";
import { host, type HostState } from "./platform/index.ts";
import {
  closeTransports,
  configureTransports,
  getTransportSettings,
  keepAdbReverse,
  keepSshTunnel,
  resetSshForReconnect,
  tabletScreenshot,
  tabletVia,
} from "./transport.ts";
import { ACCENTS, COLORS, CONFIG_PATH, ICONS, type Tile, PANES, layoutState, loadConfig, normalizeConfig, saveConfig, watchConfig, type DeckConfig } from "./deckconfig.ts";
import { env } from "./env.ts";
import {
  getAllHarnessStatus,
  getHooksStatus,
  installAgyHooks,
  installGeminiHooks,
  installHooks,
  installOpenCodePlugin,
  runHookSubcommand,
  uninstallAgyHooks,
  uninstallGeminiHooks,
  uninstallHooks,
  uninstallOpenCodePlugin,
} from "./hooks-install.ts";
import { runAction } from "./runner.ts";
import { allPending, currentPending, decideById, dropSession, findPending, gateResponse, holdFull, tabletDecision } from "./gate.ts";
import { loadRemoteUsage, recordPushedUsage, scanUsage, usageState } from "./providers/usage.ts";
import { focusAction, focusState, focusTick, newFocus, type Focus } from "./providers/focus.ts";
import { bundleHash, encode, LineSplitter, type FromTablet, type ToTablet } from "./protocol.ts";
import { clockState } from "./providers/clock.ts";
import { sysState } from "./providers/sys.ts";
import { hostState } from "./providers/host.ts";
import {
  agentsState,
  getSession,
  lastMessage,
  onAgentEvent,
  onAgentUsage,
  onAlert,
  permissionDecided,
  pollTranscripts,
} from "./providers/agents.ts";
import { localHostName, normalizeAgentEvent, normHarness, parseUsagePayload, shortHost } from "./providers/harnesses.ts";
import { checkBearerToken, validateAgentListener } from "./agent-auth.ts";
import { readTablet } from "./providers/tablet.ts";

const PORT = Number(env("PORT") ?? 7777);
const HOOK_PORT = Number(env("HOOK_PORT") ?? 7778);

// Fast CLI subcommands (`deckd hook|gate|agy-hook|agy-gate|gemini-hook|gemini-gate`) for agent hooks: exit before binding any port.
const subcmd = Bun.argv[2];
if (subcmd === "hook" || subcmd === "gate" || subcmd === "agy-hook" || subcmd === "agy-gate" || subcmd === "gemini-hook" || subcmd === "gemini-gate") {
  await runHookSubcommand(subcmd, HOOK_PORT);
  process.exit(0);
}

const POCKETJS = process.env.POCKETJS_DIR ?? join(import.meta.dir, "../pocketjs");
const APP_MANIFEST = "apps/desk/pocket.json";
const APP_DIR = join(POCKETJS, "apps/desk");
const UI_DIR = env("UI_DIR") ?? join(import.meta.dir, "ui");
const ICONS_DIR = env("ICONS_DIR") ?? join(APP_DIR, "icons");

const LOG_RING: { t: string; msg: string }[] = [];
const MAX_LOGS = 300;
const sseClients = new Set<{ send: (event: string, data: unknown) => void; close: () => void }>();

function emitSse(event: string, data: unknown) {
  for (const c of sseClients) c.send(event, data);
}

const log = (...a: unknown[]) => {
  const t = new Date().toISOString().slice(11, 19);
  const msg = a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ");
  console.log(t, ...a);
  const entry = { t, msg };
  LOG_RING.push(entry);
  if (LOG_RING.length > MAX_LOGS) LOG_RING.shift();
  emitSse("log", entry);
};
/** Chatty lines (DECKD_DEBUG=1). */
const debug = (...a: unknown[]) => {
  if (env("DEBUG")) log(...a);
};

let cfg: DeckConfig = loadConfig().config;
let focus: Focus = newFocus(cfg.focus.minutes);
let paused = false;
let lastHostState: HostState | null = null;
let lastStatusSig = "";
const UI_TOKEN = env("TOKEN") || crypto.randomUUID();

// ---- state ------------------------------------------------------------------

const state = new Map<string, string>(); // key → last encoded line (dedupe)
const blobs = new Map<string, string>(); // key → last encoded blob line
interface Client {
  sock: Socket<{ split: LineSplitter }>;
  ready: boolean;
  /** Bytes the kernel hasn't accepted yet (Bun's write() may be partial). */
  pending: Uint8Array[];
  /** Bundle hash the tablet is running (from hello / our last push). */
  bundle?: string;
}
const clients = new Set<Client>();
const enc = new TextEncoder();

function flush(c: Client) {
  while (c.pending.length > 0) {
    const buf = c.pending[0]!;
    const n = c.sock.write(buf);
    if (n < 0) return; // closed
    if (n < buf.length) {
      c.pending[0] = buf.subarray(n);
      return; // wait for drain()
    }
    c.pending.shift();
  }
}

function send(c: Client, line: string) {
  c.pending.push(enc.encode(line));
  if (c.pending.length === 1) flush(c);
}

function broadcast(line: string) {
  for (const c of clients) if (c.ready) send(c, line);
}

export function setState(k: string, v: unknown) {
  const line = encode({ t: "state", k, v });
  if (state.get(k) === line) return;
  state.set(k, line);
  broadcast(line);
}

function setBlob(k: string, w: number, h: number, rgba: Uint8Array) {
  const line = encode({ t: "blob", k, w, h, b64: Buffer.from(rgba).toString("base64") });
  blobs.set(k, line);
  broadcast(line);
}

// ---- bundle (build + hot reload) ---------------------------------------------

interface Bundle {
  js: Uint8Array;
  pak: Uint8Array;
  hash: string;
  viewport: [number, number];
}
let bundle: Bundle | null = null;

async function build(): Promise<Bundle | null> {
  const t0 = performance.now();
  const r = await $`${process.execPath} pocket compile --target android --manifest ${APP_MANIFEST} --project-root .`
    .cwd(POCKETJS)
    .quiet()
    .nothrow();
  if (r.exitCode !== 0) {
    log("build FAILED:\n" + r.stderr.toString().split("\n").filter((l) => /error|Error/.test(l)).slice(0, 8).join("\n"));
    return null;
  }
  return loadDist(performance.now() - t0);
}

async function loadDist(ms = 0): Promise<Bundle | null> {
  const manifestPath = join(POCKETJS, APP_MANIFEST);
  if (!existsSync(manifestPath)) {
    log("standalone mode: no local pocketjs bundle (hot reload disabled)");
    return null;
  }
  const manifest = await Bun.file(manifestPath).json();
  const out = manifest.app.output as string;
  const jsPath = join(POCKETJS, "dist", `${out}.js`);
  const pakPath = join(POCKETJS, "dist", `${out}.pak`);
  if (!existsSync(jsPath) || !existsSync(pakPath)) {
    log("no compiled pocketjs dist bundle found");
    return null;
  }
  const js = new Uint8Array(await Bun.file(jsPath).arrayBuffer());
  const pak = new Uint8Array(await Bun.file(pakPath).arrayBuffer());
  const viewport = manifest.app.viewport.fixed.logical as [number, number];
  const b = { js, pak, hash: bundleHash(js, pak), viewport };
  log(`bundle ${b.hash} (js ${js.length} B, pak ${pak.length} B${ms ? `, built in ${Math.round(ms)} ms` : ""})`);
  return b;
}

function syncBundle(c: Client) {
  if (c.ready && bundle && c.bundle !== bundle.hash) pushBundle(c, bundle);
}

function pushBundle(c: Client, b: Bundle) {
  c.bundle = b.hash;
  const msg: ToTablet = {
    t: "bundle",
    js: Buffer.from(b.js).toString("base64"),
    pak: Buffer.from(b.pak).toString("base64"),
    viewport: b.viewport,
  };
  send(c, encode(msg));
  log(`→ pushed bundle ${b.hash}`);
}

let rebuildTimer: ReturnType<typeof setTimeout> | undefined;
function watchApp() {
  watch(APP_DIR, { recursive: true }, (_ev, file) => {
    if (!file || !/\.(tsx?|json|png|svg)$/.test(file)) return;
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(async () => {
      log(`change: ${file} → rebuilding`);
      const b = await build();
      if (!b || b.hash === bundle?.hash) return;
      bundle = b;
      for (const c of clients) syncBundle(c);
    }, 250);
  });
}

// ---- actions -------------------------------------------------------------------

/** Session-scoped agent actions; args = { session: id }. Remote sessions dispatch over SSH. */
type SessionActionTarget = { cwd: string; id: string; name: string; remote: boolean; sshHost: string };
const openTermFor = (s: SessionActionTarget) => (s.remote && host.openSshTerminal ? host.openSshTerminal(s.sshHost, s.cwd) : host.openTerminal(s.cwd));
const openEdFor = (s: SessionActionTarget) =>
  s.remote && host.openSshEditor ? host.openSshEditor(s.sshHost, s.cwd, cfg.agents.editor) : host.openEditor(s.cwd, cfg.agents.editor);
const copyFor = async (s: SessionActionTarget) => {
  const text = lastMessage(s.id);
  if (!text) return;
  await host.copy(text);
  const sess = getSession(s.id);
  const label = sess ? (sess.remote ? `${sess.name}@${sess.host}` : sess.name) : "Agent";
  await host.notify(`Copied from ${label}`, text.slice(0, 120));
};
const focusFor = (s: SessionActionTarget) => host.focusClaude(s.cwd, s.remote ? s.sshHost : s.name);

const agentActions: Record<string, (s: SessionActionTarget) => Promise<unknown>> = {
  "agent.terminal": openTermFor,
  "agent.editor": openEdFor,
  "agent.finder": (s) => (s.remote ? openTermFor(s) : host.openFolder(s.cwd)),
  "agent.copy": copyFor,
  "agent.focus": focusFor,
  // legacy aliases
  "claude.terminal": openTermFor,
  "claude.editor": openEdFor,
  "claude.finder": (s) => (s.remote ? openTermFor(s) : host.openFolder(s.cwd)),
  "claude.copy": copyFor,
  "claude.focus": focusFor,
};

/** A tile tap: focus.* builtins drive deckd's own timer; the rest run on the Mac. */
async function runTile(t: Tile, args?: unknown): Promise<{ ok: boolean; error?: string }> {
  if (t.action.type === "builtin" && t.action.id.startsWith("focus.")) {
    focus = focusAction(focus, t.action.id, args, cfg.focus.minutes);
    setState("focus", focusState(focus));
    return { ok: true };
  }
  return runAction(t.action, actions, 30_000, args);
}

/** MUSIC page controls with arguments; each pushes the new music state right away. */
const musicActions: Record<string, (args: any) => Promise<void>> = {
  "music.shuffle": () => host.music.shuffle(),
  "music.repeat": () => host.music.repeat(),
  "music.seek": async (a) => {
    const pos = Number(a?.pos);
    if (Number.isFinite(pos) && pos >= 0) await host.music.seek(pos);
  },
  "music.volume": async (a) => {
    const v = Number(a?.v);
    if (Number.isFinite(v)) await host.music.volume(Math.max(0, Math.min(100, Math.round(v))));
  },
};

/** Actions the tablet sends that need no work here (logged at debug level only). */
const QUIET_ACTIONS = new Set(["sys.window"]); // the tablet picks the window; every window is sent

let settleTimer: ReturnType<typeof setTimeout> | undefined;
async function runTabletAction(id: string, args: any): Promise<void> {
  if (QUIET_ACTIONS.has(id)) return;
  if (id in musicActions) {
    await musicActions[id]!(args);
    await refreshMusic().catch(() => {});
    // players apply property writes asynchronously: look once more shortly after
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => refreshMusic().catch(() => {}), 350);
    return;
  }
  const tile = cfg.tiles.find((t) => t.id === id);
  if (tile) {
    const r = await runTile(tile, args);
    if (!r.ok) log(`tile ${id} failed: ${r.error}`);
    refreshDeck().catch(() => {}); // show the new state (caffeine, mic…) now, not in 5 s
    return;
  }
  if (id === "agent.permit" || id === "agent.answer" || id === "claude.permit" || id === "claude.answer") {
    const p = findPending(String(args?.id ?? ""));
    if (!p) {
      log(`permission ${args?.id} stale`);
      pushAgents();
      return;
    }
    const { d, extra } = tabletDecision(p, args);
    decideById(p.id, d, extra);
    log(`permission ${p.id} ${p.toolRaw} → ${d}${extra?.updatedPermissions ? " +rule" : ""}${args?.answers ? " (answered)" : ""}`);
    pushAgents();
    return;
  }
  if (id in agentActions) {
    const s = getSession(String(args?.session ?? ""));
    if (s && (id.endsWith(".copy") || s.cwd || s.remote)) await agentActions[id]!(s);
    return;
  }
  if (id.startsWith("focus.")) {
    focus = focusAction(focus, id, args, cfg.focus.minutes);
    setState("focus", focusState(focus));
    return;
  }
  const fn = actions[id];
  if (!fn) throw new Error("unknown action");
  await fn(args);
}

// ---- tablet connections --------------------------------------------------------

function onTablet(c: Client, msg: FromTablet) {
  switch (msg.t) {
    case "hello":
      log(`tablet hello: host=${msg.host} abi=${msg.abi} bundle=${msg.bundle}`);
      c.ready = true;
      c.bundle = msg.bundle;
      syncBundle(c);
      for (const line of state.values()) send(c, line);
      for (const line of blobs.values()) send(c, line);
      emitStatus();
      break;
    case "action":
      (QUIET_ACTIONS.has(msg.id) ? debug : log)(`action ${msg.id}${msg.args ? ` ${JSON.stringify(msg.args).slice(0, 80)}` : ""}`);
      runTabletAction(msg.id, msg.args)
        .then(() => (QUIET_ACTIONS.has(msg.id) ? undefined : refreshFast()))
        .catch((e) => log(`action ${msg.id} failed: ${e}`));
      break;
    case "reloaded":
      log(msg.ok ? "tablet reloaded the bundle ✓" : `tablet reload FAILED: ${msg.error}`);
      if (msg.ok) for (const line of [...state.values(), ...blobs.values()]) send(c, line);
      break;
    case "error":
      log(`tablet app error: ${msg.error}`);
      break;
  }
}

Bun.listen<{ split: LineSplitter }>({
  hostname: "127.0.0.1",
  port: PORT,
  socket: {
    open(sock) {
      sock.data = { split: new LineSplitter() };
      const c: Client = { sock, ready: false, pending: [] };
      clients.add(c);
      (sock as any).client = c;
      log("tablet connected");
    },
    data(sock, chunk) {
      const c = (sock as any).client as Client;
      for (const line of sock.data.split.push(chunk.toString())) {
        try {
          onTablet(c, JSON.parse(line));
        } catch (e) {
          log(`bad line from tablet: ${e}`);
        }
      }
    },
    drain(sock) {
      flush((sock as any).client as Client);
    },
    close(sock) {
      clients.delete((sock as any).client);
      log("tablet disconnected");
      emitStatus();
    },
    error(sock, e) {
      log(`socket error: ${e}`);
    },
  },
});

const tabletReady = () => [...clients].some((c) => c.ready);

// ---- HTTP: Agent hooks + the config UI -------------------------------------------

let lanAgentEnabled = false;
let lanAgentBind = "";

// The per-second labels ("ago", the gate countdown) go in a tiny separate key,
// so the ~5 KB agents snapshot is only re-sent when something real changed —
// parsing + reconciling it every second cost the tablet a few ms per push.
function pushAgents() {
  const c = agentsState(Date.now(), currentPending(), allPending(), { lanEnabled: lanAgentEnabled });
  const ago: Record<string, string> = {};
  for (const s of c.sessions as { id: string; ago?: string }[]) {
    ago[s.id] = s.ago ?? "";
    delete s.ago;
  }
  const left = c.pending?.left ?? null;
  if (c.pending) delete (c.pending as { left?: number }).left;
  // per-session countdowns + running-tool timers tick here too
  const held: Record<string, number> = {};
  const run: Record<string, string> = {};
  for (const s of c.sessions as { id: string; held?: { left?: number }; run?: string }[]) {
    if (s.held) {
      held[s.id] = s.held.left ?? 0;
      delete s.held.left;
    }
    run[s.id] = s.run ?? "";
    delete s.run;
  }
  setState("agents", c);
  setState("agentsTick", { ago, left, held, run });
  emitStatus();
}

function statusSnapshot() {
  const cs = agentsState(Date.now(), currentPending(), allPending(), { lanEnabled: lanAgentEnabled });
  const sessions = cs.sessions as { state?: string; host?: string; harness?: string }[];
  const waiting = sessions.filter((x) => x.state === "waiting").length;
  const pending = allPending().length;
  const tabLine = state.get("tablet");
  const tabletInfo = tabLine ? (JSON.parse(tabLine).v as Record<string, unknown>) : null;
  const sysLine = state.get("sys");
  const sysInfo = sysLine ? (JSON.parse(sysLine).v as Record<string, unknown>) : null;
  return {
    tablet: tabletReady(),
    via: tabletVia(),
    paused,
    host: host.name,
    platform: process.platform,
    appMode: env("APP_MODE") === "1",
    panes: cfg.panes,
    approvals: cfg.agents.approvals,
    accent: cfg.accent,
    controls: lastHostState,
    focus: focusState(focus),
    claude: { total: sessions.length, waiting, pending },
    agents: {
      total: sessions.length,
      waiting,
      pending,
      harnesses: cs.harnesses,
      hosts: cs.hosts,
      remote: { ssh: true, lan: lanAgentEnabled, bind: lanAgentBind },
    },
    transport: getTransportSettings(),
    tabletInfo,
    sys: sysInfo ? { cpu: sysInfo.cpu, mem: sysInfo.mem, memUsedGb: sysInfo.memUsedGb, memTotalGb: sysInfo.memTotalGb } : null,
  };
}

function emitStatus(force = false) {
  if (sseClients.size === 0) return;
  const snap = statusSnapshot();
  const sig = JSON.stringify(snap);
  if (!force && sig === lastStatusSig) return;
  lastStatusSig = sig;
  emitSse("status", snap);
}

async function systemdUnitStatus(): Promise<{ active: boolean; enabled: boolean; unitPath: string; execPath: string } | null> {
  if (process.platform !== "linux" || !Bun.which("systemctl")) return null;
  const unitDir = join(process.env.XDG_CONFIG_HOME || join(os.homedir(), ".config"), "systemd", "user");
  const unitPath = join(unitDir, "pocketdeck.service");
  const execPath = env("APP_EXE") || Bun.which("pocketdeck") || "/usr/bin/pocketdeck";
  const [act, en] = await Promise.all([
    $`systemctl --user is-active pocketdeck.service`.quiet().nothrow(),
    $`systemctl --user is-enabled pocketdeck.service`.quiet().nothrow(),
  ]);
  return {
    active: act.stdout.toString().trim() === "active",
    enabled: en.stdout.toString().trim() === "enabled",
    unitPath,
    execPath,
  };
}

export function renderSystemdUnit(execPath: string): string {
  const quoted = /\s/.test(execPath) ? `"${execPath}"` : execPath;
  return `[Unit]
Description=PocketDeck: statusbar companion and deckd host daemon
PartOf=graphical-session.target
After=graphical-session.target

[Service]
Type=simple
ExecStart=${quoted} --background
Restart=on-failure
RestartSec=3

[Install]
WantedBy=graphical-session.target
`;
}

function applyConfig(next: DeckConfig, why: string) {
  cfg = next;
  if (cfg.transport) {
    configureTransports({
      ...(cfg.transport.sshTarget !== undefined ? { sshTarget: cfg.transport.sshTarget } : {}),
      ...(cfg.transport.adb !== undefined ? { adbEnabled: cfg.transport.adb } : {}),
    });
  }
  setState("layout", layoutState(cfg));
  refreshDeck().catch(() => {});
  emitSse("config", { config: cfg, path: CONFIG_PATH });
  emitStatus(true);
  log(`config ${why}: ${cfg.panes.length} panes, ${cfg.tiles.length} tiles, accent ${cfg.accent}`);
}

const MIME: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  woff2: "font/woff2",
  json: "application/json; charset=utf-8",
};
const allowedHost = (h: string | null) => !!h && /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(h);

let navSeq = 0;
async function api(req: Request, url: URL): Promise<Response> {
  // DNS-rebinding + CSRF guard: the token lives only in the page deckd serves (or passed to the Tauri shell).
  const tok = req.headers.get("x-deck-token") ?? (url.pathname === "/api/events" ? url.searchParams.get("token") : null);
  if (tok !== UI_TOKEN) return new Response("forbidden", { status: 403 });
  const path = url.pathname.slice(4);
  if (path === "/events" && req.method === "GET") {
    let clientRef: { send: (event: string, data: unknown) => void; close: () => void } | null = null;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (chunk: string) => {
          try {
            controller.enqueue(enc.encode(chunk));
          } catch {
            cleanup();
          }
        };
        const cleanup = () => {
          if (heartbeat) clearInterval(heartbeat);
          if (clientRef) sseClients.delete(clientRef);
          try {
            controller.close();
          } catch {}
        };
        clientRef = {
          send: (event, data) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
          close: cleanup,
        };
        sseClients.add(clientRef);
        clientRef.send("status", statusSnapshot());
        heartbeat = setInterval(() => write(": ping\n\n"), 20_000);
      },
      cancel() {
        if (heartbeat) clearInterval(heartbeat);
        if (clientRef) sseClients.delete(clientRef);
      },
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      },
    });
  }
  if (path === "/status" && req.method === "GET") return Response.json(statusSnapshot());
  if (path === "/logs" && req.method === "GET") return Response.json({ logs: LOG_RING });
  if (path === "/capabilities" && req.method === "GET") {
    const [items, systemd] = await Promise.all([
      host.capabilities ? host.capabilities().catch(() => []) : Promise.resolve([]),
      systemdUnitStatus().catch(() => null),
    ]);
    return Response.json({
      host: host.name,
      platform: process.platform,
      items,
      transport: getTransportSettings(),
      systemd,
      appMode: env("APP_MODE") === "1",
    });
  }
  if (path === "/config" && req.method === "GET") return Response.json({ config: cfg, path: CONFIG_PATH });
  if (path === "/config" && req.method === "PUT") {
    try {
      const saved = saveConfig(normalizeConfig(await req.json()));
      applyConfig(saved, "saved from UI");
      return Response.json({ config: saved });
    } catch (e) {
      return Response.json({ error: String(e) }, { status: 400 });
    }
  }
  if (path === "/meta")
    return Response.json({
      panes: PANES,
      colors: COLORS,
      icons: ICONS,
      accents: ACCENTS,
      builtins: builtinInfo,
      platform: process.platform,
      host: host.name,
      tablet: tabletReady(),
      via: tabletVia(),
      paused,
      appMode: env("APP_MODE") === "1",
    });
  if (path === "/state") {
    const out: Record<string, unknown> = {};
    for (const [k, line] of state) out[k] = JSON.parse(line).v;
    return Response.json(out);
  }
  if (path === "/screenshot") {
    const png = await tabletScreenshot().catch(() => null);
    if (!png) return new Response("no tablet", { status: 503 });
    return new Response(new Blob([png as Uint8Array<ArrayBuffer>]), { headers: { "content-type": "image/png", "cache-control": "no-store" } });
  }
  if (path === "/control" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { id?: string; args?: unknown };
    const id = String(body.id ?? "");
    if (!id) return Response.json({ ok: false, error: "missing control id" }, { status: 400 });
    try {
      if (id === "claude.approvals.toggle" || id === "agents.approvals.toggle") {
        const nextAgents = { ...cfg.agents, approvals: !cfg.agents.approvals };
        const next = saveConfig({ ...cfg, agents: nextAgents, claude: nextAgents });
        applyConfig(next, "approvals toggled");
        return Response.json({ ok: true, approvals: next.agents.approvals });
      }
      if (id.startsWith("focus.")) {
        focus = focusAction(focus, id, body.args, cfg.focus.minutes);
        setState("focus", focusState(focus));
        emitStatus(true);
        return Response.json({ ok: true, focus: focusState(focus) });
      }
      const fn = actions[id];
      if (!fn) return Response.json({ ok: false, error: `unknown control ${id}` }, { status: 404 });
      await fn(body.args);
      await refreshFast();
      emitStatus(true);
      return Response.json({ ok: true, controls: lastHostState });
    } catch (e) {
      return Response.json({ ok: false, error: String(e) }, { status: 500 });
    }
  }
  if (path === "/daemon/pause" && req.method === "POST") {
    if (!paused) {
      paused = true;
      closeTransports();
      for (const c of clients) try { c.sock.end(); } catch {}
      log("deckd paused");
      emitStatus(true);
    }
    return Response.json({ ok: true, paused });
  }
  if (path === "/daemon/resume" && req.method === "POST") {
    if (paused) {
      paused = false;
      log("deckd resumed");
      await Promise.all([keepAdbReverse(PORT, log), keepSshTunnel(PORT, log), refreshFast()]);
      emitStatus(true);
    }
    return Response.json({ ok: true, paused });
  }
  if (path === "/transport" && req.method === "PUT") {
    const body = (await req.json().catch(() => ({}))) as { sshTarget?: string; adbEnabled?: boolean };
    configureTransports(body);
    const next = saveConfig({
      ...cfg,
      transport: {
        ...(cfg.transport ?? {}),
        ...(typeof body.sshTarget === "string" ? { sshTarget: body.sshTarget.trim() } : {}),
        ...(typeof body.adbEnabled === "boolean" ? { adb: body.adbEnabled } : {}),
      },
    });
    cfg = next;
    if (!paused) await Promise.all([keepAdbReverse(PORT, log), keepSshTunnel(PORT, log)]);
    emitStatus(true);
    return Response.json({ ok: true, transport: getTransportSettings() });
  }
  if (path === "/transport/reconnect" && req.method === "POST") {
    resetSshForReconnect();
    if (!paused) {
      log("reconnecting tablet transports…");
      await Promise.all([keepAdbReverse(PORT, log), keepSshTunnel(PORT, log)]);
    }
    emitStatus(true);
    return Response.json({ ok: true, via: tabletVia() });
  }
  if (path === "/hooks/status" && req.method === "GET") return Response.json(getHooksStatus());
  if (path === "/hooks/install" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { enableGate?: boolean };
    try {
      const status = installHooks(!!body.enableGate);
      log(`claude hooks installed (${status.installedCount}/${status.totalStandard}${status.gateInstalled ? " + permission gate" : ""})`);
      pushAgents();
      return Response.json(status);
    } catch (e) {
      return Response.json({ error: String(e) }, { status: 500 });
    }
  }
  if (path === "/hooks/uninstall" && req.method === "POST") {
    try {
      const status = uninstallHooks();
      log("claude hooks removed");
      pushAgents();
      return Response.json(status);
    } catch (e) {
      return Response.json({ error: String(e) }, { status: 500 });
    }
  }
  if (path === "/agents/harnesses" && req.method === "GET") {
    return Response.json({
      ...getAllHarnessStatus(),
      remote: { sshPort: HOOK_PORT, lan: lanAgentEnabled, bind: lanAgentBind },
    });
  }
  if (path === "/agents/install" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { harness?: string; enableGate?: boolean };
    try {
      const gate = !!body.enableGate;
      if (body.harness === "claude") installHooks(gate);
      else if (body.harness === "agy") installAgyHooks(gate);
      else if (body.harness === "gemini") installGeminiHooks(gate);
      else if (body.harness === "opencode") installOpenCodePlugin(gate);
      else return Response.json({ error: `unknown harness ${body.harness}` }, { status: 400 });
      log(`${body.harness} integration installed${gate ? " (+ gate)" : ""}`);
      pushAgents();
      return Response.json({ ...getAllHarnessStatus(), remote: { sshPort: HOOK_PORT, lan: lanAgentEnabled, bind: lanAgentBind } });
    } catch (e) {
      return Response.json({ error: String(e) }, { status: 500 });
    }
  }
  if (path === "/agents/uninstall" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { harness?: string };
    try {
      if (body.harness === "claude") uninstallHooks();
      else if (body.harness === "agy") uninstallAgyHooks();
      else if (body.harness === "gemini") uninstallGeminiHooks();
      else if (body.harness === "opencode") uninstallOpenCodePlugin();
      else return Response.json({ error: `unknown harness ${body.harness}` }, { status: 400 });
      log(`${body.harness} integration removed`);
      pushAgents();
      return Response.json({ ...getAllHarnessStatus(), remote: { sshPort: HOOK_PORT, lan: lanAgentEnabled, bind: lanAgentBind } });
    } catch (e) {
      return Response.json({ error: String(e) }, { status: 500 });
    }
  }
  if (path === "/agents/test" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { harness?: string; host?: string };
    const harness = normHarness(body.harness, "custom");
    const h = shortHost(body.host, localHostName());
    const sid = `studio-test-${Date.now() % 100000}`;
    onAgentEvent({
      harness,
      host: h,
      sessionId: sid,
      cwd: "/tmp/pocketdeck-test",
      event: "turn_end",
      prompt: "Verify PocketDeck AGENTS pane",
      reply: `Test session from ${harness} on ${h} arrived cleanly.`,
      model: harness === "gemini" ? "gemini-2.5-pro" : "sonnet-4-6",
    });
    pushAgents();
    return Response.json({ ok: true, id: sid });
  }
  if (path === "/systemd/install" && req.method === "POST") {
    if (process.platform !== "linux" || !Bun.which("systemctl")) return Response.json({ ok: false, error: "not linux" }, { status: 400 });
    const unitDir = join(process.env.XDG_CONFIG_HOME || join(os.homedir(), ".config"), "systemd", "user");
    const unitPath = join(unitDir, "pocketdeck.service");
    const execPath = env("APP_EXE") || Bun.which("pocketdeck") || "/usr/bin/pocketdeck";
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(unitPath, renderSystemdUnit(execPath));
    await $`systemctl --user daemon-reload`.quiet().nothrow();
    const en = await $`systemctl --user enable pocketdeck.service`.quiet().nothrow();
    if (en.exitCode !== 0) {
      return Response.json({ ok: false, error: en.stderr.toString().trim() || "systemctl enable failed" }, { status: 500 });
    }
    log(`installed systemd user service: ${unitPath}`);
    return Response.json({ ok: true, systemd: await systemdUnitStatus() });
  }
  if (path === "/tile/test" && req.method === "POST") {
    const t = normalizeConfig({ tiles: [await req.json()] }).tiles[0];
    if (!t) return Response.json({ ok: false, error: "invalid tile" }, { status: 400 });
    return Response.json(await runTile(t));
  }
  if (path === "/nav" && req.method === "POST") {
    const { pane } = (await req.json()) as { pane?: string };
    setState("nav", { pane, seq: ++navSeq });
    return Response.json({ ok: true });
  }
  return new Response("not found", { status: 404 });
}

async function handleAgentEventReq(req: Request): Promise<Response> {
  try {
    const raw = (await req.json()) as Record<string, any>;
    const key = onAgentEvent(raw, Date.now(), { sshHosts: cfg.agents.sshHosts });
    const norm = normalizeAgentEvent(raw);
    if (key && norm && (norm.event === "tool_end" || norm.event === "prompt" || norm.event === "turn_end" || norm.event === "session_end")) {
      dropSession(key); // answered at the computer
    }
    pushAgents();
  } catch {}
  return new Response("ok");
}

async function handleAgentPermissionReq(req: Request, legacyClaude = false): Promise<Response> {
  let raw: Record<string, any>;
  try {
    raw = (await req.json()) as Record<string, any>;
  } catch {
    return new Response("");
  }
  if (legacyClaude && !raw.event && !raw.hook_event_name && !raw.hookEventName) raw.hook_event_name = "PermissionRequest";
  else if (!raw.event && !raw.hook_event_name && !raw.hookEventName) raw.event = "permission";
  else if (
    raw.hookEventName === "BeforeTool" ||
    raw.hook_event_name === "BeforeTool" ||
    raw.hookEventName === "PreToolUse" ||
    raw.hook_event_name === "PreToolUse"
  ) {
    raw._gate = true;
  }
  else if (legacyClaude) raw.hook_event_name = "PermissionRequest";

  const norm = normalizeAgentEvent(raw);
  const harness = norm?.harness ?? (legacyClaude ? "claude" : "custom");
  const key = onAgentEvent(raw, Date.now(), { sshHosts: cfg.agents.sshHosts });
  pushAgents();
  if (!cfg.agents.approvals || !tabletReady() || !key) {
    return new Response(gateResponse(harness, "timeout"), { headers: { "content-type": "application/json" } });
  }
  const rawTool = norm?.tool?.name ?? String(raw.tool_name ?? "");
  // questions and plans take longer to read than a yes/no
  const slow = rawTool === "AskUserQuestion" || rawTool === "ExitPlanMode";
  const ms = slow ? Math.max(cfg.agents.approvalTimeoutSec, 50) * 1000 : cfg.agents.approvalTimeoutSec * 1000;
  const gateInput = {
    ...raw,
    _sessionKey: key,
    harness,
    tool_name: rawTool,
    tool_input: norm?.tool?.input ?? raw.tool_input ?? {},
  };
  const { d, extra } = await holdFull(gateInput, ms, pushAgents);
  log(`permission [${harness}] ${rawTool} → ${d}`);
  if (d !== "timeout") {
    permissionDecided(key);
    pushAgents();
  }
  return new Response(gateResponse(harness, d, extra), { headers: { "content-type": "application/json" } });
}

async function handleAgentUsageReq(req: Request): Promise<Response> {
  try {
    const raw = (await req.json()) as Record<string, any>;
    const usage = parseUsagePayload(raw.usage ?? raw, typeof raw.model === "string" ? raw.model : undefined);
    if (!usage) return new Response("no usage", { status: 400 });
    recordPushedUsage({
      harness: normHarness(raw.harness, "custom"),
      host: shortHost(raw.host ?? raw._host, localHostName()),
      project: typeof raw.project === "string" && raw.project.trim() ? raw.project.trim() : "session",
      sessionId: typeof raw.sessionId === "string" ? raw.sessionId : typeof raw.session_id === "string" ? raw.session_id : "",
      usage,
    });
    setState("usage", usageState());
    return new Response("ok");
  } catch {
    return new Response("bad json", { status: 400 });
  }
}

Bun.serve({
  hostname: "127.0.0.1",
  port: HOOK_PORT,
  idleTimeout: 60, // the permission gate holds requests up to ~55 s
  async fetch(req) {
    const url = new URL(req.url);
    if (!allowedHost(req.headers.get("host"))) return new Response("bad host", { status: 421 });
    if (req.method === "POST" && (url.pathname === "/agent" || url.pathname === "/claude")) {
      return handleAgentEventReq(req);
    }
    if (req.method === "POST" && (url.pathname === "/agent/permission" || url.pathname === "/claude/permission")) {
      return handleAgentPermissionReq(req, url.pathname === "/claude/permission");
    }
    if (req.method === "POST" && url.pathname === "/agent/usage") {
      return handleAgentUsageReq(req);
    }
    if (url.pathname === "/health") return Response.json({ clients: clients.size, bundle: bundle?.hash, lan: lanAgentEnabled });
    if (url.pathname.startsWith("/api/")) return api(req, url);
    // the tablet's baked deck icons, for the studio's preview
    const icon = /^\/icons\/([a-z-]+-(?:32|48)[ld]\.svg)$/.exec(url.pathname);
    if (icon) {
      const f = Bun.file(join(ICONS_DIR, icon[1]!));
      return (await f.exists())
        ? new Response(f, { headers: { "content-type": MIME.svg!, "cache-control": "max-age=3600" } })
        : new Response("not found", { status: 404 });
    }
    if (url.pathname === "/" || url.pathname === "/ui" || url.pathname.startsWith("/ui/")) {
      const rel = url.pathname === "/" || url.pathname === "/ui" || url.pathname === "/ui/" ? "index.html" : url.pathname.slice(4);
      if (rel.includes("..")) return new Response("no", { status: 400 });
      const f = Bun.file(join(UI_DIR, rel));
      if (!(await f.exists())) return new Response("not found", { status: 404 });
      const ext = rel.split(".").pop() ?? "";
      if (rel === "index.html") {
        const html = (await f.text()).replace("__DECK_TOKEN__", UI_TOKEN);
        return new Response(html, { headers: { "content-type": MIME.html!, "cache-control": "no-store" } });
      }
      return new Response(f, { headers: { "content-type": MIME[ext] ?? "application/octet-stream", "cache-control": "no-store" } });
    }
    return new Response("not found", { status: 404 });
  },
});

// ---- providers -----------------------------------------------------------------------

let lastTrack: string | undefined;
async function refreshMusic() {
  const m = await host.music.read();
  setState("music", m);
  if (m.trackId && m.trackId !== lastTrack) {
    lastTrack = m.trackId;
    const art = await host.music.artwork(256);
    if (art) setBlob("music.art", 256, 256, art);
  }
}

const KIND: Record<string, string> = { builtin: "action", shell: "shell", app: "app", url: "link", applescript: "script", shortcut: "shortcut" };
async function refreshDeck() {
  const mac = await readHostState();
  lastHostState = mac;
  const waiting = (agentsState(Date.now(), currentPending()).sessions as { state?: string }[]).filter((x) => x.state === "waiting").length;
  const list = cfg.tiles.map((t) => {
    const b = t.action.type === "builtin" ? t.action.id : "";
    const live = mac && builtinState[b] ? builtinState[b](mac) : {};
    if (b === "open.claude" && waiting > 0) Object.assign(live, { sub: `${waiting} waiting`, on: true });
    const { action: _a, ...look } = t;
    return {
      ...look,
      ...live,
      sub: live.sub ?? t.sub,
      kind: KIND[t.action.type] ?? "action",
      // the tablet reads desk.focus itself: it ticks every second, the deck every 5
      ...(b.startsWith("focus.") ? { live: "focus" } : {}),
    };
  });
  setState("deck", { tiles: list });
  emitStatus();
}

async function refreshFast() {
  await Promise.all([refreshDeck(), refreshMusic()]);
}

onAlert((a) => {
  log(`agent alert [${a.harness}]: ${a.name} — ${a.reason}`);
  if (cfg.agents.sound) host.sound().catch(() => {});
});

onAgentUsage((rec) => {
  recordPushedUsage(rec);
  setState("usage", usageState());
});

function startLanAgentListener() {
  const res = validateAgentListener(env("AGENT_BIND"), env("AGENT_TOKEN"));
  if (!res.ok) {
    if (res.error) log(`agent listener: ${res.error}`);
    return;
  }
  const { spec, token } = res;
  Bun.serve({
    hostname: spec.hostname,
    port: spec.port,
    idleTimeout: 60,
    async fetch(req) {
      if (token && !checkBearerToken(req.headers.get("authorization"), token)) {
        return new Response("unauthorized", { status: 401 });
      }
      const url = new URL(req.url);
      if (req.method === "POST" && (url.pathname === "/agent" || url.pathname === "/claude")) return handleAgentEventReq(req);
      if (req.method === "POST" && (url.pathname === "/agent/permission" || url.pathname === "/claude/permission")) {
        return handleAgentPermissionReq(req, url.pathname === "/claude/permission");
      }
      if (req.method === "POST" && url.pathname === "/agent/usage") return handleAgentUsageReq(req);
      if (url.pathname === "/health") return Response.json({ ok: true, clients: clients.size });
      return new Response("not found", { status: 404 });
    },
  });
  lanAgentEnabled = true;
  lanAgentBind = `${spec.hostname}:${spec.port}`;
  log(`agent LAN listener on http://${lanAgentBind} (bearer auth ${token ? "on" : "off (loopback)"}; Deck Studio stays 127.0.0.1-only)`);
}

async function main() {
  const noWatch = !!env("NO_WATCH") || env("APP_MODE") === "1" || !existsSync(APP_DIR);
  bundle = noWatch ? await loadDist() : await build();
  for (const c of clients) syncBundle(c); // tablets that connected mid-build
  if (!noWatch) watchApp();
  log(`deckd on ${host.name}`);
  log(`deckd listening on 127.0.0.1:${PORT} (tablet) and :${HOOK_PORT} (hooks, config UI at http://127.0.0.1:${HOOK_PORT}/)`);
  startLanAgentListener();
  const loaded = loadConfig();
  if (loaded.error) log(`config: ${loaded.error} — using defaults`);
  applyConfig(loaded.config, "loaded");
  watchConfig(() => {
    const r = loadConfig();
    if (r.error) return log(`config reload failed: ${r.error}`);
    if (JSON.stringify(r.config) !== JSON.stringify(cfg)) applyConfig(r.config, "changed on disk");
  });

  const remoteLoaded = loadRemoteUsage();
  if (remoteLoaded > 0) log(`usage: restored ${remoteLoaded} persisted remote/multi-harness entries`);

  setInterval(() => setState("clock", clockState()), 1000);
  setInterval(() => sysState().then((s) => setState("sys", s)).catch(() => {}), 2000);
  setInterval(() => hostState().then((h) => setState("host", h)).catch(() => {}), 2000);
  setInterval(() => refreshMusic().catch(() => {}), 1000);
  setInterval(() => refreshDeck().catch(() => {}), 5000); // backstop: host.watch() reports most changes at once
  host.watch?.(() => refreshDeck().catch(() => {}));
  setInterval(() => pollTranscripts().then(pushAgents).catch(() => {}), 3000);
  setInterval(() => pushAgents(), 1000); // "ago" labels + the gate countdown
  setInterval(() => scanUsage().then(() => setState("usage", usageState())).catch(() => {}), 30_000);
  setInterval(() => {
    const [f, finished] = focusTick(focus);
    focus = f;
    setState("focus", focusState(focus));
    if (finished) host.notify("Focus", "Time is up — take a break.").catch(() => {});
  }, 1000);
  setInterval(() => { if (!paused) keepAdbReverse(PORT, log).catch(() => {}); }, 3000);
  setInterval(() => { if (!paused) keepSshTunnel(PORT, log).catch(() => {}); }, 3000);
  // how the tablet reaches us (deckd listens on loopback only: through the ssh tunnel or adb reverse), for BOARD
  setInterval(() => {
    setState("link", { via: tabletVia() });
    emitStatus();
  }, 2000);
  setInterval(async () => {
    const t = await readTablet().catch(() => null);
    if (t) setState("tablet", t);
  }, 30_000); // battery/RAM move slowly; each probe wakes system_server (dumpsys)

  setState("clock", clockState());
  setState("focus", focusState(focus));
  hostState().then((h) => setState("host", h)).catch(() => {});
  readTablet().then((t) => t && setState("tablet", t)).catch(() => {});
  pushAgents();
  scanUsage()
    .then(() => setState("usage", usageState()))
    .catch(() => {});
  await Promise.all([refreshFast(), keepAdbReverse(PORT, log), keepSshTunnel(PORT, log)]);
  setState("link", { via: tabletVia() });
  // a tablet found on the first pass is worth its vitals right away
  if (tabletVia()) readTablet().then((t) => t && setState("tablet", t)).catch(() => {});
}

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    host.cleanup?.();
    closeTransports();
    process.exit(0);
  });

await main();
