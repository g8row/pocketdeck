// Multi-harness normalization layer for PocketDeck's AGENTS pane.
//
// Accepts native payloads from Claude Code hooks, Gemini CLI hooks, OpenCode
// plugins, canonical `POST /agent` events, and a shorthand webhook format,
// translating all of them into one normalized `AgentEvent`. Also formats
// permission-gate responses back into each harness's expected JSON shape.

import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Decision, Extra } from "../gate.ts";

export type HarnessId = "claude" | "agy" | "gemini" | "opencode" | "custom" | (string & {});

export type AgentEventKind =
  | "session_start"
  | "prompt"
  | "tool_start"
  | "tool_end"
  | "permission"
  | "notification"
  | "compact"
  | "subagent_stop"
  | "turn_end"
  | "session_end"
  | "heartbeat";

export interface AgentQuestion {
  q: string;
  header: string;
  multi: boolean;
  options: { label: string; desc: string }[];
}

export interface AgentUsageEvent {
  id?: string;
  model?: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  context?: number;
  contextLimit?: number;
  at?: number;
}

export interface AgentToolPayload {
  id?: string;
  name: string;
  input?: Record<string, any>;
  ok?: boolean;
  error?: string;
}

export interface AgentEvent {
  harness: HarnessId;
  host: string;
  sshHost?: string;
  sessionId: string;
  event: AgentEventKind;
  cwd?: string;
  name?: string;
  source?: string;
  prompt?: string;
  reply?: string;
  model?: string;
  detail?: string;
  tool?: AgentToolPayload;
  question?: AgentQuestion[];
  plan?: string;
  notification?: { type?: string; message: string };
  usage?: AgentUsageEvent;
  transcriptPath?: string;
}

const VALID_EVENTS = new Set<AgentEventKind>([
  "session_start",
  "prompt",
  "tool_start",
  "tool_end",
  "permission",
  "notification",
  "compact",
  "subagent_stop",
  "turn_end",
  "session_end",
  "heartbeat",
]);

/** Short local hostname (e.g. "workstation" from "workstation.local"). */
export function localHostName(): string {
  const raw = process.env.POCKETDECK_HOST || hostname() || "localhost";
  return raw.split(".")[0]!.trim().toLowerCase() || "localhost";
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

/** Normalize a hostname string to a short lowercase identifier. */
export function shortHost(raw: unknown, fallback: string): string {
  const s = str(raw);
  if (!s) return fallback;
  return s.split(".")[0]!.toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 32) || fallback;
}

/** Normalize a harness identifier. */
export function normHarness(raw: unknown, fallback: HarnessId = "custom"): HarnessId {
  const s = str(raw).toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 20);
  if (!s) return fallback;
  if (s === "claude-code" || s === "claudecode") return "claude";
  if (s === "gemini-cli" || s === "geminicli") return "gemini";
  if (s === "antigravity" || s === "antigravity-cli") return "agy";
  return s;
}

/** Parse a usage object from canonical, Claude, Gemini (`usageMetadata`), or OpenCode shapes. */
export function parseUsagePayload(raw: any, fallbackModel?: string): AgentUsageEvent | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const input = num(raw.input ?? raw.input_tokens ?? raw.promptTokenCount ?? raw.prompt_tokens);
  const output = num(raw.output ?? raw.output_tokens ?? raw.candidatesTokenCount ?? raw.completion_tokens);
  const cacheRead = num(
    raw.cacheRead ??
      raw.cache_read ??
      raw.cache_read_input_tokens ??
      raw.cachedContentTokenCount ??
      raw.cache?.read,
  );
  const cacheWrite = num(raw.cacheWrite ?? raw.cache_write ?? raw.cache_creation_input_tokens ?? raw.cache?.write);
  const context = num(raw.context ?? raw.totalTokenCount) || (input + cacheRead + cacheWrite > 0 ? input + cacheRead + cacheWrite : 0);
  const contextLimit = num(raw.contextLimit ?? raw.context_limit);
  if (input + output + cacheRead + cacheWrite + context === 0) return undefined;
  return {
    id: str(raw.id ?? raw.message_id ?? raw.messageId) || undefined,
    model: str(raw.model ?? fallbackModel) || undefined,
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(context ? { context } : {}),
    ...(contextLimit ? { contextLimit } : {}),
    ...(raw.at ? { at: Number(raw.at) || Date.now() } : {}),
  };
}

