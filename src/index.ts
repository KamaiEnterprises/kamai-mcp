import { createMcpHandler, originValidationResponse, PROTOCOL_VERSION_META_KEY, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { Readable } from "node:stream";
import express from "express";
import type { NextFunction, Request, Response } from "express";

import {
  ANON_METHODS,
  clientFamily,
  MCP_PATH,
  OPENAI_APPS_CHALLENGE_TOKEN,
  PORT,
  PUBLIC_URL,
  RESOURCE_URL,
} from "./config.ts";
import { flushBeforeResponse, instrumentServer, refusalReporter } from "./analytics.ts";
import { ANONYMOUS, protectedResourceMetadata, requireBearer } from "./auth.ts";
import { lockTo, lockToConnectLink } from "./entra.ts";
import { logEvent, once, spend } from "./log.ts";
import type { LogUser } from "./log.ts";
import { buildServer, serverShell } from "./server.ts";
import type { HostHints } from "./server.ts";
import { noteInitialize } from "./client-version.ts";

const app = express();

// JSON media type only, matched by parsed type rather than substring: the SDK accepts any
// content type containing "application/json" and reads the body itself when nothing was
// parsed here, which would let "application/json-patch+json" skip the size limit.
// Read from the header, not req.is(): that helper answers null when a request carries no
// Content-Length or Transfer-Encoding, which would turn an empty JSON-typed POST into a
// 415 instead of the parse error the SDK gives it.
function requireJson(req: Request, res: Response, next: NextFunction): void {
  const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/json") {
    res.status(415).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Unsupported Media Type: Content-Type must be application/json" },
      id: null,
    });
    return;
  }
  next();
}

// After the bearer check. A request with no Authorization header at all is parsed before any check to read its method,
// so under its own 64 KB limit. No inflate: MCP clients do not compress.
const parseJson = express.json({ limit: "1mb", inflate: false });
const parseTokenlessJson = express.json({ limit: "64kb", inflate: false });

// One message per request. The SDK dispatches every element of a JSON-RPC array and
// rescans its response map per element, which is quadratic CPU plus one upstream call
// per element from a single request; no client of this server batches.
function rejectBatch(req: Request, res: Response, next: NextFunction): void {
  // body-parser hands an empty body to the route as {}; the SDK refuses the same
  // request as a parse error, so it is refused here with the same answer.
  if (req.body === undefined || (typeof req.body === "object" && req.body !== null && Object.keys(req.body).length === 0 && !Array.isArray(req.body))) {
    res.status(400).json({
      jsonrpc: "2.0",
      error: { code: -32700, message: "Parse error: Invalid JSON-RPC message" },
      id: null,
    });
    return;
  }
  if (Array.isArray(req.body)) {
    res.status(400).json({
      jsonrpc: "2.0",
      error: { code: -32600, message: "Batch requests are not supported" },
      id: null,
    });
    return;
  }
  next();
}

// The widget ResourceTemplate compiles to two greedy captures around "@", which
// backtrack quadratically on a long run of "@" (32k characters measured at ~1s of CPU),
// and the SDK matches the template before any callback of ours runs. Longest real
// widget URI is under 50 characters.
const MAX_RESOURCE_URI_LENGTH = 256;

// JSON-RPC allows a string or an integer id; anything else is echoed as null rather
// than reflected back as an invalid id.
function rpcId(value: unknown): string | number | null {
  return typeof value === "string" || (typeof value === "number" && Number.isInteger(value)) ? value : null;
}

function boundResourceUri(req: Request, res: Response, next: NextFunction): void {
  const body = req.body as { method?: unknown; params?: { uri?: unknown }; id?: unknown } | undefined;
  if (body?.method === "resources/read") {
    const uri = body.params?.uri;
    if (typeof uri !== "string" || uri.length > MAX_RESOURCE_URI_LENGTH) {
      res.status(400).json({
        jsonrpc: "2.0",
        error: { code: -32602, message: "Invalid params: resource uri missing or too long" },
        id: rpcId(body.id),
      });
      return;
    }
  }
  next();
}

