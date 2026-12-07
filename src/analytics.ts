import type { McpServer } from "@modelcontextprotocol/server";
import { instrument } from "@posthog/mcp";
import { PostHog } from "posthog-node";

import type { Principal } from "./auth.ts";
import allow from "./analytics-allow.json" with { type: "json" };
import { clientFamily, POSTHOG_HOST, POSTHOG_PROJECT_TOKEN, PUBLIC_URL } from "./config.ts";

export function createAnalyticsClient(token = POSTHOG_PROJECT_TOKEN, host = POSTHOG_HOST): PostHog | null {
  return token ? new PostHog(token, { host }) : null;
}

const client = createAnalyticsClient();

// Cloud Run sends SIGTERM and allows 10 s before SIGKILL.
if (client && process.env.VITEST !== "true") {
  process.once("SIGTERM", () => {
    void client.shutdown(8000).finally(() => process.exit(0));
  });
}

// Tool schemas stay exactly as the hosts already accept them: no injected context,
// llm_model or conversation_id argument. Tool results carry customer data (project
// names, element lists) and never leave; arguments do. The server is built per request,
// so every request is a new session to the SDK and would announce the same person with
// its own $identify; the app already identifies that person by the same uid.
export function instrumentServer(
  server: McpServer,
  principal: Principal,
  posthog: PostHog | null = client,
  userAgent = "",
): void {
  if (!posthog) return;
  const family = clientFamily(userAgent);
  instrument(server, posthog, {
    context: false,
    captureModel: false,
    enableConversationId: false,
    identify: { distinctId: principal.uid },
    serverBuild: process.env.K_REVISION || undefined,
    eventProperties: () => ({ mcp_public_url: PUBLIC_URL }),
    beforeSend: (event) => {
      if (event.event === "$identify") return null;
      redactErrors(event.properties);
      const shape = resultShape(event.properties.$mcp_response);
      delete event.properties.$mcp_response;
      event.properties.mcp_client_family = family;
      // A 2025-era call on this stateless server never saw its initialize, so the SDK has no client name for it.
      if (!event.properties.$mcp_client_name && family !== "other") event.properties.$mcp_client_name = family;
      if (shape) event.properties.kamai_result = shape;
      dropClientMeta(event.properties.$mcp_parameters);
      redactArguments(event.properties.$mcp_parameters);
      // The probe's report is a device fingerprint, already logged in bounded form as
      // widget_probe; its raw argument stays out of PostHog.
      if (event.properties.$mcp_tool_name === "report_host_probe") delete event.properties.$mcp_parameters;
      return event;
    },
  });
}

// A plan, quota or entitlement refusal as one event: its code, the client family and the tool, no text of the
// API layer's. One reporter per request-built server, so `sent` keeps a fan-out refused per element to one event per call.
export const REFUSAL_EVENT = "mcp_tool_refused";
export function refusalReporter(
  principal: Principal,
  userAgent = "",
  posthog: PostHog | null = client,
): ((code: string, tool: string) => void) | undefined {
  if (!posthog) return undefined;
  const family = clientFamily(userAgent);
  let sent = false;
  return (code, tool) => {
    if (sent) return;
    sent = true;
    posthog.capture({
      distinctId: principal.uid,
      event: REFUSAL_EVENT,
      properties: { refusal_code: code, mcp_client_family: family, tool_name: tool },
    });
  };
}

// What leaves for PostHog of a call's arguments: an id only in a
// real id format, a word only when the tools' own schemas declare it for that field, a key only when a schema or the
// where grammar names it, numbers and booleans as they are, an array as its length; every other string as its length,
// script and kind. analytics-allow.json is generated from tools/list (analytics-allow.test.ts keeps it exact).
const ID_FORMS = [
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^(?=[0-9a-f]*[a-f])[0-9a-f]{12,64}$/,
  /^text_[a-z]{2,4}_[0-9a-f]{16,40}$/,
  /^root$/,
];
const ID_KEY = /(^|_)(id|ids)$/;
const WHERE_KEYS = ["all", "any", "not", "field", "op", "value", "related", "match", "count", "spatial", "of", "distance_m",
  "tree", "in_folder"];
const WHERE_WORDS: Record<string, string[]> = {
  field: ["kind", "class", "sub_class", "blueprint_discipline", "name", "tag", "handing", "folder", "wall_group", "ref",
    "color", "is_user_drawn", "confidence", "updated_at", "area_m2", "length_m", "perimeter_m", "width_m"],
  op: ["eq", "ne", "in", "not_in", "is_null", "not_null", "gt", "gte", "lt", "lte", "between", "contains", "starts_with",
    "within", "intersects", "near"],
};
const KEYS = new Set<string>([...allow.keys, ...WHERE_KEYS]);
const WORDS = new Map<string, Set<string>>(
  [...new Set([...Object.keys(allow.words), ...Object.keys(WHERE_WORDS)])].map((k) => [
    k,
    new Set([...((allow.words as Record<string, string[]>)[k] ?? []), ...(WHERE_WORDS[k] ?? [])]),
  ]),
);

const isId = (value: string) => ID_FORMS.some((form) => form.test(value));

function scriptOf(text: string): string {
  if (/[\u0590-\u05FF]/.test(text)) return "hebrew";
  if (/[\u0600-\u06FF]/.test(text)) return "arabic";
  if (/[A-Za-z]/.test(text)) return "latin";
  return /\d/.test(text) ? "digits" : "other";
}

