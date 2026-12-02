// Multi-harness & multi-machine agent token usage.
//
// Sources:
//   1. Local Claude Code transcripts (~/.claude/projects/*/*.jsonl), tailed incrementally.
//   2. Local Gemini CLI chats (~/.gemini/tmp/*/chats/session-*.json), scanned when mtime changes.
//   3. Live pushed usage from remote SSH/LAN hooks, OpenCode, Gemini CLI, or POST /agent/usage,
//      persisted in a small 7-day rolling JSONL ledger (`usage-remote.jsonl`, git-ignored).
//
// Today's assistant messages bucket by local hour (`Day`); every message also lands in a
// per-day total for the 7-day view (`Week`), alongside per-harness and per-host breakdowns.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { TranscriptTail, type AssistantEntry } from "./transcript.ts";
import { localHostName, type AgentUsageEvent, type HarnessId } from "./harnesses.ts";
import { CONFIG_PATH } from "../deckconfig.ts";
import { env } from "../env.ts";

const ROOT = process.env.CLAUDE_PROJECTS ?? join(process.env.HOME ?? "", ".claude/projects");
const GEMINI_TMP = process.env.GEMINI_TMP ?? join(process.env.HOME ?? "", ".gemini/tmp");
/** Store next to deck.config.json so compiled app-mode binaries write to the OS config dir, not /$bunfs. */
export const REMOTE_USAGE_PATH = env("REMOTE_USAGE") ?? join(dirname(CONFIG_PATH), "usage-remote.jsonl");

interface Day {
  key: string; // yyyy-mm-dd local
  hourOut: number[]; // output tokens per hour
  hourMsgs: number[];
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  messages: number;
  sessions: Set<string>;
  projects: Map<string, number>; // project (or project@host) → output tokens
  projectHosts: Map<string, { project: string; host: string; out: number }>;
  models: Map<string, number>;
  byHarness: Map<string, number>;
  byHost: Map<string, number>;
  seen: Set<string>;
}

const dayKey = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
};
function newDay(key: string): Day {
  return {
    key,
    hourOut: new Array(24).fill(0),
    hourMsgs: new Array(24).fill(0),
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    messages: 0,
    sessions: new Set(),
    projects: new Map(),
    projectHosts: new Map(),
    models: new Map(),
    byHarness: new Map(),
    byHost: new Map(),
    seen: new Set(),
  };
}
let day = newDay(dayKey(Date.now()));

// ---- the last 7 days ------------------------------------------------------------------

export const WEEK_DAYS = 7;
interface DayTotal {
  out: number;
  projects: Map<string, number>;
  projectHosts: Map<string, { project: string; host: string; out: number }>;
  byHarness: Map<string, number>;
  byHost: Map<string, number>;
  seen: Set<string>;
}
/** dayKey → that day's output tokens, overall and per project/harness/host. */
export type Week = Map<string, DayTotal>;
export const newWeek = (): Week => new Map();
let week = newWeek();

/** Local midnight `n` days before `now`'s. */
const dayStart = (now: number, n = 0) => {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - n);
  return d.getTime();
};

export interface UsageMeta {
  harness?: HarnessId;
  host?: string;
}

/** Fold one assistant entry into the week, deduped per message id (exported for tests). */
export function addWeekEntry(w: Week, e: AssistantEntry, project: string, meta?: UsageMeta): void {
  if (!e.at) return;
  const key = dayKey(e.at);
  let t = w.get(key);
  if (!t) {
    t = { out: 0, projects: new Map(), projectHosts: new Map(), byHarness: new Map(), byHost: new Map(), seen: new Set() };
    w.set(key, t);
  }
  const harness = meta?.harness ?? "claude";
  const host = meta?.host ?? localHostName();
  const dedupeKey = e.id.includes(":") ? e.id : `${harness}:${host}:${e.id}`;
  if (t.seen.has(dedupeKey)) return;
  t.seen.add(dedupeKey);
  t.out += e.usage.output;
  t.projects.set(project, (t.projects.get(project) ?? 0) + e.usage.output);
  const phKey = `${project}\0${host}`;
  const prev = t.projectHosts.get(phKey);
  t.projectHosts.set(phKey, { project, host, out: (prev?.out ?? 0) + e.usage.output });
  t.byHarness.set(harness, (t.byHarness.get(harness) ?? 0) + e.usage.output);
  t.byHost.set(host, (t.byHost.get(host) ?? 0) + e.usage.output);
}

/** Drop days that fell out of the window. */
function pruneWeek(w: Week, now: number) {
  const keep = new Set(Array.from({ length: WEEK_DAYS }, (_, i) => dayKey(dayStart(now, i))));
  for (const k of w.keys()) if (!keep.has(k)) w.delete(k);
}

