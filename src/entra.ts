import { createHash } from "node:crypto";

import { decodeJwt } from "jose";

import type { Principal } from "./auth.ts";
import { ENTRA_API_CLIENT_ID, ENTRA_CONNECT_URL, ENTRA_EXCHANGE_AUDIENCE, ENTRA_EXCHANGE_URL } from "./config.ts";
import { logEvent } from "./log.ts";

export const ENTRA_SUBJECT_TYPE = "urn:kamai:token-type:entra-access-token";
const MICROSOFT_ISSUER = "https://login.microsoftonline.com/";

export class EntraRefused extends Error {
  constructor(readonly status: 401 | 503, message: string) {
    super(message);
  }
}

export const entraEnabled = (): boolean => !!(ENTRA_EXCHANGE_URL && ENTRA_API_CLIENT_ID);

const TOKEN_STORE_CLIENT_ID = "ab3be6b7-f5df-413d-ac2d-abf1e3fd9c0b";

// Unverified, so it decides nothing: it only spares the sign-in service and the API layer a token that cannot be ours.
export function plausibleEntraToken(token: string, now = Date.now() / 1000): boolean {
  try {
    const claims = decodeJwt(token);
    return (
      typeof claims.aud === "string" && claims.aud.toLowerCase() === ENTRA_API_CLIENT_ID &&
      claims.azp === TOKEN_STORE_CLIENT_ID && claims.ver === "2.0" &&
      typeof claims.exp === "number" && claims.exp > now
    );
  } catch {
    return false;
  }
}

// Microsoft tokens the exchange refused, per address, in this process. An address past the cap is refused here
// until its window ends; a token that verified never counts. `pending` are exchanges in flight: they hold a place
// against the cap but are not refusals, so a cap full only of them asks the client back in a second.
const REFUSED_PER_ADDRESS = 20;
const REFUSED_WINDOW_S = 600;
const REFUSED_ADDRESSES_MAX = 10_000;
const refusedBy = new Map<string, { count: number; pending: number; since: number }>();

type RefusalEntry = { count: number; pending: number; since: number };

// Room for a new address: expired windows first (insertion order is window order), then an idle address below the
// cap, then the oldest idle cap. Evicting a cap is a deliberate choice of availability over a few more forged
// exchanges. An entry with exchanges in flight is never evicted: that would
// lift its concurrency limit; with only such entries left, the new address waits (null).
function makeRoom(now: number): boolean {
  for (const [key, entry] of refusedBy) {
    if (refusedBy.size < REFUSED_ADDRESSES_MAX) return true;
    if (now - entry.since < REFUSED_WINDOW_S) break;
    if (entry.pending === 0) refusedBy.delete(key);
  }
  if (refusedBy.size < REFUSED_ADDRESSES_MAX) return true;
  for (const [key, entry] of refusedBy) {
    if (entry.count < REFUSED_PER_ADDRESS && entry.pending === 0) {
      refusedBy.delete(key);
      return true;
    }
  }
  for (const [key, entry] of refusedBy) {
    if (entry.pending === 0) {
      refusedBy.delete(key);
      logEvent("mcp_entra_refusal_cap_evicted", {}, undefined, "WARNING");
      return true;
    }
  }
  return false;
}

function entryFor(address: string, now: number): RefusalEntry | null {
  const entry = refusedBy.get(address);
  if (entry && now - entry.since < REFUSED_WINDOW_S) return entry;
  refusedBy.delete(address);
  if (!makeRoom(now)) return null;
  const fresh = { count: 0, pending: entry?.pending ?? 0, since: now };
  refusedBy.set(address, fresh);
  return fresh;
}

// Taken before the exchange is awaited, so concurrent requests from one address cannot all pass a stale count.
// Implausible tokens never take one.
export function reserveRefusal(address: string, now = Date.now() / 1000): boolean {
  const entry = entryFor(address, now);
  if (!entry || entry.count + entry.pending >= REFUSED_PER_ADDRESS) return false;
  entry.pending += 1;
  return true;
}

