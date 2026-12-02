// Multi-machine, multi-harness coding agent tracker.
//
// Fed by POST /agent (and legacy POST /claude) from Claude Code hooks, Gemini
// CLI hooks, OpenCode plugins, or any custom webhook — locally or from remote
// SSH / LAN machines. Per session we track: harness, host, remote status,
// state, prompts, tool-call timeline with durations, pending permission/plan/
// question requests, context/token usage, and the latest assistant reply.

import { basename } from "node:path";
import { TranscriptTail, zeroUsage, type Usage } from "./transcript.ts";
import {
  detectInstalledHarnesses,
  localHostName,
  normalizeAgentEvent,
  type AgentEvent,
  type AgentQuestion,
  type AgentUsageEvent,
  type HarnessId,
} from "./harnesses.ts";

export type SessionState = "working" | "waiting" | "done" | "idle";
export type Question = AgentQuestion;

export interface ToolCall {
  id: string;
  tool: string;
  /** Raw tool name + a plain-language sentence for the "now" card. */
  raw: string;
  act: string;
  /** Second line under the sentence: "$ bun test", "Edit · agents.ts". */
  sub: string;
  summary: string;
  at: number;
  ms?: number;
  ok?: boolean;
  /** ms is an estimate (closed by the next event, no tool_end seen). */
  est?: boolean;
}

export interface Session {
  /** Internal scoped key (matches raw session_id for local Claude; namespaced for remote / other harnesses). */
  id: string;
  /** Raw session id as reported by the harness. */
  rawId: string;
  harness: HarnessId;
  host: string;
  /** SSH host alias to reach this machine (defaults to `host`). */
  sshHost: string;
  remote: boolean;
  name: string;
  cwd: string;
  state: SessionState;
  detail: string;
  updated: number;
  started: number;
  prompts: { text: string; at: number }[];
  tools: ToolCall[];
  promptCount: number;
  toolCount: number;
  failCount: number;
  byTool: Record<string, number>;
  permission?: { tool: string; summary: string; at: number };
  subagents: number;
  transcript?: string;
  /** Direct reply pushed by remote hooks / Gemini / OpenCode (takes precedence when no local tail). */
  replyText?: string;
  model?: string;
  context?: number;
  contextLimit?: number;
  usageTotal: Usage;
  seenUsage: Map<string, Usage>;
  /** A multiple-choice question the agent is asking. */
  question?: Question[];
  /** A plan waiting for approval. */
  plan?: string;
  turnStart?: number;
  turnEnd?: number;
  /** Files edited/written since the last prompt. */
  changed: string[];
}

export interface PushedUsageRecord {
  harness: HarnessId;
  host: string;
  project: string;
  sessionId: string;
  usage: AgentUsageEvent;
}

const sessions = new Map<string, Session>();
const tails = new Map<string, TranscriptTail>();
const STALE_MS = 3 * 60 * 60 * 1000;
const MAX_TOOLS = 14;
const MAX_PROMPTS = 6;

/** Bumped every time a session newly needs the user (tablet flashes on change). */
let alert = { seq: 0, session: "", name: "", harness: "claude" as HarnessId, host: "", remote: false, reason: "", at: 0 };
const alertListeners: ((a: typeof alert) => void)[] = [];
export const onAlert = (fn: (a: typeof alert) => void) => alertListeners.push(fn);

const usageListeners: ((u: PushedUsageRecord) => void)[] = [];
export const onAgentUsage = (fn: (u: PushedUsageRecord) => void) => usageListeners.push(fn);

const clip = (s: unknown, n = 120) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, n) : "");
const short = (p: unknown) => (typeof p === "string" && p ? basename(p) : "");

/** Compute the internal session map key. Local Claude sessions keep their raw
 *  id so existing single-host callers & tests match verbatim; remote hosts and
 *  non-Claude harnesses are namespaced so identical session ids never collide. */