const DOW = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MAX_PROJECTS = 12;

/** { name, out "12.3k", pct share of the total } sorted by output, largest first. */
function breakdownList(m: Map<string, number>, max = MAX_PROJECTS) {
  const total = [...m.values()].reduce((a, b) => a + b, 0);
  return [...m.entries()]
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([name, v]) => ({ name, out: kfmt(v), pct: total > 0 ? Math.round((v / total) * 100) : 0 }));
}

function projectHostList(ph: Map<string, { project: string; host: string; out: number }>, hostCount: number, localHost: string) {
  const merged = new Map<string, number>();
  for (const { project, host, out } of ph.values()) {
    const label = hostCount > 1 && host !== localHost ? `${project}@${host}` : project;
    merged.set(label, (merged.get(label) ?? 0) + out);
  }
  return breakdownList(merged);
}

/** days[7] (oldest first, today last) and projects7d (exported for tests). */
export function weekState(w: Week, now = Date.now(), localHost = localHostName()) {
  const days = [];
  const projectHosts = new Map<string, { project: string; host: string; out: number }>();
  const byHarness = new Map<string, number>();
  const byHost = new Map<string, number>();
  for (let i = WEEK_DAYS - 1; i >= 0; i--) {
    const start = dayStart(now, i);
    const t = w.get(dayKey(start));
    days.push({ d: DOW[new Date(start).getDay()]!, out: t?.out ?? 0 });
    for (const [k, v] of t?.projectHosts ?? []) {
      const prev = projectHosts.get(k);
      projectHosts.set(k, { project: v.project, host: v.host, out: (prev?.out ?? 0) + v.out });
    }
    for (const [h, v] of t?.byHarness ?? []) byHarness.set(h, (byHarness.get(h) ?? 0) + v);
    for (const [h, v] of t?.byHost ?? []) byHost.set(h, (byHost.get(h) ?? 0) + v);
  }
  return {
    days,
    projects7d: projectHostList(projectHosts, byHost.size, localHost),
    byHarness7d: breakdownList(byHarness, 6),
    byHost7d: breakdownList(byHost, 6),
  };
}

/** Every transcript tailed (path → tail), kept across midnight so nothing is read twice. */
const tails = new Map<string, TranscriptTail>();
/** Gemini chat files already scanned (path → mtimeMs). */
const geminiScanned = new Map<string, number>();

/** Fold one assistant entry into the day (exported for tests). */
export function addEntry(d: Day, e: AssistantEntry, project: string, meta?: UsageMeta): void {
  if (!e.at || dayKey(e.at) !== d.key) return;
  const harness = meta?.harness ?? "claude";
  const host = meta?.host ?? localHostName();
  const dedupeKey = e.id.includes(":") ? e.id : `${harness}:${host}:${e.id}`;
  if (d.seen.has(dedupeKey)) return;
  d.seen.add(dedupeKey);
  const h = new Date(e.at).getHours();
  d.hourOut[h]! += e.usage.output;
  d.hourMsgs[h]!++;
  d.input += e.usage.input;
  d.output += e.usage.output;
  d.cacheRead += e.usage.cacheRead;
  d.cacheWrite += e.usage.cacheWrite;
  d.messages++;
  if (e.sessionId) d.sessions.add(e.sessionId);
  d.projects.set(project, (d.projects.get(project) ?? 0) + e.usage.output);
  const phKey = `${project}\0${host}`;
  const prev = d.projectHosts.get(phKey);
  d.projectHosts.set(phKey, { project, host, out: (prev?.out ?? 0) + e.usage.output });
  d.byHarness.set(harness, (d.byHarness.get(harness) ?? 0) + e.usage.output);
  d.byHost.set(host, (d.byHost.get(host) ?? 0) + e.usage.output);
  if (e.model && !e.model.startsWith("<")) d.models.set(e.model, (d.models.get(e.model) ?? 0) + 1);
}
export const __newDay = newDay;

export interface RemoteUsageLine {
  harness: HarnessId;
  host: string;
  project: string;
  sessionId: string;
  id: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  at: number;
}