function parseQuestions(raw: unknown): AgentQuestion[] | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined;
  return raw.slice(0, 4).map((q: any) => ({
    q: str(q?.q ?? q?.question).slice(0, 200),
    header: str(q?.header).slice(0, 24),
    multi: q?.multi === true || q?.multiSelect === true || q?.is_multi_select === true,
    options: (Array.isArray(q?.options) ? q.options : []).slice(0, 4).map((o: any) =>
      typeof o === "string"
        ? { label: str(o).slice(0, 60), desc: "" }
        : {
            label: str(o?.label).slice(0, 60),
            desc: str(o?.desc ?? o?.description).slice(0, 100),
          },
    ),
  }));
}

const GEMINI_EVENTS = new Set(["BeforeAgent", "AfterAgent", "BeforeTool", "AfterTool", "BeforeModel", "AfterModel"]);
const AGY_EVENTS = new Set(["SessionStart", "PreInvocation", "PostInvocation", "PreToolUse", "PostToolUse", "Stop"]);

/** Detect and normalize any incoming hook/webhook payload into a canonical `AgentEvent`. */
export function normalizeAgentEvent(raw: Record<string, any>, localHost = localHostName()): AgentEvent | null {
  if (!raw || typeof raw !== "object") return null;

  const host = shortHost(raw.host ?? raw._host, localHost);
  const sshHost = str(raw.sshHost ?? raw._ssh_host) || undefined;

  // 1. Canonical POST /agent payload
  if (typeof raw.event === "string" && VALID_EVENTS.has(raw.event as AgentEventKind)) {
    const sessionId = str(raw.sessionId ?? raw.session_id ?? raw.session);
    if (!sessionId) return null;
    const harness = normHarness(raw.harness, "custom");
    const model = str(raw.model);
    return {
      harness,
      host,
      sshHost,
      sessionId,
      event: raw.event as AgentEventKind,
      cwd: str(raw.cwd) || undefined,
      name: str(raw.name) || undefined,
      source: str(raw.source) || undefined,
      prompt: typeof raw.prompt === "string" ? raw.prompt : undefined,
      reply: typeof raw.reply === "string" ? raw.reply : undefined,
      model: model || undefined,
      detail: str(raw.detail) || undefined,
      tool:
        raw.tool && typeof raw.tool === "object" && str(raw.tool.name)
          ? {
              id: str(raw.tool.id) || undefined,
              name: str(raw.tool.name),
              input: raw.tool.input && typeof raw.tool.input === "object" ? raw.tool.input : undefined,
              ok: typeof raw.tool.ok === "boolean" ? raw.tool.ok : undefined,
              error: str(raw.tool.error) || undefined,
            }
          : undefined,
      question: parseQuestions(raw.question),
      plan: typeof raw.plan === "string" ? raw.plan : undefined,
      notification:
        raw.notification && typeof raw.notification === "object"
          ? { type: str(raw.notification.type) || undefined, message: str(raw.notification.message) }
          : undefined,
      usage: parseUsagePayload(raw.usage, model),
      transcriptPath: str(raw.transcriptPath ?? raw.transcript_path) || undefined,
    };
  }

  // 2. Shorthand webhook: { session, state: "working"|"waiting"|"done"|"idle"|"end", detail?, reply?, cwd?, harness?, host? }
  if (typeof raw.state === "string" && (raw.session || raw.sessionId || raw.session_id)) {
    const sessionId = str(raw.sessionId ?? raw.session_id ?? raw.session);
    const st = raw.state.toLowerCase();
    const event: AgentEventKind =
      st === "end" || st === "ended" || st === "closed"
        ? "session_end"
        : st === "done" || st === "finished"
          ? "turn_end"
          : st === "waiting" || st === "needs_you" || st === "attention"
            ? "notification"
            : st === "idle"
              ? "session_start"
              : "prompt";
    const detail = str(raw.detail);
    return {
      harness: normHarness(raw.harness, "custom"),
      host,
      sshHost,
      sessionId,
      event,
      cwd: str(raw.cwd) || undefined,
      name: str(raw.name) || undefined,
      prompt: typeof raw.prompt === "string" ? raw.prompt : event === "prompt" ? detail : undefined,
      reply: typeof raw.reply === "string" ? raw.reply : undefined,
      model: str(raw.model) || undefined,
      detail: detail || undefined,
      notification: event === "notification" ? { message: detail || "needs your attention" } : undefined,
      usage: parseUsagePayload(raw.usage, str(raw.model)),
    };
  }

  // 2.5 Antigravity (agy) native hook JSON (camelCase: conversationId + hookEventName + toolCall/lastUserInput)
  const hookEv = str(raw.hookEventName ?? raw.hook_event_name);
  const isAgy =
    normHarness(raw.harness ?? raw._harness, "") === "agy" ||
    (Boolean(raw.conversationId) && AGY_EVENTS.has(hookEv));
  if (isAgy && hookEv) {
    const sessionId = str(raw.conversationId ?? raw.sessionId ?? raw.session_id) || "agy";
    const ws = Array.isArray(raw.workspacePaths) && typeof raw.workspacePaths[0] === "string" ? raw.workspacePaths[0] : "";
    const cwd = str(raw.cwd) || ws || undefined;
    const model = str(raw._model ?? raw.modelName ?? raw.model);
    const usage = parseUsagePayload(raw._usage ?? raw.usage, model);
    const reply = typeof raw._reply === "string" ? raw._reply : typeof raw.reply === "string" ? raw.reply : undefined;
    const tc = raw.toolCall && typeof raw.toolCall === "object" ? raw.toolCall : null;
    const tName = str(tc?.name ?? raw.tool_name ?? raw.toolName);
    const tInput = (tc?.args && typeof tc.args === "object" ? tc.args : raw.tool_input) ?? {};
    const base = {
      harness: "agy" as const,
      host,
      sshHost,
      sessionId,
      cwd,
      name: str(raw.name) || undefined,
      model: model && model !== "auto" ? model : undefined,
      reply,
      usage,
      transcriptPath: str(raw.transcriptPath ?? raw.transcript_path) || undefined,
    };
    switch (hookEv) {
      case "SessionStart":
        return { ...base, event: "session_start" };
      case "PreInvocation":
        return { ...base, event: "prompt", prompt: typeof raw.lastUserInput === "string" ? raw.lastUserInput : "" };
      case "PreToolUse":
        return {
          ...base,
          event: raw._gate ? "permission" : "tool_start",
          tool: { id: str(tc?.id) || undefined, name: tName || "tool", input: tInput },
        };
      case "PostToolUse":
        return {
          ...base,
          event: "tool_end",
          tool: {
            id: str(tc?.id) || undefined,
            name: tName || "tool",
            ok: !str(raw.error),
            ...(str(raw.error) ? { error: str(raw.error) } : {}),
          },
        };
      case "PostInvocation":
        return { ...base, event: "heartbeat" };
      case "Stop":
        return {
          ...base,
          event: "turn_end",
          ...(str(raw.error) ? { detail: str(raw.error) } : {}),
        };
      default:
        return { ...base, event: "heartbeat" };
    }
  }

  // 3. Gemini CLI native hook JSON (hookEventName or Gemini-specific hook_event_name)
  const isGemini = normHarness(raw.harness, "") === "gemini" || Boolean(raw.hookEventName) || GEMINI_EVENTS.has(hookEv);
  if (isGemini && hookEv) {
    const sessionId = str(raw.session_id ?? raw.sessionId ?? raw.session) || "gemini";
    const cwd = str(raw.cwd) || undefined;
    const model = str(raw.model ?? raw.llm_request?.model ?? raw.llm_response?.model);
    const usageRaw = raw.usage ?? raw.usageMetadata ?? raw.llm_response?.usageMetadata ?? raw.llm_response?.usage;
    const usage = parseUsagePayload(usageRaw, model);
    const tName = str(raw.tool_name ?? raw.toolName);
    const tInput = raw.tool_input ?? raw.toolInput;
    const base = {
      harness: "gemini" as const,
      host,
      sshHost,
      sessionId,
      cwd,
      name: str(raw.name) || undefined,
      model: model || undefined,
      usage,
      transcriptPath: str(raw.transcript_path ?? raw.transcriptPath) || undefined,
    };
    switch (hookEv) {
      case "SessionStart":
        return { ...base, event: "session_start", source: str(raw.source) || undefined };
      case "BeforeAgent":
        return { ...base, event: "prompt", prompt: typeof raw.prompt === "string" ? raw.prompt : "" };
      case "BeforeTool":
        return {
          ...base,
          event: raw._gate ? "permission" : "tool_start",
          tool: { id: str(raw.tool_use_id ?? raw.call_id) || undefined, name: tName || "tool", input: typeof tInput === "object" ? tInput : {} },
        };
      case "AfterTool": {
        const resp = raw.tool_response ?? raw.toolResponse;
        const failed =
          resp?.is_error === true ||
          resp?.error !== undefined && resp?.error !== "" && resp?.error !== null ||
          raw.is_error === true;
        return {
          ...base,
          event: "tool_end",
          tool: { id: str(raw.tool_use_id ?? raw.call_id) || undefined, name: tName || "tool", ok: !failed },
        };
      }
      case "AfterModel":
      case "BeforeModel":
        return { ...base, event: "heartbeat" };
      case "AfterAgent":
        return {
          ...base,
          event: "turn_end",
          reply: typeof raw.prompt_response === "string" ? raw.prompt_response : typeof raw.response === "string" ? raw.response : undefined,
        };
      case "Notification":
        return {
          ...base,
          event: "notification",
          notification: { type: str(raw.notification_type ?? raw.type) || undefined, message: str(raw.message) || "needs your attention" },
        };
      case "PermissionRequest":
        return {
          ...base,
          event: "permission",
          tool: { id: str(raw.tool_use_id ?? raw.call_id) || undefined, name: tName || "tool", input: typeof tInput === "object" ? tInput : {} },
        };
      case "SessionEnd":
        return { ...base, event: "session_end" };
      default:
        return { ...base, event: "heartbeat" };
    }
  }

  // 4. Claude Code native hook JSON (hook_event_name)
  if (hookEv) {
    const sessionId = str(raw.session_id ?? raw.sessionId) || "unknown";
    const cwd = str(raw.cwd) || undefined;
    const model = str(raw._model ?? raw.model);
    const usage = parseUsagePayload(raw._usage ?? raw.usage, model);
    const reply = typeof raw._reply === "string" ? raw._reply : typeof raw.reply === "string" ? raw.reply : undefined;
    const tName = str(raw.tool_name);
    const tInput = raw.tool_input && typeof raw.tool_input === "object" ? raw.tool_input : {};
    const base = {
      harness: normHarness(raw.harness ?? raw._harness, "claude"),
      host,
      sshHost,
      sessionId,
      cwd,
      model: model || undefined,
      reply,
      usage,
      transcriptPath: str(raw.transcript_path) || undefined,
    };
    switch (hookEv) {
      case "SessionStart":
        return { ...base, event: "session_start", source: str(raw.source) || undefined };
      case "UserPromptSubmit":
        return { ...base, event: "prompt", prompt: typeof raw.prompt === "string" ? raw.prompt : "" };
      case "PreToolUse":
        return { ...base, event: "tool_start", tool: { id: str(raw.tool_use_id) || undefined, name: tName || "tool", input: tInput } };
      case "PostToolUse":
      case "PostToolUseFailure": {
        const failed =
          hookEv === "PostToolUseFailure" ||
          raw.tool_response?.is_error === true ||
          (typeof raw.tool_response?.error === "string" && raw.tool_response.error !== "") ||
          raw.tool_response?.interrupted === true;
        return { ...base, event: "tool_end", tool: { id: str(raw.tool_use_id) || undefined, name: tName || "tool", ok: !failed } };
      }
      case "PermissionRequest":
        return { ...base, event: "permission", tool: { id: str(raw.tool_use_id) || undefined, name: tName || "tool", input: tInput } };
      case "Notification":
        return {
          ...base,
          event: "notification",
          notification: { type: str(raw.notification_type) || undefined, message: str(raw.message) || "needs your attention" },
        };
      case "SubagentStop":
        return { ...base, event: "subagent_stop" };
      case "PreCompact":
        return { ...base, event: "compact" };
      case "Stop":
        return { ...base, event: "turn_end" };
      case "SessionEnd":
        return { ...base, event: "session_end" };
      default:
        return { ...base, event: "heartbeat" };
    }
  }

  return null;
}