// The exchange said 401: the reservation becomes a refusal for the rest of the window.
export function keepRefusal(address: string, now = Date.now() / 1000): void {
  const entry = entryFor(address, now);
  if (!entry) return;
  entry.pending = Math.max(0, entry.pending - 1);
  entry.count += 1;
}

export function refusalAddressesForTests(): number {
  return refusedBy.size;
}

export function resetRefusalsForTests(): void {
  refusedBy.clear();
}

// An answer or «unavailable»: the reservation is given back.
export function releaseRefusal(address: string): void {
  const entry = refusedBy.get(address);
  if (entry) entry.pending = Math.max(0, entry.pending - 1);
}

// Seconds until a full address may ask again: the cap answers 429 with this, never a verdict on the token.
export function refusalRetryAfter(address: string, now = Date.now() / 1000): number {
  const entry = refusedBy.get(address);
  if (!entry || entry.count < REFUSED_PER_ADDRESS) return 1;
  return Math.max(1, Math.ceil(entry.since + REFUSED_WINDOW_S - now));
}

// Read unverified, only to route: the sign-in service and the API layer decide. Anything that does not parse is ours to verify as usual.
export function isEntraToken(token: string): boolean {
  try {
    const iss = decodeJwt(token).iss;
    return typeof iss === "string" && iss.startsWith(MICROSOFT_ISSUER);
  } catch {
    return false;
  }
}

export const CONNECT_TEXT =
  "Your Microsoft account is not connected to a Kamai account yet. Connect it once and ask again: open " +
  `${ENTRA_CONNECT_URL}, sign in to Kamai, and choose Connect next to Microsoft. ` +
  "If you have no Kamai account, create one there first.";

type IdTokenSource = (audience: string) => Promise<string>;
const METADATA_IDENTITY_URL = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";
const ID_TOKEN_REUSE_MS = 50 * 60 * 1000;
let callerToken: { token: string; until: number } | null = null;