/** Ingest pushed usage from a remote hook, Gemini CLI, OpenCode, or POST /agent/usage. */
export function recordPushedUsage(
  rec: { harness: HarnessId; host: string; project: string; sessionId: string; usage: AgentUsageEvent },
  opts?: { persistPath?: string | null; now?: number },
): void {
  const now = opts?.now ?? Date.now();
  const key = dayKey(now);
  if (key !== day.key) day = newDay(key);
  pruneWeek(week, now);

  const at = rec.usage.at || now;
  const id = rec.usage.id || `${rec.sessionId}-${at}-${rec.usage.output}`;
  const entry: AssistantEntry = {
    id,
    model: rec.usage.model ?? "",
    usage: {
      input: rec.usage.input || 0,
      output: rec.usage.output || 0,
      cacheRead: rec.usage.cacheRead || 0,
      cacheWrite: rec.usage.cacheWrite || 0,
    },
    text: "",
    at,
    sessionId: rec.sessionId,
  };
  const dedupeKey = `${rec.harness}:${rec.host}:${id}`;
  const alreadyDay = day.seen.has(dedupeKey);
  const alreadyWeek = week.get(dayKey(at))?.seen.has(dedupeKey) ?? false;

  addEntry(day, entry, rec.project, { harness: rec.harness, host: rec.host });
  addWeekEntry(week, entry, rec.project, { harness: rec.harness, host: rec.host });

  const persistPath = opts?.persistPath === undefined ? REMOTE_USAGE_PATH : opts.persistPath;
  if (persistPath && !alreadyDay && !alreadyWeek) {
    try {
      mkdirSync(dirname(persistPath), { recursive: true });
      const line: RemoteUsageLine = {
        harness: rec.harness,
        host: rec.host,
        project: rec.project,
        sessionId: rec.sessionId,
        id,
        model: entry.model,
        input: entry.usage.input,
        output: entry.usage.output,
        cacheRead: entry.usage.cacheRead,
        cacheWrite: entry.usage.cacheWrite,
        at,
      };
      appendFileSync(persistPath, JSON.stringify(line) + "\n");
    } catch {}
  }
}

/** Load and compact the persisted 7-day rolling usage ledger on startup. */
export function loadRemoteUsage(path = REMOTE_USAGE_PATH, now = Date.now()): number {
  const key = dayKey(now);
  if (key !== day.key) day = newDay(key);
  pruneWeek(week, now);
  if (!existsSync(path)) return 0;
  const since = dayStart(now, WEEK_DAYS - 1);
  const kept: string[] = [];
  let loaded = 0;
  try {
    const raw = readFileSync(path, "utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as RemoteUsageLine;
        if (!r || typeof r.at !== "number" || r.at < since) continue;
        recordPushedUsage(
          {
            harness: r.harness || "custom",
            host: r.host || localHostName(),
            project: r.project || "session",
            sessionId: r.sessionId || "",
            usage: {
              id: r.id,
              model: r.model,
              input: Number(r.input) || 0,
              output: Number(r.output) || 0,
              cacheRead: Number(r.cacheRead) || 0,
              cacheWrite: Number(r.cacheWrite) || 0,
              at: r.at,
            },
          },
          { persistPath: null, now },
        );
        kept.push(line);
        loaded++;
      } catch {}
    }
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, kept.length ? kept.join("\n") + "\n" : "");
    renameSync(tmp, path);
  } catch {}
  return loaded;
}

/** Pretty project name from the dir (-Users-me-lenovo-tab → lenovo-tab). */
export function projectName(dir: string): string {
  const parts = dir.split("-").filter(Boolean);
  const home = (process.env.HOME ?? "").split("/").filter(Boolean);
  let i = 0;
  while (i < home.length && parts[i] === home[i]) i++;
  const rest = parts.slice(i);
  if (rest[0] === "Documents" || rest[0] === "src" || rest[0] === "code") rest.shift();
  return rest.join("-") || dir;
}

/** Parse a local Gemini CLI session JSON file into AssistantEntry rows (fails soft). */
export function parseGeminiSessionFile(rawJson: string): AssistantEntry[] {
  let obj: any;
  try {
    obj = JSON.parse(rawJson);
  } catch {
    return [];
  }
  const msgs = Array.isArray(obj?.messages) ? obj.messages : [];
  const sid = String(obj?.sessionId ?? obj?.id ?? "gemini");
  const out: AssistantEntry[] = [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (!m || typeof m !== "object") continue;
    const role = String(m.type ?? m.role ?? "").toLowerCase();
    if (role !== "gemini" && role !== "model" && role !== "assistant") continue;
    const tk = m.tokens ?? m.usageMetadata ?? m.usage;
    if (!tk || typeof tk !== "object") continue;
    const input = Number(tk.input ?? tk.promptTokenCount ?? 0) || 0;
    const output = Number(tk.output ?? tk.candidatesTokenCount ?? 0) || 0;
    const cacheRead = Number(tk.cached ?? tk.cachedContentTokenCount ?? 0) || 0;
    if (input + output + cacheRead === 0) continue;
    const at = m.timestamp ? Date.parse(m.timestamp) || 0 : obj?.startTime ? Date.parse(obj.startTime) || 0 : 0;
    out.push({
      id: String(m.id ?? `${sid}-m${i}`),
      model: String(m.model ?? obj?.model ?? "gemini"),
      usage: { input, output, cacheRead, cacheWrite: 0 },
      text: typeof m.content === "string" ? m.content : "",
      at,
      sessionId: sid,
    });
  }
  return out;
}

