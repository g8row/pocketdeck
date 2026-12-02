import { describe, expect, test } from "bun:test";
import { appConfigDir, defaultConfig, normalizeConfig } from "../deckconfig.ts";
import { inspectHooks, mergeHooks, removeHooks, resolveHookCommands, STANDARD_HOOK_EVENTS } from "../hooks-install.ts";
import { parseMacBrightnessIoreg, parseMacDndAssertions, parseMacNightLight } from "../platform/darwin.ts";

describe("claude hooks manager", () => {
  test("merges PocketDeck hooks while preserving unrelated user hooks and settings", () => {
    const initial = {
      model: "claude-sonnet",
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/audit-bash", timeout: 5 }] }],
        SessionStart: [{ hooks: [{ type: "command", command: "/old/path/claude-hook.sh", timeout: 3 }] }],
      },
    };
    const merged = mergeHooks(initial, {
      hookCmd: "/opt/pocketdeck/deckd hook",
      gateCmd: "/opt/pocketdeck/deckd gate",
      enableGate: true,
    });
    expect(merged.model).toBe("claude-sonnet");
    expect(merged.hooks?.PreToolUse?.length).toBe(2);
    expect(merged.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command).toBe("/usr/local/bin/audit-bash");
    expect(merged.hooks?.SessionStart?.length).toBe(1);
    expect(merged.hooks?.SessionStart?.[0]?.hooks?.[0]?.command).toBe("/opt/pocketdeck/deckd hook");
    expect(merged.hooks?.PermissionRequest?.[0]?.hooks?.[0]?.command).toBe("/opt/pocketdeck/deckd gate");

    const status = inspectHooks(merged, "/tmp/settings.json", true);
    expect(status.installed).toBe(true);
    expect(status.installedCount).toBe(STANDARD_HOOK_EVENTS.length);
    expect(status.gateInstalled).toBe(true);
  });

  test("removeHooks strips only PocketDeck entries and leaves user hooks intact", () => {
    const merged = mergeHooks(
      {
        theme: "dark",
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "/usr/local/bin/my-stop-hook" }] }],
        },
      },
      { hookCmd: "deckd hook", gateCmd: "deckd gate", enableGate: true },
    );
    const cleaned = removeHooks(merged);
    expect(cleaned.theme).toBe("dark");
    expect(cleaned.hooks?.Stop?.length).toBe(1);
    expect(cleaned.hooks?.Stop?.[0]?.hooks?.[0]?.command).toBe("/usr/local/bin/my-stop-hook");
    expect(cleaned.hooks?.SessionStart).toBeUndefined();
    expect(cleaned.hooks?.PermissionRequest).toBeUndefined();
  });

  test("resolveHookCommands picks binary subcommands when compiled and shell scripts under bun", () => {
    const bin = resolveHookCommands({ execPath: "/Applications/PocketDeck.app/Contents/MacOS/deckd", compiled: true });
    expect(bin.mode).toBe("binary");
    expect(bin.hookCmd).toBe("/Applications/PocketDeck.app/Contents/MacOS/deckd hook");
    expect(bin.gateCmd).toBe("/Applications/PocketDeck.app/Contents/MacOS/deckd gate");

    const spaced = resolveHookCommands({ execPath: "/Applications/Pocket Deck.app/Contents/MacOS/deckd", compiled: true });
    expect(spaced.hookCmd).toBe('"/Applications/Pocket Deck.app/Contents/MacOS/deckd" hook');

    const dev = resolveHookCommands({ execPath: "/usr/bin/bun", deckdDir: "/srv/pocketdeck/deckd", compiled: false });
    expect(dev.mode).toBe("script");
    expect(dev.hookCmd).toBe("/srv/pocketdeck/deckd/hooks/claude-hook.sh");
  });
});

describe("app mode config paths and transport config", () => {
  test("appConfigDir follows OS conventions", () => {
    expect(appConfigDir("darwin", "/tmp/u")).toBe("/tmp/u/Library/Application Support/PocketDeck");
    expect(appConfigDir("linux", "/tmp/u", "")).toBe("/tmp/u/.config/pocketdeck");
    expect(appConfigDir("linux", "/tmp/u", "/tmp/xdg")).toBe("/tmp/xdg/pocketdeck");
  });

  test("normalizeConfig keeps optional transport overrides and omits them when absent", () => {
    const base = normalizeConfig(defaultConfig());
    expect(base.transport).toBeUndefined();
    const withTr = normalizeConfig({ ...base, transport: { sshTarget: "root@172.16.42.1", adb: false } });
    expect(withTr.transport).toEqual({ sshTarget: "root@172.16.42.1", adb: false });
  });
});

describe("macOS parity parsers", () => {
  test("parseMacDndAssertions detects active Focus assertion records", () => {
    expect(parseMacDndAssertions('{"data":[{"storeAssertionRecords":[{"assertionDetails":{}}]}]}')).toBe(true);
    expect(parseMacDndAssertions('{"data":[{"storeAssertionRecords":[]}]}')).toBe(false);
    expect(parseMacDndAssertions("not json")).toBeNull();
  });

  test("parseMacNightLight reads status output", () => {
    expect(parseMacNightLight("Night Shift: on\n")).toBe(true);
    expect(parseMacNightLight("off")).toBe(false);
    expect(parseMacNightLight("")).toBeNull();
  });

  test("parseMacBrightnessIoreg extracts percentage from value/max", () => {
    const sample = '"IODisplayParameters" = {"brightness"={"min"=0,"max"=1024,"value"=512}}';
    expect(parseMacBrightnessIoreg(sample)).toBe(50);
    expect(parseMacBrightnessIoreg("nothing here")).toBeNull();
  });
});