// body-parser reports its failures as errors with an HTTP status and a type; without a
// handler Express renders them as HTML pages. MCP clients expect a JSON-RPC error body
// (the SDK itself answers a parse failure with 400 and -32700).
// Keyed by body-parser's error type, not by status: a 400 is also what it raises for an
// aborted request or a Content-Length that disagrees with the body, and neither is a
// JSON problem. A scalar body ("42") fails the strict parser here; the SDK answers the
// same body with -32700 "Invalid JSON-RPC message", so the wording follows it.
const PARSER_ERRORS: Record<string, { code: number; message: string }> = {
  "entity.too.large": { code: -32000, message: "Payload Too Large" },
  "encoding.unsupported": { code: -32000, message: "Unsupported Media Type: compressed bodies are not accepted" },
  "charset.unsupported": { code: -32000, message: "Unsupported Media Type: charset must be UTF-8" },
  "request.aborted": { code: -32000, message: "Request aborted before the body was received" },
  "request.size.invalid": { code: -32000, message: "Content-Length does not match the body" },
  "entity.parse.failed": { code: -32700, message: "Parse error: Invalid JSON-RPC message" },
};

function parserError(err: unknown, _req: Request, res: Response, next: NextFunction): void {
  const e = err as { status?: number; type?: string };
  if (typeof e?.status !== "number" || typeof e.type !== "string") {
    next(err);
    return;
  }
  const known = PARSER_ERRORS[e.type];
  if (!known) {
    next(err);
    return;
  }
  res.status(e.status).json({ jsonrpc: "2.0", error: known, id: null });
}

app.get("/_health", (_req, res) => {
  res.json({ status: "ok" });
});

// Plain text and exactly one token: OpenAI rejects JSON, a list, or several tokens
// served from one URL. The Python server owned this route before the TS cutover.
app.get("/.well-known/openai-apps-challenge", (_req, res) => {
  res.type("text/plain").send(OPENAI_APPS_CHALLENGE_TOKEN);
});

// Both live resource forms get their own document: the transport answers at /mcp
// and at bare root, and a client discovers metadata for the resource it is using.
app.get("/.well-known/oauth-protected-resource", (_req, res) => {
  res.json(protectedResourceMetadata(`${PUBLIC_URL}/`));
});
app.get("/.well-known/oauth-protected-resource/mcp", (_req, res) => {
  res.json(protectedResourceMetadata(RESOURCE_URL));
});

// Stateless, one transport per request. An in-process session map survives neither
// scale-to-zero nor a scale-out, and on a miss the SDK answers 400 "Server not
// initialized" instead of the spec's 404 — fatal to a client rather than a cue to
// re-initialise. ChatGPT also sends tools/call before initialize, which only a
// session-less server can answer. Building per request binds the server to this
// request's principal rather than to whoever opened the session.
// One line per tool call and resource read. A failed call is still HTTP 200 with the
// failure in the JSON-RPC body, so the outcome is read off the wire: argument-validation
// errors never reach a tool, and a guard can answer before the transport does.
const OUTCOME_HEAD = 2048;

function outcomeOf(head: string): { is_error: boolean | null; error: string | null } {
  const line = head.split("\n").find((l) => l.startsWith("data:"));
  const json = line ? line.slice(5).trim() : head.trim();
  const error = /"error"\s*:\s*\{[^}]*?"message"\s*:\s*"((?:[^"\\]|\\.){0,200})/.exec(json);
  if (error) return { is_error: true, error: error[1] ?? "" };
  if (/"isError"\s*:\s*true/.test(json)) {
    const text = /"text"\s*:\s*"((?:[^"\\]|\\.){0,200})/.exec(json);
    return { is_error: true, error: text?.[1] ?? "" };
  }
  if (/^\{\s*"(result|jsonrpc)"/.test(json)) return { is_error: false, error: null };
  return { is_error: null, error: null };
}