export function sessionKey(harness: HarnessId, host: string, rawId: string, localHost = localHostName()): string {
  const remote = host !== localHost;
  if (!remote && harness === "claude") return rawId;
  return `${harness}:${host}:${rawId}`;
}

/** Normalize common tool names across Claude Code, Antigravity (agy), Gemini CLI, and OpenCode. */
function canonicalToolKind(tool: string): string {
  const l = tool.toLowerCase();
  if (l === "bash" || l === "run_shell_command" || l === "run_command" || l === "shell" || l === "exec") return "bash";
  if (l === "read" || l === "read_file" || l === "read_many_files" || l === "view_file") return "read";
  if (l === "edit" || l === "multiedit" || l === "notebookedit" || l === "replace" || l === "edit_file" || l === "patch") return "edit";
  if (l === "write" || l === "write_file" || l === "create_file") return "write";
  if (l === "grep" || l === "grep_search" || l === "search_file_content" || l === "ripgrep") return "grep";
  if (l === "glob" || l === "list_directory" || l === "find_files") return "glob";
  if (l === "webfetch" || l === "web_fetch") return "webfetch";
  if (l === "websearch" || l === "web_search" || l === "search_web" || l === "google_web_search") return "websearch";
  if (l === "task" || l === "agent" || l === "delegate_to_agent" || l === "invoke_subagent") return "agent";
  if (l === "todowrite" || l === "todo_write" || l === "write_todos" || l === "update_steps") return "todo";
  if (l === "askuserquestion" || l === "ask_user" || l === "ask_question") return "ask";
  if (l === "exitplanmode" || l === "exit_plan_mode") return "plan";
  return "";
}

/** One-line human summary of a tool call's input. */
export function summarizeTool(tool: string, input: any): string {
  const i = input && typeof input === "object" ? input : {};
  switch (canonicalToolKind(tool)) {
    case "bash":
      return clip(i.toolSummary || i.description || i.CommandLine || i.command || i.cmd, 70);
    case "read":
    case "write":
    case "edit":
      return short(i.Path ?? i.file_path ?? i.filePath ?? i.path ?? i.notebook_path ?? i.target_file);
    case "grep":
      return clip(`/${i.pattern ?? i.query ?? ""}/${i.path ? ` in ${short(i.path)}` : ""}`, 70);
    case "glob":
      return clip(i.pattern ?? i.path, 70);
    case "webfetch":
      try {
        return new URL(i.url).host;
      } catch {
        return clip(i.url, 70);
      }
    case "websearch":
      return clip(i.query, 70);
    case "agent":
      return clip(i.description ?? i.prompt, 70);
    case "todo":
      return Array.isArray(i.todos) ? `${i.todos.length} todos` : "todos";
  }
  for (const v of Object.values(i)) if (typeof v === "string" && v.trim()) return clip(v, 70);
  return "";
}

const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** The tool call as a sentence ("Editing agents.ts") for the tablet's "now" card. */
export function activity(tool: string, input: any, summary: string): string {
  const i = input && typeof input === "object" ? input : {};
  switch (canonicalToolKind(tool)) {
    case "bash":
      return cap(clip(i.toolSummary || i.description, 70)) || "Running a command";
    case "read":
      return `Reading ${summary}`;
    case "edit":
      return `Editing ${summary}`;
    case "write":
      return `Writing ${summary}`;
    case "grep":
      return `Searching for ${clip(i.pattern ?? i.query, 40)}`;
    case "glob":
      return "Finding files";
    case "webfetch":
      return `Reading ${summary}`;
    case "websearch":
      return "Searching the web";
    case "agent":
      return `Running an agent: ${clip(i.description, 50)}`;
    case "todo":
      return "Updating its task list";
    case "ask":
      return "Asking you a question";
    case "plan":
      return "Presenting a plan";
  }
  return `Using ${toolName(tool)}`;
}