/** Format a permission-gate decision into the harness's expected hook/plugin response body. */
export function formatGateResponse(harness: HarnessId, d: Decision, extra?: Extra): string {
  if (harness === "agy") {
    // Antigravity PreToolUse requires an explicit decision; "{}" is treated as deny.
    // "ask" falls back to agy's normal prompt and respects its Always Allow cache.
    if (d === "timeout") return JSON.stringify({ decision: "ask" });
    if (d === "allow") return JSON.stringify({ decision: "allow" });
    return JSON.stringify({ decision: "deny", reason: extra?.message ?? "Denied from PocketDeck." });
  }
  if (harness === "gemini") {
    if (d === "timeout") return "{}";
    if (d === "allow") return JSON.stringify({ decision: "allow" });
    return JSON.stringify({ decision: "deny", reason: extra?.message ?? "Denied from PocketDeck." });
  }
  if (harness === "opencode" || harness === "custom") {
    if (d === "timeout") return JSON.stringify({ decision: "ask" });
    return JSON.stringify({
      decision: d,
      ...(extra?.message ? { message: extra.message } : {}),
      ...(extra?.updatedInput ? { updatedInput: extra.updatedInput } : {}),
    });
  }
  // Claude Code (default)
  if (d === "timeout") return "";
  const decision: Record<string, any> =
    d === "allow" ? { behavior: "allow" } : { behavior: "deny", message: extra?.message ?? "Denied from the tablet." };
  if (d === "allow" && extra?.updatedInput) decision.updatedInput = extra.updatedInput;
  if (d === "allow" && extra?.updatedPermissions?.length) decision.updatedPermissions = extra.updatedPermissions;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });
}

export interface HarnessStatus {
  installed: HarnessId[];
  claude: boolean;
  agy: boolean;
  gemini: boolean;
  opencode: boolean;
}

/** Inspect local user config files to report which harnesses have PocketDeck hooks/plugins installed. */
export function detectInstalledHarnesses(home = process.env.HOME ?? ""): HarnessStatus {
  const has = (rel: string, needle: RegExp): boolean => {
    try {
      return needle.test(readFileSync(join(home, rel), "utf8"));
    } catch {
      return false;
    }
  };
  const claude = has(".claude/settings.json", /claude-hook\.sh|deckd[^\n"]*hook/);
  const agy = has(".gemini/config/hooks.json", /agy-hook|pocketdeck/);
  const gemini = has(".gemini/settings.json", /gemini-hook\.sh|deckd[^\n"]*gemini-hook|pocketdeck/);
  const opencode = existsSync(join(home, ".config/opencode/plugins/pocketdeck.js"));
  const installed: HarnessId[] = [];
  if (claude) installed.push("claude");
  if (agy) installed.push("agy");
  if (gemini) installed.push("gemini");
  if (opencode) installed.push("opencode");
  return { installed, claude, agy, gemini, opencode };
}