function captureHead(res: Response): () => string {
  let head = "";
  const keep = (chunk: unknown) => {
    if (head.length >= OUTCOME_HEAD) return;
    if (typeof chunk === "string" || chunk instanceof Uint8Array) {
      head = (head + Buffer.from(chunk).toString("utf8")).slice(0, OUTCOME_HEAD);
    }
  };
  const write = res.write.bind(res) as (...args: unknown[]) => boolean;
  const end = res.end.bind(res) as (...args: unknown[]) => Response;
  (res as unknown as { write: (...args: unknown[]) => boolean }).write = (...args: unknown[]) => {
    keep(args[0]);
    return write(...args);
  };
  (res as unknown as { end: (...args: unknown[]) => Response }).end = (...args: unknown[]) => {
    if (typeof args[0] !== "function") keep(args[0]);
    return end(...args);
  };
  return () => head;
}

const userOf = (req: Request): LogUser | undefined =>
  req.principal ? { id: req.principal.uid, email: req.principal.email } : undefined;

const MCP_REQUEST_LOGGED = "mcpRequestLogged";

export function logMcpRequest(req: Request, res: Response, next: NextFunction): void {
  const body = req.body as { method?: unknown; params?: { name?: unknown; uri?: unknown } } | undefined;
  const method = typeof body?.method === "string" ? body.method : "";
  if (method !== "tools/call" && method !== "resources/read") {
    next();
    return;
  }
  res.locals[MCP_REQUEST_LOGGED] = true;
  const target = method === "tools/call" ? body?.params?.name : body?.params?.uri;
  const startedAt = Date.now();
  const head = captureHead(res);
  res.on("finish", () =>
    logEvent("mcp_request", {
      method,
      target: typeof target === "string" ? target.slice(0, 200) : null,
      uid: req.principal?.uid ?? null,
      user_agent: (req.get("user-agent") ?? "").slice(0, 120),
      status: res.statusCode,
      ...outcomeOf(head()),
      ms: Date.now() - startedAt,
    }, userOf(req)),
  );
  next();
}

// A 4xx after the bearer check (media type, body parser, batch, transport) is a caller's failed request, tokenless too;
// tool calls and resource reads already have mcp_request, so this covers the rest, once per caller and error an hour.
// A client trying a protocol newer than ours is refused and falls back within a second (2026-07-28 did until SDK v2):
// a probe, not a failure, so INFO. Decided by the version the
// request names, not by the SDK's error text: a version we speak on a malformed request is a client bug.
const SPOKEN_VERSIONS = new Set<string>([...SUPPORTED_PROTOCOL_VERSIONS, "2026-07-28"]);
export function requestedVersion(req: Request): string | undefined {
  const params = (req.body as { params?: { protocolVersion?: unknown; _meta?: Record<string, unknown> } } | undefined)?.params;
  const named = req.get("mcp-protocol-version") ?? params?._meta?.[PROTOCOL_VERSION_META_KEY] ?? params?.protocolVersion;
  return typeof named === "string" ? named : undefined;
}
export function isVersionProbe(status: number, version: string | undefined): boolean {
  return status === 400 && version !== undefined && !SPOKEN_VERSIONS.has(version);
}

export function logRefusal(req: Request, res: Response, next: NextFunction): void {
  const head = captureHead(res);
  res.on("finish", () => {
    // A 401 is requireBearer's, already logged as mcp_auth_rejected.
    if (res.statusCode < 400 || res.statusCode >= 500 || res.statusCode === 401 || res.locals[MCP_REQUEST_LOGGED]) return;
    const { error } = outcomeOf(head());
    const method = typeof (req.body as { method?: unknown } | undefined)?.method === "string" ? (req.body as { method: string }).method : null;
    if (!once(`4xx|${req.principal?.uid ?? ""}|${res.statusCode}|${error ?? ""}`)) return;
    logEvent("mcp_request_refused", {
      status: res.statusCode,
      error,
      method: method ? method.slice(0, 100) : null,
      user_agent: (req.get("user-agent") ?? "").slice(0, 120),
    }, userOf(req), isVersionProbe(res.statusCode, requestedVersion(req)) ? "INFO" : "WARNING");
  });
  next();
}

