// Auth and bind-address helpers for deckd's optional non-loopback agent listener
// (`DECKD_AGENT_BIND` + `DECKD_AGENT_TOKEN`). Loopback traffic (local hooks and
// SSH RemoteForward on 127.0.0.1:7778) needs no token; any non-loopback bind
// refuses to start unless a >= 16-char token is configured and validates every
// request with constant-time comparison.

import { timingSafeEqual } from "node:crypto";

export const MIN_AGENT_TOKEN_LEN = 16;

export interface BindSpec {
  hostname: string;
  port: number;
  loopback: boolean;
}

export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

/** Parse "100.64.0.1:7779", "0.0.0.0:7779", "[::1]:7779", or "100.64.0.1" (default port 7779). */
export function parseBindAddr(raw: string | undefined, defaultPort = 7779): BindSpec | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  let hostname = s;
  let port = defaultPort;
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(s);
  if (v6) {
    hostname = v6[1]!;
    if (v6[2]) port = Number(v6[2]);
  } else {
    const idx = s.lastIndexOf(":");
    if (idx > 0 && !s.slice(0, idx).includes(":")) {
      hostname = s.slice(0, idx);
      port = Number(s.slice(idx + 1));
    }
  }
  if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { hostname, port, loopback: isLoopbackHost(hostname) };
}

/** Validate `DECKD_AGENT_BIND` + `DECKD_AGENT_TOKEN` before opening a listener. */
export function validateAgentListener(
  bindRaw: string | undefined,
  tokenRaw: string | undefined,
): { ok: true; spec: BindSpec; token: string } | { ok: false; error?: string } {
  if (!bindRaw?.trim()) return { ok: false };
  const spec = parseBindAddr(bindRaw);
  if (!spec) return { ok: false, error: `invalid DECKD_AGENT_BIND "${bindRaw}" (expected host:port)` };
  const token = (tokenRaw ?? "").trim();
  if (!spec.loopback && token.length < MIN_AGENT_TOKEN_LEN) {
    return {
      ok: false,
      error: `refusing to bind ${spec.hostname}:${spec.port} without DECKD_AGENT_TOKEN (at least ${MIN_AGENT_TOKEN_LEN} chars)`,
    };
  }
  return { ok: true, spec, token };
}

/** Constant-time `Authorization: Bearer <token>` check. */
export function checkBearerToken(header: string | null, expected: string): boolean {
  if (!expected) return false;
  if (!header) return false;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!m) return false;
  const got = Buffer.from(m[1]!, "utf8");
  const exp = Buffer.from(expected, "utf8");
  if (got.length !== exp.length) return false;
  return timingSafeEqual(got, exp);
}
