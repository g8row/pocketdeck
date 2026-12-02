import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkBearerToken, parseBindAddr, validateAgentListener } from "../agent-auth.ts";
import { formatGateResponse, normalizeAgentEvent } from "../providers/harnesses.ts";
import { __resetSessions, agentsState, lastMessage, onAgentEvent, onAgentUsage, sessionKey } from "../providers/agents.ts";
import { __resetUsage, loadRemoteUsage, parseGeminiSessionFile, recordPushedUsage, usageState } from "../providers/usage.ts";
import { gateResponse } from "../gate.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "deckd-agents-"));

describe("harness normalization", () => {
  test("Claude Code native hook + remote _host/_reply/_usage", () => {
    const ev = normalizeAgentEvent(
      {
        hook_event_name: "Stop",
        session_id: "abc",
        cwd: "/srv/api",
        _host: "buildbox.lan",
        _ssh_host: "buildbox",
        _reply: "**Done.** Fixed the parser.",
        _model: "claude-sonnet-4-6",
        _usage: { id: "m1", input_tokens: 1000, output_tokens: 450, cache_read_input_tokens: 8000 },
      },
      "laptop",
    )!;
    expect(ev.harness).toBe("claude");
    expect(ev.host).toBe("buildbox");
    expect(ev.sshHost).toBe("buildbox");
    expect(ev.event).toBe("turn_end");
    expect(ev.reply).toBe("**Done.** Fixed the parser.");
    expect(ev.usage?.output).toBe(450);
    expect(ev.usage?.context).toBe(9000);
  });

  test("Antigravity (agy) camelCase hooks normalize tools, prompts, replies, and usage", () => {
    const p = normalizeAgentEvent(
      {
        hookEventName: "PreInvocation",
        conversationId: "conv-42",
        cwd: "/work/pocketdeck",
        lastUserInput: "test agy sessions",
        modelName: "gemini-4-neon-high",
      },
      "laptop",
    )!;
    expect(p.harness).toBe("agy");
    expect(p.sessionId).toBe("conv-42");
    expect(p.event).toBe("prompt");
    expect(p.prompt).toBe("test agy sessions");

    const t = normalizeAgentEvent(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-42",
        toolCall: { id: "tc-1", name: "run_command", args: { CommandLine: "bun test", toolSummary: "Run tests" } },
      },
      "laptop",
    )!;
    expect(t.event).toBe("tool_start");
    expect(t.tool?.name).toBe("run_command");

    const stop = normalizeAgentEvent(
      {
        hookEventName: "Stop",
        conversationId: "conv-42",
        _reply: "All 99 tests passed.",
        _usage: { id: "step-10", input_tokens: 2000, output_tokens: 500, cache_read_input_tokens: 40000 },
      },
      "laptop",
    )!;
    expect(stop.event).toBe("turn_end");
    expect(stop.reply).toBe("All 99 tests passed.");
    expect(stop.usage?.output).toBe(500);
  });

  test("Gemini CLI native hooks: BeforeAgent, BeforeTool, AfterModel, AfterAgent", () => {
    const p = normalizeAgentEvent({ hookEventName: "BeforeAgent", session_id: "g1", cwd: "/work/app", prompt: "fix tests" }, "laptop")!;
    expect(p.harness).toBe("gemini");
    expect(p.event).toBe("prompt");
    expect(p.prompt).toBe("fix tests");

    const t = normalizeAgentEvent(
      { hookEventName: "BeforeTool", session_id: "g1", tool_name: "run_shell_command", tool_input: { command: "bun test" } },
      "laptop",
    )!;
    expect(t.event).toBe("tool_start");
    expect(t.tool?.name).toBe("run_shell_command");

    const m = normalizeAgentEvent(
      {
        hookEventName: "AfterModel",
        session_id: "g1",
        model: "gemini-2.5-pro",
        llm_response: { usageMetadata: { promptTokenCount: 12000, candidatesTokenCount: 600, cachedContentTokenCount: 4000 } },
      },
      "laptop",
    )!;
    expect(m.event).toBe("heartbeat");
    expect(m.usage?.output).toBe(600);
    expect(m.usage?.cacheRead).toBe(4000);

    const end = normalizeAgentEvent(
      { hookEventName: "AfterAgent", session_id: "g1", prompt_response: "All tests pass." },
      "laptop",
    )!;
    expect(end.event).toBe("turn_end");
    expect(end.reply).toBe("All tests pass.");
  });

  test("OpenCode canonical event + shorthand custom webhook", () => {
    const oc = normalizeAgentEvent(
      {
        harness: "opencode",
        host: "devbox",
        sessionId: "oc-9",
        event: "tool_start",
        cwd: "/srv/repo",
        tool: { id: "c1", name: "edit", input: { filePath: "/srv/repo/index.ts" } },
      },
      "laptop",
    )!;
    expect(oc.harness).toBe("opencode");
    expect(oc.host).toBe("devbox");
    expect(oc.tool?.name).toBe("edit");

    const sh = normalizeAgentEvent({ session: "nightly", state: "waiting", detail: "deploy approval needed", host: "ci" }, "laptop")!;
    expect(sh.harness).toBe("custom");
    expect(sh.host).toBe("ci");
    expect(sh.event).toBe("notification");
    expect(sh.notification?.message).toBe("deploy approval needed");
  });

  test("gate responses match each harness contract", () => {
    expect(gateResponse("claude", "timeout")).toBe("");
    expect(JSON.parse(gateResponse("claude", "allow")).hookSpecificOutput.decision.behavior).toBe("allow");
    expect(formatGateResponse("gemini", "timeout")).toBe("{}");
    expect(JSON.parse(formatGateResponse("gemini", "allow"))).toEqual({ decision: "allow" });
    expect(JSON.parse(formatGateResponse("agy", "timeout"))).toEqual({ decision: "ask" });
    expect(JSON.parse(formatGateResponse("agy", "allow"))).toEqual({ decision: "allow" });
    expect(JSON.parse(formatGateResponse("agy", "deny")).decision).toBe("deny");
    expect(JSON.parse(formatGateResponse("gemini", "deny")).decision).toBe("deny");
    expect(JSON.parse(formatGateResponse("opencode", "timeout"))).toEqual({ decision: "ask" });
    expect(JSON.parse(formatGateResponse("opencode", "allow"))).toEqual({ decision: "allow" });
  });

  test("normalizes Antigravity PreToolUse for ask_question (read-only) and run_command (gate)", () => {
    const q = normalizeAgentEvent(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-ask",
        cwd: "/work/pocketdeck",
        toolCall: {
          id: "t-ask",
          name: "ask_question",
          args: {
            questions: [
              { question: "Deploy now?", is_multi_select: false, options: ["(Recommended) Yes", "Wait"] },
            ],
          },
        },
      },
      "laptop",
    )!;
    expect(q.harness).toBe("agy");
    expect(q.event).toBe("tool_start");
    expect(q.tool?.name).toBe("ask_question");

    const g = normalizeAgentEvent(
      {
        hookEventName: "PreToolUse",
        _gate: true,
        conversationId: "conv-gate",
        cwd: "/work/pocketdeck",
        toolCall: {
          id: "t-run",
          name: "run_command",
          args: { CommandLine: "bun test", toolSummary: "Run test suite" },
        },
      },
      "laptop",
    )!;
    expect(g.harness).toBe("agy");
    expect(g.event).toBe("permission");
    expect(g.tool?.name).toBe("run_command");
  });
});