// The set the tokenless gate opened: the anonymous server is locked to exactly that set.
export const ANON_OPEN = "anonymousOpen";
const ANONYMOUS_PER_HOUR = 60;

function noteAnonymous(method: string, userAgent: string): void {
  const ua = userAgent.slice(0, 120);
  if (!once(`anon|${method}|${ua}`) || !spend("mcp_anonymous_discovery", ANONYMOUS_PER_HOUR).allow) return;
  logEvent("mcp_anonymous_discovery", { method, client: clientFamily(userAgent), user_agent: ua });
}

type ListMethod = "tools/list" | "resources/list";
type Listing = (request: unknown, ctx: unknown) => unknown;

// A tokenless listing depends only on the client family and the ChatGPT hint (no principal; the vocabulary is pinned per
// release), so it is built once per process; the transport still writes every envelope. Signed-in requests never read it.
export const anonymousLists = new Map<string, string>();

async function anonymousListServer(method: ListMethod, host: HostHints): Promise<McpServer> {
  const key = `${method}|${clientFamily(host.userAgent)}|${host.chatgpt === true}`;
  const listed = anonymousLists.get(key);
  if (listed === undefined) {
    const server = buildServer(ANONYMOUS, host);
    const list = (server.server as unknown as { _requestHandlers: Map<string, Listing> })._requestHandlers.get(method)!;
    anonymousLists.set(key, JSON.stringify(await list({ method, params: {} }, undefined)));
    return server;
  }
  const shell = serverShell();
  shell.server.setRequestHandler(method, () => JSON.parse(listed));
  return shell;
}

// Locked before and after connect: the SDK may install handlers (server/discover) while connecting.
function lockAcrossConnect(server: McpServer, lock: (low: unknown) => void): McpServer {
  lock(server.server);
  const connect = server.connect.bind(server);
  server.connect = async (transport) => {
    await connect(transport);
    lock(server.server);
  };
  return server;
}

