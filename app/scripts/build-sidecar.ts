#!/usr/bin/env bun
// Compiles deckd into a self-contained sidecar binary for Tauri (`binaries/deckd-<triple>`)
// and stages static UI + baked tablet SVG icons into `src-tauri/resources/`.

import { $ } from "bun";
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

const APP_DIR = join(import.meta.dir, "..");
const ROOT_DIR = join(APP_DIR, "..");
const TAURI_DIR = join(APP_DIR, "src-tauri");
const BIN_DIR = join(TAURI_DIR, "binaries");
const RES_DIR = join(TAURI_DIR, "resources");

function detectTriple(): string {
  const argIdx = Bun.argv.indexOf("--target");
  if (argIdx > 0 && Bun.argv[argIdx + 1]) return Bun.argv[argIdx + 1]!;
  if (process.env.TAURI_ENV_TARGET_TRIPLE) return process.env.TAURI_ENV_TARGET_TRIPLE;
  const rustc = Bun.which("rustc") ?? `${process.env.HOME}/.cargo/bin/rustc`;
  const r = Bun.spawnSync([rustc, "-vV"], { stdout: "pipe", stderr: "pipe" });
  const m = /^host:\s+(\S+)/m.exec(r.stdout.toString());
  if (!m) throw new Error("unable to detect Rust target triple (pass --target <triple>)");
  return m[1]!;
}

function bunTargetForTriple(triple: string): string | null {
  switch (triple) {
    case "x86_64-unknown-linux-gnu":
      return "bun-linux-x64";
    case "aarch64-unknown-linux-gnu":
      return "bun-linux-arm64";
    case "aarch64-apple-darwin":
      return "bun-darwin-arm64";
    case "x86_64-apple-darwin":
      return "bun-darwin-x64";
    case "x86_64-pc-windows-msvc":
      return "bun-windows-x64";
    default:
      return null;
  }
}

const triple = detectTriple();
const bunTarget = bunTargetForTriple(triple);
const ext = triple.includes("windows") ? ".exe" : "";
const outFile = join(BIN_DIR, `deckd-${triple}${ext}`);

mkdirSync(BIN_DIR, { recursive: true });
console.log(`compiling deckd sidecar for ${triple} → ${outFile}`);

const args = ["build", "--compile", "--minify", join(ROOT_DIR, "deckd", "main.ts"), "--outfile", outFile];
if (bunTarget) args.push(`--target=${bunTarget}`);
const res = await $`${process.execPath} ${args}`.nothrow();
if (res.exitCode !== 0) {
  console.error("bun build --compile failed");
  process.exit(res.exitCode);
}

// Keep existing Cargo target/{debug,release}/deckd sidecar copies in sync (atomic replace avoids ETXTBSY)
for (const profile of ["debug", "release"]) {
  const dst = join(TAURI_DIR, "target", profile, `deckd${ext}`);
  if (existsSync(dst)) {
    const tmp = `${dst}.tmp`;
    cpSync(outFile, tmp);
    renameSync(tmp, dst);
    console.log(`synced sidecar → ${dst}`);
  }
}

// Stage UI and baked tablet icons as Tauri resources
const uiDest = join(RES_DIR, "ui");
const iconsDest = join(RES_DIR, "icons");
rmSync(uiDest, { recursive: true, force: true });
rmSync(iconsDest, { recursive: true, force: true });
mkdirSync(uiDest, { recursive: true });
mkdirSync(iconsDest, { recursive: true });

cpSync(join(ROOT_DIR, "deckd", "ui"), uiDest, { recursive: true });

const srcIcons = join(ROOT_DIR, "pocketjs", "apps", "desk", "icons");
if (existsSync(srcIcons)) {
  let count = 0;
  for (const f of readdirSync(srcIcons)) {
    if (!/^[a-z-]+-(?:32|48)[ld]\.svg$/.test(f)) continue;
    cpSync(join(srcIcons, f), join(iconsDest, f));
    count++;
  }
  console.log(`staged ${count} baked tablet SVG icons into ${iconsDest}`);
} else {
  console.warn(`warning: ${srcIcons} not found — tablet icon preview SVGs skipped`);
}

console.log("sidecar + resources ready ✓");