async function metadataIdToken(audience: string): Promise<string> {
  if (callerToken && callerToken.until > Date.now()) return callerToken.token;
  const res = await fetch(`${METADATA_IDENTITY_URL}?audience=${encodeURIComponent(audience)}&format=full`, {
    headers: { "Metadata-Flavor": "Google" },
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) throw new Error(`metadata identity ${res.status}`);
  callerToken = { token: (await res.text()).trim(), until: Date.now() + ID_TOKEN_REUSE_MS };
  return callerToken.token;
}

let idTokenSource: IdTokenSource = metadataIdToken;

export function setEntraIdTokenSourceForTests(source: IdTokenSource | null): void {
  idTokenSource = source ?? metadataIdToken;
  callerToken = null;
  cache.clear();
  refusedBy.clear();
}

// In this process only, keyed by a hash of the Microsoft token; never logged, never shared.
const CACHE_MAX = 5_000;
const EXPIRY_MARGIN_S = 30;
type Entry = { principal: Principal | null; until: number };
const cache = new Map<string, Entry>();

function remember(key: string, entry: Entry): void {
  cache.delete(key);
  while (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(key, entry);
}

const expOf = (token: string): number => {
  try {
    const exp = decodeJwt(token).exp;
    return typeof exp === "number" ? exp : 0;
  } catch {
    return 0;
  }
};

// The Kamai principal for a Copilot Entra token, or null when its Microsoft account has no Kamai binding yet.
export async function entraPrincipal(entraToken: string, verify: (token: string) => Promise<Principal>): Promise<Principal | null> {
  const key = createHash("sha256").update(entraToken).digest("hex");
  const now = Date.now() / 1000;
  const hit = cache.get(key);
  if (hit && hit.until > now) return hit.principal;
  if (hit) cache.delete(key);

  let res: Response;
  try {
    res = await fetch(ENTRA_EXCHANGE_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${await idTokenSource(ENTRA_EXCHANGE_AUDIENCE)}`,
      },
      body: JSON.stringify({ subject_token_type: ENTRA_SUBJECT_TYPE, subject_token: entraToken }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    logEvent("mcp_entra_exchange_failed", { reason: err instanceof Error ? err.message.slice(0, 120) : "fetch" }, undefined, "WARNING");
    throw new EntraRefused(503, "sign-in service unavailable");
  }
  const body = (await res.json().catch(() => ({}))) as { access_token?: unknown; error?: unknown };
  const entraExp = expOf(entraToken);
  // Only the sign-in service's explicit answer means «not linked»; a bare 404 (a missing route, a proxy) is «unavailable».
  if ((res.status === 404 && body.error === "entra_not_linked") || (res.status === 403 && body.error === "entra_link_refused")) {
    // A short memory of "not linked": the person is about to go and connect, and must not wait for the token to expire.
    remember(key, { principal: null, until: Math.min(entraExp, now + 60) });
    return null;
  }
  if (res.ok && typeof body.access_token === "string") {
    let principal: Principal;
    try {
      principal = await verify(body.access_token);
    } catch (err) {
      // the sign-in service has just minted this token, so failing to verify it is ours (a key fetch, a rotation), not a verdict.
      logEvent("mcp_entra_exchange_failed", { reason: `verify: ${err instanceof Error ? err.message.slice(0, 120) : "error"}` }, undefined,
        "WARNING");
      throw new EntraRefused(503, "sign-in service unavailable");
    }
    remember(key, { principal, until: Math.min(entraExp, expOf(body.access_token)) - EXPIRY_MARGIN_S });
    return principal;
  }
  if (res.status === 401) throw new EntraRefused(401, "token rejected");
  logEvent("mcp_entra_exchange_failed", { reason: `status ${res.status}`, error: typeof body.error === "string" ? body.error : null }, undefined,
    "WARNING");
  throw new EntraRefused(503, "sign-in service unavailable");
}

// What an Entra principal with no Kamai binding may reach (SDK v2): the handshake, the tool and widget
// listings, and the static ui:// widgets. Every tools/call answers with the connect link; anything else a v2 server
// registers (prompts, completion, tasks, logging, subscriptions…) is removed, so it answers «method not found».
const UNLINKED_ALLOWED = new Set([
  "initialize",
  "ping",
  "server/discover",
  "tools/list",
  "resources/list",
  "resources/templates/list",
  "resources/read",
]);

type Handlers = {
  _requestHandlers: Map<string, (request: { params?: { uri?: unknown } }, ctx: unknown) => unknown>;
  _notificationHandlers: Map<string, unknown>;
  removeRequestHandler(method: string): void;
  removeNotificationHandler(method: string): void;
  setRequestHandler(method: "tools/call", handler: () => unknown): void;
  fallbackRequestHandler?: unknown;
  fallbackNotificationHandler?: unknown;
};

export function lockTo(low: unknown, allowed: ReadonlySet<string>, notifications = false): void {
  const server = low as Handlers;
  for (const method of [...server._requestHandlers.keys()]) {
    if (!allowed.has(method)) server.removeRequestHandler(method);
  }
  server.fallbackRequestHandler = undefined;
  if (!notifications) return;
  for (const method of [...server._notificationHandlers.keys()]) {
    if (!allowed.has(method)) server.removeNotificationHandler(method);
  }
  server.fallbackNotificationHandler = undefined;
}

export function lockToConnectLink(low: unknown): void {
  const server = low as Handlers;
  lockTo(low, new Set([...UNLINKED_ALLOWED, "tools/call"]));
  server.setRequestHandler("tools/call", () => ({ content: [{ type: "text", text: CONNECT_TEXT }], isError: true }));
  const read = server._requestHandlers.get("resources/read");
  if (read) {
    server._requestHandlers.set("resources/read", (request, ctx) => {
      const uri = request?.params?.uri;
      if (typeof uri !== "string" || !uri.startsWith("ui://")) throw new Error("Connect Microsoft to Kamai first");
      return read(request, ctx);
    });
  }
}

// Methods still served to an unlinked principal, for the test that walks every registered method.
export const unlinkedServedMethods = (low: unknown): string[] => [...(low as Handlers)._requestHandlers.keys()].sort();
export const servedNotifications = (low: unknown): string[] => [...(low as Handlers)._notificationHandlers.keys()].sort();