describe("multi-machine sessions", () => {
  beforeEach(() => __resetSessions());

  test("same session_id on local and remote hosts never collide and remote shows name@host", () => {
    const k1 = onAgentEvent({ hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: "/tmp/app", prompt: "local" }, 1000, {
      localHost: "laptop",
    })!;
    const k2 = onAgentEvent(
      { hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: "/srv/app", prompt: "remote", _host: "gpu01", _reply: "Remote reply" },
      2000,
      { localHost: "laptop", sshHosts: { gpu01: "gpu01-alias" } },
    )!;
    expect(k1).toBe("s1");
    expect(k2).toBe(sessionKey("claude", "gpu01", "s1", "laptop"));
    expect(k1).not.toBe(k2);

    const st = agentsState(3000);
    expect(st.sessions.length).toBe(2);
    const rem = st.sessions.find((s) => s.id === k2)!;
    expect(rem.remote).toBe(true);
    expect(rem.host).toBe("gpu01");
    expect(rem.sshHost).toBe("gpu01-alias");
    expect(rem.label).toBe("app@gpu01");
    expect(rem.reply).toBe("Remote reply");
    expect(lastMessage(k2)).toBe("Remote reply");
    expect(st.hosts.sort()).toEqual(["gpu01", "laptop"]);
  });

  test("Gemini tool names produce human-readable activity sentences and changed files", () => {
    const key = onAgentEvent(
      { hookEventName: "BeforeTool", session_id: "g1", cwd: "/work/web", tool_name: "replace", tool_input: { file_path: "/work/web/app.tsx" } },
      1000,
      { localHost: "laptop" },
    )!;
    onAgentEvent({ hookEventName: "AfterTool", session_id: "g1", tool_name: "replace", tool_response: {} }, 1500, { localHost: "laptop" });
    onAgentEvent({ hookEventName: "AfterAgent", session_id: "g1", prompt_response: "Updated app.tsx." }, 2000, { localHost: "laptop" });
    const s = agentsState(2500).sessions.find((x) => x.id === key)!;
    expect(s.harness).toBe("gemini");
    expect(s.state).toBe("done");
    expect(s.changed).toEqual(["app.tsx"]);
    expect(s.reply).toBe("Updated app.tsx.");
  });

  test("Antigravity ask_question shows waiting question + string options and clears on PostToolUse; run_command heldFor reads CommandLine", () => {
    const key = onAgentEvent(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-q1",
        cwd: "/work/pocketdeck",
        toolCall: {
          id: "t1",
          name: "ask_question",
          args: {
            questions: [
              { question: "Which target?", is_multi_select: true, options: ["Linux", "macOS"] },
            ],
          },
        },
      },
      1000,
      { localHost: "laptop" },
    )!;
    let st = agentsState(1500);
    let s = st.sessions.find((x) => x.id === key)!;
    expect(s.state).toBe("waiting");
    expect(s.question).toEqual([
      {
        q: "Which target?",
        header: "",
        multi: true,
        options: [
          { label: "Linux", desc: "" },
          { label: "macOS", desc: "" },
        ],
      },
    ]);
    expect(st.alert.reason).toBe("asks you a question");

    // PostToolUse clears the question and returns to working
    onAgentEvent(
      {
        hookEventName: "PostToolUse",
        conversationId: "conv-q1",
        toolCall: { id: "t1", name: "ask_question" },
      },
      2000,
      { localHost: "laptop" },
    );
    s = agentsState(2100).sessions.find((x) => x.id === key)!;
    expect(s.state).toBe("working");
    expect(s.question).toBeNull();

    // Gate-held run_command populates command and why from CommandLine / toolSummary
    const held = {
      id: "p1",
      session: key,
      harness: "agy" as const,
      tool: "run_command",
      toolRaw: "run_command",
      input: { CommandLine: "bun test --watch", toolSummary: "Unit tests" },
      summary: "Unit tests",
      expires: 30_000,
    };
    st = agentsState(5000, held, [held]);
    s = st.sessions.find((x) => x.id === key)!;
    expect(s.held).toMatchObject({
      id: "p1",
      kind: "permission",
      tool: "run_command",
      command: "bun test --watch",
      why: "Unit tests",
    });
  });

  test("usage callback fires when an event includes token counts", () => {
    const seen: any[] = [];
    onAgentUsage((u) => seen.push(u));
    onAgentEvent(
      {
        harness: "opencode",
        host: "srv1",
        sessionId: "oc1",
        event: "turn_end",
        cwd: "/srv/bot",
        usage: { id: "u1", model: "claude-sonnet-4-6", input: 500, output: 200, cacheRead: 1000, cacheWrite: 0 },
      },
      5000,
      { localHost: "laptop" },
    );
    expect(seen.length).toBeGreaterThanOrEqual(1);
    expect(seen.at(-1)).toMatchObject({ harness: "opencode", host: "srv1", project: "bot" });
  });
});