export function redactValue(key: string, value: unknown): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return { len: value.length };
  if (typeof value === "object") {
    // A key can be the user's text too (a room name, a column label): only a declared field or an id leaves as it is.
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v], i) => {
      const kept = KEYS.has(k) || isId(k);
      return [kept ? k : `_k${i}`, redactValue(KEYS.has(k) ? k : "", v)];
    }));
  }
  if (typeof value !== "string") return { kind: typeof value };
  if (ID_KEY.test(key) && isId(value)) return value;
  if (WORDS.get(key)?.has(value)) return value;
  return { len: value.length, lang: scriptOf(value), kind: "text" };
}

export function redactArguments(parameters: unknown): void {
  const params = (parameters as { request?: { params?: { arguments?: unknown } } } | null | undefined)?.request?.params;
  if (params && typeof params === "object" && params.arguments && typeof params.arguments === "object") {
    params.arguments = redactValue("", params.arguments);
  }
}

// The counts and flags of a result, never its text: what the funnel needs to tell an empty or partial answer from a
// full one (zero rows, refused elements, a partial total), which a dropped $mcp_response used to hide.
const COUNT_KEY = /^(count|total|total_count|n|matched|changed|written)$/;
const FLAG_KEY = /(partial|truncated|unmatched|not_analysed|pending)/;
export function resultShape(response: unknown): Record<string, unknown> | undefined {
  const r = response as { isError?: boolean; structuredContent?: unknown } | null | undefined;
  if (!r || typeof r !== "object") return undefined;
  const shape: Record<string, unknown> = { is_error: r.isError === true };
  const sc = r.structuredContent;
  if (sc && typeof sc === "object" && !Array.isArray(sc)) {
    for (const [k, v] of Object.entries(sc as Record<string, unknown>)) {
      if (typeof v === "number" && COUNT_KEY.test(k)) shape[k] = v;
      else if (typeof v === "boolean" && FLAG_KEY.test(k)) shape[k] = v;
      else if (Array.isArray(v)) shape[`${k}_len`] = v.length;
      else if (k === "next_step" || k === "notice") shape[`has_${k}`] = true;
    }
  }
  return shape;
}

// An error's text can carry what the user named (the API layer puts project and sheet names in its messages): it leaves only as
// a class from this closed list. The funnel needs no more than the class.
const ERROR_CLASSES: Array<[string, RegExp]> = [
  ["plan_pending", /no active plan/i],
  ["plan_expired", /subscription has expired|has expired/i],
  ["quota", /has used \d+ of|whole plan allowance|limit its organization/i],
  ["plan_feature", /does not include|not included in this Kamai account/i],
  ["invalid_input", /-32602|Input validation|Invalid arguments|Unrecognized key|unknown (field|filter|kind)|unexpected key|needs project_id|Pass project_id|request was not valid|belong to a table export/i],
  ["not_found", /nothing with that id|not found|No blueprint with that id/i],
  ["needs_scale", /no usable scale/i],
  ["job_finished", /already finished/i],
  ["busy", /Too many|still running|being imported right now/i],
  ["timeout", /did not answer in time|took longer than|timed out/i],
  ["unavailable", /temporarily unavailable|could not verify the plan|not available on the server yet/i],
  ["internal", /internal error|went wrong/i],
];

export function errorClass(message: unknown): string {
  if (typeof message !== "string" || !message) return "none";
  return ERROR_CLASSES.find(([, pattern]) => pattern.test(message))?.[0] ?? "other";
}

export function redactErrors(properties: Record<string, unknown>): void {
  if ("$mcp_error_message" in properties) {
    properties.kamai_error_class = errorClass(properties.$mcp_error_message);
    delete properties.$mcp_error_message;
  }
  const list = properties.$exception_list;
  if (Array.isArray(list)) {
    for (const entry of list as Array<Record<string, unknown>>) {
      if (entry && typeof entry === "object" && "value" in entry) entry.value = errorClass(entry.value);
    }
  }
  for (const key of ["$exception_message", "$exception_values"]) delete properties[key];
}

// A request's _meta belongs to the client, not to the call.
export function dropClientMeta(parameters: unknown): void {
  const params = (parameters as { request?: { params?: unknown } } | null | undefined)?.request?.params;
  if (params !== null && typeof params === "object") delete (params as Record<string, unknown>)._meta;
}

const FLUSH_CAP_MS = 2000;

type Sender = { send: (message: never, options?: never) => Promise<void> };

// Cloud Run allocates CPU only while a request is open, and a client may close the
// connection the moment it has read its answer (the Python MCP SDK does, behind Open
// WebUI), so the event is sent before the answer is written, not before the stream ends.
// setImmediate lets the SDK's capture, enqueued a few promise hops after the tool
// returns, reach the queue first. Capped: PostHog being slow or down must not hold a
// tool call for longer than this.
export function flushBeforeResponse(transport: Sender, posthog: PostHog | null = client): void {
  if (!posthog) return;
  const send = transport.send.bind(transport) as (message: unknown, options?: unknown) => Promise<void>;
  (transport as unknown as { send: (message: unknown, options?: unknown) => Promise<void> }).send = async (message, options) => {
    const m = message as { id?: unknown; result?: unknown; error?: unknown };
    if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) {
      const flushed = new Promise<void>((resolve) => setImmediate(resolve)).then(() => posthog.flush()).catch(() => {});
      const capped = new Promise<void>((resolve) => setTimeout(resolve, FLUSH_CAP_MS).unref());
      await Promise.race([flushed, capped]);
    }
    return send(message, options);
  };
}
