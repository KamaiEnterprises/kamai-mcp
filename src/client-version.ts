import { logEvent } from "./log.ts";

// Client-sent, logs only: never part of an access decision.
const ALLOWED = /^[A-Za-z0-9._ /+-]{1,64}$/;
const WINDOW_MS = 3_600_000;
const MAX_SEEN = 10_000;
// A signed-in client cycling version strings must not turn one hour into thousands of lines.
const PER_UID = 5;
const seen = new Map<string, number>();
const perUid = new Map<string, { start: number; count: number }>();

function remember<V>(store: Map<string, V>, key: string, value: V): void {
  store.delete(key);
  store.set(key, value);
  while (store.size > MAX_SEEN) store.delete(store.keys().next().value as string);
}

export function clean(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const v = value.trim();
  return ALLOWED.test(v) ? v : "invalid";
}

/** One `client_version_seen` per (uid, client, version, protocol) per hour per instance, from an initialize. */
export function noteInitialize(uid: string | null, params: unknown, now = Date.now()): boolean {
  const p = (params ?? {}) as { clientInfo?: { name?: unknown; version?: unknown }; protocolVersion?: unknown };
  const data = {
    surface: "mcp",
    uid,
    client: clean(p.clientInfo?.name) ?? "none",
    version: clean(p.clientInfo?.version),
    protocol: clean(p.protocolVersion),
  };
  const key = JSON.stringify(data);
  const last = seen.get(key);
  if (last !== undefined && now - last < WINDOW_MS) return false;
  const who = uid ?? "anon";
  let quota = perUid.get(who);
  if (!quota || now - quota.start >= WINDOW_MS) quota = { start: now, count: 0 };
  if (quota.count >= PER_UID) return false;
  remember(perUid, who, { start: quota.start, count: quota.count + 1 });
  remember(seen, key, now);
  try {
    logEvent("client_version_seen", data);
  } catch {
    // telemetry never fails an initialize
  }
  return true;
}

export function _resetForTests(): void {
  seen.clear();
  perUid.clear();
}