describe("LAN agent auth & bind validation", () => {
  test("parseBindAddr handles IPv4, IPv6, and default port", () => {
    expect(parseBindAddr("100.64.0.1:7779")).toEqual({ hostname: "100.64.0.1", port: 7779, loopback: false });
    expect(parseBindAddr("100.64.0.1")).toEqual({ hostname: "100.64.0.1", port: 7779, loopback: false });
    expect(parseBindAddr("[::1]:7779")).toEqual({ hostname: "::1", port: 7779, loopback: true });
    expect(parseBindAddr("127.0.0.1:8080")).toEqual({ hostname: "127.0.0.1", port: 8080, loopback: true });
    expect(parseBindAddr("bad:99999")).toBeNull();
  });

  test("refuses non-loopback bind without >= 16-char token", () => {
    const bad = validateAgentListener("0.0.0.0:7779", "short");
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.error).toContain("DECKD_AGENT_TOKEN");

    const ok = validateAgentListener("100.64.0.1:7779", "0123456789abcdef0123");
    expect(ok.ok).toBe(true);
  });

  test("constant-time bearer token matching", () => {
    const tok = "secret-token-1234567890";
    expect(checkBearerToken(`Bearer ${tok}`, tok)).toBe(true);
    expect(checkBearerToken(`bearer ${tok}`, tok)).toBe(true);
    expect(checkBearerToken(`Bearer wrong-token-123456789`, tok)).toBe(false);
    expect(checkBearerToken(`Basic ${tok}`, tok)).toBe(false);
    expect(checkBearerToken(null, tok)).toBe(false);
  });
});