function scanLocalGemini(since: number, host: string): void {
  let projDirs: string[] = [];
  try {
    projDirs = readdirSync(GEMINI_TMP);
  } catch {
    return;
  }
  for (const pd of projDirs) {
    const chatsDir = join(GEMINI_TMP, pd, "chats");
    let files: string[] = [];
    try {
      files = readdirSync(chatsDir).filter((f) => f.endsWith(".json"));
    } catch {
      continue;
    }
    for (const f of files) {
      const path = join(chatsDir, f);
      let mtime = 0;
      try {
        mtime = statSync(path).mtimeMs;
      } catch {
        continue;
      }
      if (mtime < since || geminiScanned.get(path) === mtime) continue;
      geminiScanned.set(path, mtime);
      try {
        const entries = parseGeminiSessionFile(readFileSync(path, "utf8"));
        const proj = pd.length > 16 && /^[0-9a-f]{16,}$/i.test(pd) ? "gemini" : pd;
        for (const e of entries) {
          addEntry(day, e, proj, { harness: "gemini", host });
          addWeekEntry(week, e, proj, { harness: "gemini", host });
        }
      } catch {}
    }
  }
}

export async function scanUsage(now = Date.now()): Promise<void> {
  const key = dayKey(now);
  if (key !== day.key) day = newDay(key);
  pruneWeek(week, now);
  const since = dayStart(now, WEEK_DAYS - 1);
  const host = localHostName();

  // 1. Local Gemini CLI chats (best-effort)
  scanLocalGemini(since, host);

  // 2. Local Claude Code transcripts
  let dirs: string[] = [];
  try {
    dirs = readdirSync(ROOT);
  } catch {
    return;
  }
  const live = new Set<string>();
  for (const dir of dirs) {
    let files: string[] = [];
    try {
      files = readdirSync(join(ROOT, dir)).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    const project = projectName(dir);
    for (const f of files) {
      const path = join(ROOT, dir, f);
      try {
        if (statSync(path).mtimeMs < since) continue;
      } catch {
        continue;
      }
      live.add(path);
      let tail = tails.get(path);
      if (!tail) {
        tail = new TranscriptTail(path);
        tails.set(path, tail);
      }
      await tail
        .poll((e) => {
          addEntry(day, e, project, { harness: "claude", host });
          addWeekEntry(week, e, project, { harness: "claude", host });
        })
        .catch(() => false);
    }
  }
  // transcripts untouched for a week (or deleted) are done with
  for (const p of tails.keys()) if (!live.has(p)) tails.delete(p);
  pruneWeek(week, now);
}

const kfmt = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}m` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : `${n}`);

export function usageState(now = Date.now(), localHost = localHostName()) {
  const d = day;
  const peak = Math.max(1, ...d.hourOut);
  const wk = weekState(week, now, localHost);
  return {
    hour: new Date(now).getHours(),
    /** 0..8 per hour, for ASCII bars */
    bars: d.hourOut.map((v) => (v === 0 ? 0 : Math.max(1, Math.round((v / peak) * 8)))),
    peak: kfmt(peak),
    output: kfmt(d.output),
    input: kfmt(d.input + d.cacheRead + d.cacheWrite),
    cacheHit: d.input + d.cacheRead + d.cacheWrite > 0 ? Math.round((d.cacheRead / (d.input + d.cacheRead + d.cacheWrite)) * 100) : 0,
    messages: d.messages,
    sessions: d.sessions.size,
    /** output tokens in the last 60 minutes (rough "rate") */
    lastHour: kfmt(d.hourOut[new Date(now).getHours()]!),
    /** pct = share of today's output (the page sums them for "+N more") */
    projects: projectHostList(d.projectHosts, d.byHost.size, localHost),
    byHarness: breakdownList(d.byHarness, 6),
    byHost: breakdownList(d.byHost, 6),
    harnesses: [...d.byHarness.keys()],
    hosts: [...d.byHost.keys()],
    model: [...d.models.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]?.replace(/^claude-/, "").replace(/^models\//, "") ?? "",
    ...wk,
  };
}

export function __resetUsage(now = Date.now()): void {
  day = newDay(dayKey(now));
  week = newWeek();
  tails.clear();
  geminiScanned.clear();
}