export async function handleMcp(req: Request, res: Response): Promise<void> {
  const userAgent = req.get("user-agent") ?? "";
  const principal = req.principal;
  // One message per request (batches are refused), so its method says whether the answer
  // carries a call worth holding for; handshakes and listings never wait on PostHog.
  const method = (req.body as { method?: unknown }).method;
  if (method === "initialize") noteInitialize(principal?.uid ?? null, (req.body as { params?: unknown }).params);
  if (!principal && typeof method === "string") noteAnonymous(method, userAgent);
  // One handler per request: the factory closes over this request's principal (AuthInfo has no slot for it). Both
  // protocol eras come out of it: 2026-07-28 (server/discover) on the modern path, 2025-era through the SDK's
  // stateless fallback, as before. Nothing here pushes server to client, so subscriptions/listen is refused.
  const handler = createMcpHandler(async () => {
    // openai-mcp is ChatGPT's and Codex's connector; stateless, so the hint is per request.
    const host = { chatgpt: /\bopenai-mcp\//i.test(userAgent), userAgent };
    if (!principal) {
      const open = (res.locals[ANON_OPEN] as ReadonlySet<string> | undefined) ?? ANON_METHODS;
      const listing = method === "tools/list" || method === "resources/list";
      const anonymous = listing ? await anonymousListServer(method, host) : buildServer(ANONYMOUS, host);
      return lockAcrossConnect(anonymous, (low) => lockTo(low, open, true));
    }
    const server = buildServer(principal, host, {
      refused: principal.entraUnlinked ? undefined : refusalReporter(principal, userAgent),
    });
    if (principal.entraUnlinked) return lockAcrossConnect(server, lockToConnectLink);
    instrumentServer(server, principal, undefined, userAgent);
    if (method === "tools/call" || method === "resources/read") {
      const connect = server.connect.bind(server);
      server.connect = async (transport) => {
        flushBeforeResponse(transport);
        return connect(transport);
      };
    }
    return server;
  }, { legacy: "stateless", maxSubscriptions: 0 });
  const abort = new AbortController();
  res.on("close", () => abort.abort());
  const request = toWebRequest(req, abort.signal);
  // DNS rebinding guard: a browser always sends Origin; MCP clients (server to server) send none.
  const answer = originValidationResponse(request, [new URL(PUBLIC_URL).hostname]) ??
    (await handler.fetch(request, { parsedBody: req.body }));
  res.status(answer.status);
  answer.headers.forEach((value, key) => res.setHeader(key, value));
  if (!answer.body) {
    res.end();
    return;
  }
  Readable.fromWeb(answer.body as import("node:stream/web").ReadableStream).pipe(res);
}

// The handler is fetch-shaped. The body was already parsed and size-checked by express.json(), so the Request carries
// that parse re-serialised and the handler takes parsedBody, never reading the stream itself.
function toWebRequest(req: Request, signal: AbortSignal): globalThis.Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const v of Array.isArray(value) ? value : [value]) headers.append(key, v);
  }
  headers.delete("content-length");
  const url = new URL(req.originalUrl, `${req.protocol}://${req.get("host") ?? "localhost"}`);
  const body = req.method === "POST" && req.body !== undefined ? JSON.stringify(req.body) : undefined;
  return new globalThis.Request(url, { method: req.method, headers, body, signal });
}

// Without sessions there is no stream to open and none to terminate, and the spec
// reserves 405 for exactly that. Nothing here pushes server to client, so the
// standalone GET stream only ever idled until Cloud Run timed it out at 300s.
function notOffered(_req: Request, res: Response): void {
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method Not Allowed" },
    id: null,
  });
}

const parseGuards = [logRefusal, requireJson, parseJson, parserError, rejectBatch] as const;
const tokenlessParseGuards = [logRefusal, requireJson, parseTokenlessJson, parserError, rejectBatch] as const;
export const mcpGuards = [...parseGuards, logMcpRequest, boundResourceUri] as const;

// Any Authorization header, however wrong or expired, keeps requireBearer; an off-list method gets its HTTP 401, never
// a JSON-RPC error in a 200: clients start sign-in from the status.
export function mountMcp(router: express.IRouter, path: string, open: ReadonlySet<string> = ANON_METHODS): void {
  const tokenless = (req: Request, _res: Response, next: NextFunction) =>
    next(req.headers.authorization === undefined && open.size > 0 ? "route" : undefined);
  const openOrChallenge = (req: Request, res: Response, next: NextFunction) => {
    const method = (req.body as { method?: unknown }).method;
    if (typeof method !== "string" || !open.has(method)) return void requireBearer(req, res, next);
    res.locals[ANON_OPEN] = open;
    next();
  };
  router.post(path, tokenless, requireBearer, ...mcpGuards, handleMcp);
  router.post(path, ...tokenlessParseGuards, openOrChallenge, logMcpRequest, boundResourceUri, handleMcp);
  router.get(path, requireBearer, notOffered);
  router.delete(path, requireBearer, notOffered);
}

for (const path of [MCP_PATH, "/"]) mountMcp(app, path);

// The guard chain is imported by its test; only the entrypoint listens. vitest sets
// VITEST=true, so nothing short of that exact value suppresses the listener.
if (process.env.VITEST !== "true") {
  app.listen(PORT, () => {
    console.log(`kamai-mcp listening on :${PORT}`);
    console.log(`  public url   ${PUBLIC_URL}`);
    console.log(`  resource     ${RESOURCE_URL}`);
  });
}