describe("multi-harness & remote usage aggregation", () => {
  const now = new Date(2026, 10, 25, 14, 30, 0).getTime();

  beforeEach(() => __resetUsage(now));

  test("aggregates across harnesses and hosts, labels remote projects with @host, persists across restart", () => {
    const ledger = join(tmp(), "usage-remote.jsonl");
    recordPushedUsage(
      {
        harness: "claude",
        host: "laptop",
        project: "pocketdeck",
        sessionId: "c1",
        usage: { id: "m1", model: "claude-opus-4-6", input: 1000, output: 3000, cacheRead: 9000, cacheWrite: 0, at: now },
      },
      { persistPath: ledger, now },
    );
    recordPushedUsage(
      {
        harness: "gemini",
        host: "buildbox",
        project: "api",
        sessionId: "g1",
        usage: { id: "m2", model: "gemini-2.5-pro", input: 2000, output: 1000, cacheRead: 0, cacheWrite: 0, at: now },
      },
      { persistPath: ledger, now },
    );
    // Duplicate message id must be ignored
    recordPushedUsage(
      {
        harness: "gemini",
        host: "buildbox",
        project: "api",
        sessionId: "g1",
        usage: { id: "m2", model: "gemini-2.5-pro", input: 2000, output: 1000, cacheRead: 0, cacheWrite: 0, at: now },
      },
      { persistPath: ledger, now },
    );

    const st = usageState(now, "laptop");
    expect(st.output).toBe("4.0k");
    expect(st.byHarness).toEqual([
      { name: "claude", out: "3.0k", pct: 75 },
      { name: "gemini", out: "1.0k", pct: 25 },
    ]);
    expect(st.byHost).toEqual([
      { name: "laptop", out: "3.0k", pct: 75 },
      { name: "buildbox", out: "1.0k", pct: 25 },
    ]);
    expect(st.projects.map((p) => p.name)).toEqual(["pocketdeck", "api@buildbox"]);

    // Simulate deckd restart: reset memory and reload ledger
    expect(readFileSync(ledger, "utf8").trim().split("\n").length).toBe(2);
    __resetUsage(now);
    expect(loadRemoteUsage(ledger, now)).toBe(2);
    expect(usageState(now, "laptop").output).toBe("4.0k");
  });

  test("parseGeminiSessionFile parses local Gemini CLI chat JSON", () => {
    const sample = JSON.stringify({
      sessionId: "gs-1",
      messages: [
        { type: "user", content: "hi" },
        {
          id: "gm-1",
          type: "gemini",
          model: "gemini-2.5-pro",
          timestamp: new Date(now).toISOString(),
          content: "hello",
          tokens: { input: 500, output: 120, cached: 300 },
        },
      ],
    });
    const rows = parseGeminiSessionFile(sample);
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ id: "gm-1", model: "gemini-2.5-pro", sessionId: "gs-1" });
    expect(rows[0]!.usage).toEqual({ input: 500, output: 120, cacheRead: 300, cacheWrite: 0 });
  });
});