function subLine(raw: string, tool: string, input: any, summary: string): string {
  const cmd = input?.CommandLine ?? input?.command ?? input?.cmd;
  if (canonicalToolKind(raw) === "bash" && typeof cmd === "string") return `$ ${clip(cmd, 80)}`;
  return `${tool}${summary ? ` · ${summary}` : ""}`;
}

/** AskUserQuestion / ask_question input → what the tablet needs (clipped; answers go back by index). */
export function questionsOf(input: any): Question[] {
  const qs = Array.isArray(input?.questions) ? input.questions : [];
  return qs.slice(0, 4).map((q: any) => ({
    q: clip(q?.question ?? q?.q, 200),
    header: clip(q?.header, 24),
    multi: q?.multiSelect === true || q?.multi === true || q?.is_multi_select === true,
    options: (Array.isArray(q?.options) ? q.options : []).slice(0, 4).map((o: any) =>
      typeof o === "string"
        ? { label: clip(o, 60), desc: "" }
        : {
            label: clip(o?.label, 60),
            desc: clip(o?.description ?? o?.desc, 100),
          },
    ),
  }));
}

/** Markdown → plain text for the tablet (keeps paragraphs and bullets). */
export function plain(md: string, max = 3000): string {
  return md
    .replace(/\r/g, "")
    .replace(/```[\w-]*\n?/g, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/^(\s*)[-*]\s+/gm, "$1• ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, max);
}

/** mcp__server__tool → server:tool, so the tablet's narrow columns fit. */
export const toolName = (t: unknown) => {
  const s = typeof t === "string" ? t : "tool";
  const m = s.match(/^mcp__(.+?)__(.+)$/);
  return m ? `${m[1]!.replace(/^plugin_[^_]+_/, "").slice(0, 10)}:${m[2]}` : s;
};

function closeOpen(s: Session, now: number) {
  for (const c of s.tools)
    if (c.ms === undefined) {
      c.ms = now - c.at;
      c.est = true;
    }
}

function setState(s: Session, st: SessionState, now: number, reason: string) {
  if (st === "waiting" && s.state !== "waiting") {
    alert = {
      seq: alert.seq + 1,
      session: s.id,
      name: s.remote ? `${s.name}@${s.host}` : s.name,
      harness: s.harness,
      host: s.host,
      remote: s.remote,
      reason,
      at: now,
    };
    for (const fn of alertListeners) fn(alert);
  }
  s.state = st;
}

function applyUsage(s: Session, u: AgentUsageEvent, now: number) {
  if (u.model && !u.model.startsWith("<")) s.model = u.model;
  if (u.context) s.context = u.context;
  if (u.contextLimit) s.contextLimit = u.contextLimit;
  const uid = u.id || `${s.id}:${now}:${u.output}`;
  const prev = s.seenUsage.get(uid);
  const next: Usage = { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite };
  if (prev) {
    s.usageTotal.input -= prev.input;
    s.usageTotal.output -= prev.output;
    s.usageTotal.cacheRead -= prev.cacheRead;
    s.usageTotal.cacheWrite -= prev.cacheWrite;
  }
  s.seenUsage.set(uid, next);
  s.usageTotal.input += next.input;
  s.usageTotal.output += next.output;
  s.usageTotal.cacheRead += next.cacheRead;
  s.usageTotal.cacheWrite += next.cacheWrite;
  for (const fn of usageListeners) {
    fn({
      harness: s.harness,
      host: s.host,
      project: s.name || "session",
      sessionId: s.id,
      usage: { ...u, id: uid, model: u.model || s.model, at: u.at || now },
    });
  }
}

/** Process a normalized `AgentEvent` (or any raw Claude/Gemini/OpenCode/webhook payload).
 *  Returns the scoped session key (or null if the payload could not be parsed). */
export function onAgentEvent(
  rawOrEvent: Record<string, any> | AgentEvent,
  now = Date.now(),
  opts?: { localHost?: string; sshHosts?: Record<string, string> },
): string | null {
  const localHost = opts?.localHost ?? localHostName();
  const ev = normalizeAgentEvent(rawOrEvent as Record<string, any>, localHost);
  if (!ev) return null;

  const id = sessionKey(ev.harness, ev.host, ev.sessionId, localHost);
  if (ev.event === "session_end") {
    sessions.delete(id);
    tails.delete(id);
    return id;
  }

  const remote = ev.host !== localHost;
  const resolvedSsh = ev.sshHost ?? opts?.sshHosts?.[ev.host] ?? ev.host;
  const cwd = ev.cwd ?? "";
  const s: Session = sessions.get(id) ?? {
    id,
    rawId: ev.sessionId,
    harness: ev.harness,
    host: ev.host,
    sshHost: resolvedSsh,
    remote,
    name: ev.name || (cwd ? basename(cwd) : ev.sessionId.slice(0, 16) || "session"),
    cwd,
    state: "idle",
    detail: "",
    updated: now,
    started: now,
    prompts: [],
    tools: [],
    promptCount: 0,
    toolCount: 0,
    failCount: 0,
    byTool: {},
    subagents: 0,
    usageTotal: zeroUsage(),
    seenUsage: new Map(),
    changed: [],
  };

  if (ev.sshHost) s.sshHost = ev.sshHost;
  else if (opts?.sshHosts?.[ev.host]) s.sshHost = opts.sshHosts[ev.host]!;
  if (cwd) {
    s.cwd = cwd;
    if (!ev.name) s.name = basename(cwd);
  }
  if (ev.name) s.name = ev.name;
  if (ev.model && !ev.model.startsWith("<")) s.model = ev.model;
  if (typeof ev.reply === "string" && ev.reply.trim()) s.replyText = ev.reply.trim();

  // Only tail local transcript files on disk (remote paths belong to another machine)
  if (!remote && ev.transcriptPath && ev.harness === "claude") {
    s.transcript = ev.transcriptPath;
    if (!tails.has(id) || tails.get(id)!.path !== ev.transcriptPath) tails.set(id, new TranscriptTail(ev.transcriptPath));
  }

  if (ev.usage) applyUsage(s, ev.usage, now);

  s.updated = now;
  const rawTool = ev.tool?.name ?? "";
  const tool = toolName(rawTool);

  switch (ev.event) {
    case "session_start":
      setState(s, "idle", now, "");
      s.detail = ev.detail || (ev.source && ev.source !== "startup" ? `${ev.source}d` : "started");
      break;
    case "prompt":
      closeOpen(s, now);
      setState(s, "working", now, "");
      s.detail = clip(ev.prompt || ev.detail) || "thinking";
      s.permission = undefined;
      s.question = undefined;
      s.plan = undefined;
      s.turnStart = now;
      s.turnEnd = undefined;
      s.changed = [];
      s.promptCount++;
      if (ev.prompt) {
        s.prompts.unshift({ text: clip(ev.prompt, 300), at: now });
        s.prompts.length = Math.min(s.prompts.length, MAX_PROMPTS);
      }
      break;
    case "tool_start": {
      closeOpen(s, now);
      setState(s, "working", now, "");
      const input = ev.tool?.input ?? {};
      const summary = summarizeTool(rawTool, input);
      s.detail = summary ? `${tool}: ${summary}` : tool;
      s.toolCount++;
      s.byTool[tool] = (s.byTool[tool] ?? 0) + 1;
      s.tools.unshift({
        id: ev.tool?.id ?? `${now}`,
        tool,
        raw: rawTool,
        act: activity(rawTool, input, summary),
        sub: subLine(rawTool, tool, input, summary),
        summary,
        at: now,
      });
      const kind = canonicalToolKind(rawTool);
      if ((kind === "edit" || kind === "write") && summary && !s.changed.includes(summary)) s.changed.push(summary);
      noteAsk(s, rawTool, input, now, ev.question, ev.plan);
      s.tools.length = Math.min(s.tools.length, MAX_TOOLS);
      break;
    }
    case "tool_end": {
      const failed = ev.tool?.ok === false || Boolean(ev.tool?.error);
      const call =
        s.tools.find((t) => ev.tool?.id && t.id === ev.tool.id) ??
        s.tools.find((t) => t.tool === tool && (t.ms === undefined || t.est));
      if (call && (call.ms === undefined || call.est)) {
        call.ms = now - call.at;
        call.ok = !failed;
        call.est = false;
      }
      if (failed) s.failCount++;
      if (s.state === "waiting") setState(s, "working", now, "");
      s.permission = undefined;
      s.question = undefined;
      s.plan = undefined;
      break;
    }
    case "permission": {
      const input = ev.tool?.input ?? {};
      const summary = summarizeTool(rawTool, input);
      s.permission = { tool, summary, at: now };
      s.detail = `allow ${tool}${summary ? `: ${summary}` : ""}?`;
      if (!noteAsk(s, rawTool, input, now, ev.question, ev.plan)) setState(s, "waiting", now, s.detail);
      break;
    }
    case "notification": {
      const msg = clip(ev.notification?.message || ev.detail) || "needs your attention";
      const type = ev.notification?.type ?? "";
      if (type === "idle_prompt") {
        if (s.state !== "waiting") s.state = "done";
        s.detail = "waiting for your next prompt";
        break;
      }
      if (!s.permission && /permission/i.test(msg)) s.permission = { tool: "", summary: msg, at: now };
      s.detail = msg;
      setState(s, "waiting", now, msg);
      break;
    }
    case "subagent_stop":
      s.subagents++;
      break;
    case "compact":
      s.detail = "compacting context";
      break;
    case "turn_end":
      closeOpen(s, now);
      setState(s, "done", now, "");
      s.permission = undefined;
      s.question = undefined;
      s.plan = undefined;
      s.turnEnd = now;
      s.detail = ev.detail || "finished";
      break;
    case "heartbeat":
      if (ev.detail) s.detail = ev.detail;
      break;
  }

  sessions.set(id, s);
  return id;
}

/** Backwards-compatible alias for Claude Code hook events. */
export function onHookEvent(ev: Record<string, any>, now = Date.now()): void {
  onAgentEvent(ev, now);
}

function noteAsk(
  s: Session,
  raw: string,
  input: any,
  now: number,
  explicitQ?: Question[],
  explicitPlan?: string,
): boolean {
  if (explicitQ?.length) {
    s.question = explicitQ;
    s.detail = "asks you a question";
    setState(s, "waiting", now, s.detail);
    return true;
  }
  if (explicitPlan) {
    s.plan = plain(explicitPlan, 4000);
    s.detail = "plan ready for approval";
    setState(s, "waiting", now, s.detail);
    return true;
  }
  const kind = canonicalToolKind(raw);
  if (kind === "ask") {
    const q = questionsOf(input);
    if (q.length) s.question = q;
    s.detail = "asks you a question";
  } else if (kind === "plan") {
    const plan = typeof input?.plan === "string" ? input.plan : "";
    if (plan) s.plan = plain(plan, 4000);
    s.detail = "plan ready for approval";
  } else return false;
  setState(s, "waiting", now, s.detail);
  return true;
}

export function permissionDecided(sessionId: string): void {
  const s = sessions.get(sessionId);
  if (!s) return;
  s.permission = undefined;
  s.question = undefined;
  s.plan = undefined;
  if (s.state === "waiting") s.state = "working";
  s.detail = "answered on the tablet";
}

export async function pollTranscripts(): Promise<void> {
  await Promise.all([...tails.values()].map((t) => t.poll().catch(() => false)));
}

export function getSession(id: string): Session | undefined {
  return sessions.get(id);
}

export function lastMessage(id: string): string {
  const s = sessions.get(id);
  return tails.get(id)?.lastText || s?.replyText || "";
}

export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${Math.round(s / 3600)}h`;
}

export const ORDER: Record<SessionState, number> = { waiting: 0, working: 1, done: 2, idle: 3 };

export function hooksInstalled(home = process.env.HOME ?? ""): boolean {
  return detectInstalledHarnesses(home).installed.length > 0;
}

const kfmt = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}m` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : `${n}`);
const hhmm = (t: number) => {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

type Held = { id: string; session: string; harness?: HarnessId; tool: string; toolRaw?: string; input?: any; summary: string; expires: number };

const KIND: Record<string, string> = { AskUserQuestion: "question", ExitPlanMode: "plan" };

function defaultContextLimit(harness: HarnessId, ctx: number): number {
  if (harness === "gemini" || harness === "agy") return 1_000_000;
  return ctx > 200_000 ? 1_000_000 : 200_000;
}

function shortModel(model: string): string {
  return model.replace(/^claude-/, "").replace(/^models\//, "");
}

/** The tablet-facing snapshot for the AGENTS pane. */
export function agentsState(
  now = Date.now(),
  pending?: Held | null,
  held: Held[] = pending ? [pending] : [],
  opts?: { lanEnabled?: boolean; staleMs?: number },
) {
  const staleMs = opts?.staleMs ?? STALE_MS;
  for (const [id, s] of sessions)
    if (now - s.updated > staleMs) {
      sessions.delete(id);
      tails.delete(id);
    }

  const hosts = new Set<string>();
  const list = [...sessions.values()]
    .sort((a, b) => ORDER[a.state] - ORDER[b.state] || b.updated - a.updated)
    .map((s) => {
      hosts.add(s.host);
      const t = tails.get(s.id);
      const top = Object.entries(s.byTool)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([k, v]) => `${k} ${v}`)
        .join(" · ");
      const rawReply = t?.lastText || s.replyText || "";
      const rawModel = t?.model || s.model || "";
      const ctxVal = t?.context || s.context || 0;
      const ctxLimit = s.contextLimit || defaultContextLimit(s.harness, ctxVal);
      const total = t ? t.total : s.usageTotal;
      const hasTokens = total.input + total.output + total.cacheRead + total.cacheWrite > 0;
      const cwdDisp = s.remote ? s.cwd.replace(/^\/home\/[^/]+/, "~").replace(/^\/Users\/[^/]+/, "~") : s.cwd.replace(process.env.HOME ?? "~", "~");
      return {
        id: s.id,
        harness: s.harness,
        host: s.host,
        sshHost: s.sshHost,
        remote: s.remote,
        name: s.name,
        label: s.remote ? `${s.name}@${s.host}` : s.name,
        cwd: cwdDisp,
        state: s.state,
        detail: s.detail,
        ago: ago(now - s.updated),
        up: ago(now - s.started),
        prompts: s.prompts.map((p) => ({ text: p.text, at: hhmm(p.at) })),
        tools: s.tools.map((c) => ({
          tool: c.tool,
          summary: c.summary,
          at: hhmm(c.at),
          ms: c.ms === undefined ? "…" : `${c.est ? "~" : ""}${c.ms < 1000 ? `${c.ms}ms` : `${(c.ms / 1000).toFixed(1)}s`}`,
          ok: c.ms === undefined ? "run" : c.est ? "est" : c.ok ? "ok" : "fail",
        })),
        promptCount: s.promptCount,
        toolCount: s.toolCount,
        failCount: s.failCount,
        top,
        subagents: s.subagents,
        permission: s.permission ? `${s.permission.tool}${s.permission.tool && s.permission.summary ? ": " : ""}${s.permission.summary}` : "",
        model: shortModel(rawModel),
        tokens: hasTokens ? `${kfmt(total.input + total.cacheRead + total.cacheWrite)} in · ${kfmt(total.output)} out` : "",
        context: ctxVal ? kfmt(ctxVal) : "",
        contextPct: ctxVal ? Math.min(100, Math.round((ctxVal / ctxLimit) * 100)) : 0,
        last: clip(rawReply, 220),
        // ---- conversation layout ----
        prompt: s.prompts[0]?.text ?? "",
        reply: plain(rawReply),
        now: nowCard(s),
        run: running(s, now),
        steps: s.tools
          .filter((c) => c.ms !== undefined)
          .slice(0, 3)
          .map((c) => ({ t: `${c.tool} ${c.summary}`.trim(), fail: c.ok === false && !c.est })),
        ctx: ctxVal ? `${kfmt(ctxVal)} / ${ctxLimit >= 1_000_000 ? `${Math.round(ctxLimit / 1_000_000)}M` : `${Math.round(ctxLimit / 1000)}k`}` : "",
        took: s.turnStart !== undefined && s.turnEnd !== undefined ? ago(s.turnEnd - s.turnStart) : "",
        changed: s.changed.slice(-4).reverse(),
        question: s.question ?? null,
        plan: s.plan ?? "",
        held: heldFor(s.id, held, now),
      };
    });

  const counts = { waiting: 0, working: 0, done: 0, idle: 0 } as Record<SessionState, number>;
  for (const s of sessions.values()) counts[s.state]++;
  const hStatus = detectInstalledHarnesses();
  const pendSess = pending ? sessions.get(pending.session) : undefined;
  return {
    hooks: hStatus.installed.length > 0,
    harnesses: hStatus.installed,
    hosts: [...hosts],
    remote: { ssh: true, lan: Boolean(opts?.lanEnabled) },
    sessions: list,
    counts,
    alert,
    pending: pending
      ? {
          id: pending.id,
          session: pendSess ? (pendSess.remote ? `${pendSess.name}@${pendSess.host}` : pendSess.name) : "session",
          harness: pendSess?.harness ?? pending.harness ?? "claude",
          host: pendSess?.host ?? "",
          remote: Boolean(pendSess?.remote),
          tool: pending.tool,
          kind: KIND[pending.toolRaw ?? ""] ?? "permission",
          summary: pending.summary,
          left: Math.max(0, Math.ceil((pending.expires - now) / 1000)),
        }
      : null,
  };
}

/** Backwards-compatible alias. */
export const claudeState = agentsState;

function nowCard(s: Session): { text: string; sub: string } {
  const cur = s.tools[0];
  if (s.state === "working" && cur && cur.ms === undefined) return { text: cur.act || cur.tool, sub: cur.sub };
  if (s.state === "working") return { text: s.detail === "compacting context" ? "Compacting context" : "Thinking", sub: s.detail === "compacting context" ? "frees room · back shortly" : "" };
  if (s.state === "waiting") return { text: cap(s.detail), sub: "" };
  if (s.state === "done") return { text: "Finished", sub: "" };
  return { text: "Idle", sub: "" };
}

function running(s: Session, now: number): string {
  const cur = s.tools[0];
  if (s.state === "working" && cur && cur.ms === undefined) return ago(now - cur.at);
  return ago(now - s.updated);
}

function heldFor(id: string, held: Held[], now: number) {
  const p = held.find((h) => h.session === id);
  if (!p) return null;
  const input = p.input ?? {};
  const cmdStr =
    typeof input.CommandLine === "string"
      ? input.CommandLine
      : typeof input.command === "string"
        ? input.command
        : typeof input.cmd === "string"
          ? input.cmd
          : p.summary;
  const whyStr =
    typeof input.toolSummary === "string"
      ? input.toolSummary
      : typeof input.description === "string"
        ? input.description
        : "";
  return {
    id: p.id,
    kind: KIND[p.toolRaw ?? ""] ?? "permission",
    tool: p.tool,
    command: clip(cmdStr, 400),
    why: clip(whyStr, 120),
    left: Math.max(0, Math.ceil((p.expires - now) / 1000)),
  };
}

export function __resetSessions(): void {
  sessions.clear();
  tails.clear();
  alert = { seq: 0, session: "", name: "", harness: "claude", host: "", remote: false, reason: "", at: 0 };
}
