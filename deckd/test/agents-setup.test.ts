import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_EVENTS,
  GEMINI_EVENTS,
  installLocalHarness,
  mergeClaudeSettings,
  mergeGeminiSettings,
  parseHarnesses,
  removeClaudeSettings,
  removeGeminiSettings,
  uninstallLocalHarness,
} from "../agents-setup.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "deckd-setup-"));

describe("agents-setup CLI", () => {
  test("parseHarnesses validates single, comma-separated, and all", () => {
    expect(parseHarnesses("all")).toEqual(["claude", "agy", "gemini", "opencode"]);
    expect(parseHarnesses("agy,gemini,opencode")).toEqual(["agy", "gemini", "opencode"]);
    expect(parseHarnesses("claude")).toEqual(["claude"]);
    expect(() => parseHarnesses("bogus")).toThrow();
  });

  test("Claude settings merge is idempotent and preserves unrelated user hooks", () => {
    const orig = {
      theme: "dark",
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/my-audit.sh" }] }],
      },
    };
    const once = mergeClaudeSettings(orig, { hookCmd: "/p/claude-hook.sh", gateCmd: "/p/claude-gate.sh", gate: true });
    const twice = mergeClaudeSettings(once, { hookCmd: "/p/claude-hook.sh", gateCmd: "/p/claude-gate.sh", gate: true });
    expect(twice).toEqual(once);
    expect(Object.keys((once.hooks as any) ?? {}).length).toBe(CLAUDE_EVENTS.length + 1);
    expect((once.hooks as any).PreToolUse.length).toBe(2); // user hook + PocketDeck hook

    const removed = removeClaudeSettings(once);
    expect((removed.hooks as any).PreToolUse.length).toBe(1);
    expect((removed.hooks as any).PreToolUse[0].hooks[0].command).toBe("/usr/local/bin/my-audit.sh");
    expect((removed.hooks as any).PermissionRequest).toBeUndefined();
  });

  test("Gemini settings merge uses matcher '*' and ms timeouts, cleanly removable", () => {
    const once = mergeGeminiSettings({}, { hookCmd: "/p/gemini-hook.sh", gateCmd: "/p/gemini-gate.sh", gate: true });
    expect(Object.keys((once.hooks as any) ?? {}).length).toBe(GEMINI_EVENTS.length);
    const bt = (once.hooks as any).BeforeTool[0];
    expect(bt.matcher).toBe("*");
    expect(bt.hooks[0].command).toBe("/p/gemini-gate.sh");
    expect(bt.hooks[0].timeout).toBe(35000);

    const removed = removeGeminiSettings(once);
    expect(removed.hooks).toBeUndefined();
  });

  test("installLocalHarness and uninstallLocalHarness round-trip all 4 harnesses in a sandbox HOME", () => {
    const home = tmp();
    for (const h of ["claude", "agy", "gemini", "opencode"] as const) {
      installLocalHarness(h, { home, gate: false });
    }
    expect(existsSync(join(home, ".claude/settings.json"))).toBe(true);
    expect(existsSync(join(home, ".gemini/config/hooks.json"))).toBe(true);
    expect(existsSync(join(home, ".gemini/settings.json"))).toBe(true);
    expect(existsSync(join(home, ".config/opencode/plugins/pocketdeck.js"))).toBe(true);

    // Pre-existing file backup check
    writeFileSync(join(home, ".claude/settings.json"), '{"keep":true}\n');
    installLocalHarness("claude", { home, gate: true });
    expect(JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8")).keep).toBe(true);

    for (const h of ["claude", "agy", "gemini", "opencode"] as const) {
      uninstallLocalHarness(h, { home });
    }
    expect(existsSync(join(home, ".config/opencode/plugins/pocketdeck.js"))).toBe(false);
    expect(JSON.parse(readFileSync(join(home, ".gemini/config/hooks.json"), "utf8"))).toEqual({});
    expect(JSON.parse(readFileSync(join(home, ".gemini/settings.json"), "utf8"))).toEqual({});
  });

  test("agy-hook.sh prints '{}' for Stop, allow for PreToolUse ask_question, and ask for other PreToolUse", async () => {
    const script = join(import.meta.dir, "..", "hooks", "agy-hook.sh");
    const run = async (payload: Record<string, unknown>) => {
      const proc = Bun.spawn(["sh", script], {
        stdin: new Response(JSON.stringify(payload)),
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, POCKETDECK_URL: "http://127.0.0.1:1" },
      });
      const out = await new Response(proc.stdout).text();
      const code = await proc.exited;
      expect(code).toBe(0);
      return JSON.parse(out.trim());
    };
    expect(await run({ hookEventName: "Stop", conversationId: "c-1", cwd: "/work/demo" })).toEqual({});
    expect(
      await run({
        hookEventName: "PreToolUse",
        conversationId: "c-1",
        toolCall: { id: "t1", name: "ask_question", args: { questions: [{ question: "Go?", options: ["Yes"] }] } },
      }),
    ).toEqual({ decision: "allow" });
    expect(
      await run({
        hookEventName: "PreToolUse",
        conversationId: "c-1",
        toolCall: { id: "t2", name: "run_command", args: { CommandLine: "ls" } },
      }),
    ).toEqual({ decision: "ask" });
  });

  test("agy-gate.sh falls back to {'decision':'ask'} when deckd is unreachable", async () => {
    const script = join(import.meta.dir, "..", "hooks", "agy-gate.sh");
    const proc = Bun.spawn(["sh", script], {
      stdin: new Response(
        JSON.stringify({
          hookEventName: "PreToolUse",
          conversationId: "c-1",
          toolCall: { id: "t1", name: "run_command", args: { CommandLine: "echo hi" } },
        }),
      ),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, POCKETDECK_URL: "http://127.0.0.1:1" },
    });
    const out = await new Response(proc.stdout).text();
    const code = await proc.exited;
    expect(code).toBe(0);
    expect(JSON.parse(out.trim())).toEqual({ decision: "ask" });
  });

  test("installLocalHarness agy installs ask_question PreToolUse passively and run_command gate with --gate", () => {
    const home = tmp();
    installLocalHarness("agy", { home, gate: false });
    const p = join(home, ".gemini", "config", "hooks.json");
    let parsed = JSON.parse(readFileSync(p, "utf8"));
    expect(parsed.pocketdeck.PreToolUse.map((g: any) => g.matcher)).toEqual(["ask_question"]);

    installLocalHarness("agy", { home, gate: true });
    parsed = JSON.parse(readFileSync(p, "utf8"));
    expect(parsed.pocketdeck.PreToolUse.map((g: any) => g.matcher)).toEqual(["ask_question", "run_command"]);
    expect(parsed.pocketdeck.PreToolUse[1].hooks[0].command).toContain("agy-gate.sh");
    expect(parsed.pocketdeck.PreToolUse[1].hooks[0].timeout).toBe(35);
  });

  test("gemini-hook.sh prints strictly valid JSON '{}' even when deckd is unreachable", async () => {
    const script = join(import.meta.dir, "..", "hooks", "gemini-hook.sh");
    const proc = Bun.spawn(["sh", script], {
      stdin: new Response(JSON.stringify({ hookEventName: "AfterAgent", session_id: "t1", prompt_response: "hi" })),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, POCKETDECK_URL: "http://127.0.0.1:1" },
    });
    const out = await new Response(proc.stdout).text();
    const code = await proc.exited;
    expect(code).toBe(0);
    expect(JSON.parse(out.trim())).toEqual({});
  });
});
