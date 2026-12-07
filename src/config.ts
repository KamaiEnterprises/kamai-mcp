const trim = (value: string | undefined, fallback: string): string =>
  (value ?? fallback).trim().replace(/\/+$/, "");

export const PORT = Number(process.env.PORT ?? 8006);

export const PUBLIC_URL = trim(process.env.MCP_PUBLIC_URL, "http://localhost:8006");
export const AUTH_ISSUER = trim(process.env.MCP_AUTH_ISSUER, "http://localhost:8003");
export const AUTH_JWKS_URI =
  (process.env.MCP_AUTH_JWKS_URI ?? "").trim() || `${AUTH_ISSUER}/jwks.json`;

export const API_BASE_URL = trim(process.env.MCP_API_BASE_URL, "http://127.0.0.1:8005");

export const MCP_PATH = "/mcp";

// The canonical resource a host asks a token for (RFC 8707): the transport is served at
// both /mcp and bare root, so discovery advertises both forms.
export const RESOURCE_URL = `${PUBLIC_URL}${MCP_PATH}`;

// The audience a token must carry is the API this server adapts, not this server's own
// address: one resource, one audience, and the same token is valid at the API directly.
// MCP_ACCEPTED_AUDIENCES overrides the derived list, comma-separated, for a cutover.
const configuredAudiences = (process.env.MCP_ACCEPTED_AUDIENCES ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
export const ACCEPTED_AUDIENCES = configuredAudiences.length
  ? configuredAudiences
  : [API_BASE_URL, `${API_BASE_URL}/`];

export const CLOCK_SKEW_SECONDS = 60;

// OpenAI re-fetches this when a plugin version is submitted, and its verifier only
// looks at the host root, so it cannot sit behind /mcp. Public by design: the old
// Python server served the same value unauthenticated.
export const OPENAI_APPS_CHALLENGE_TOKEN = "vez7x9V4rxWJFEU0dnlIqTHRk-i_H0Bkkdj2lemfEc4";

// The query tools (count_elements, find_elements, calculate_wall_surface_area,
// render_table, set_scale and their app-only helpers) call API routes an older API
// layer does not serve. Off by default; turn it on where the API serves /v1/vocabulary.
export const QUERY_TOOLS = (process.env.KAMAI_QUERY_TOOLS ?? "").trim() === "on";

// Data-integrity phase 1 ("openings own their pieces"): set_opening_type, and the words and
// inputs that say a door or window holds its height, sill and type in metres while its
// wall-surface pieces follow it read-only. Off by default, and off means every tool is
// advertised exactly as before. Turn it on per environment once the API layer there serves
// the data-integrity routes, the same way KAMAI_QUERY_TOOLS follows its routes.
export const INTEGRITY_TOOLS = (process.env.KAMAI_INTEGRITY_TOOLS ?? "").trim() === "on";

// get_printed_tables, on top of the query tools. Off until its API route is live and its
// release is approved.
export const PRINTED_TABLES = (process.env.KAMAI_PRINTED_TABLES ?? "").trim() === "on";

// set_rotation, on top of the query tools. Needs the API layer's /rotation route;
// KAMAI_ROTATION=off drops it.
export const ROTATION = (process.env.KAMAI_ROTATION ?? "").trim() !== "off";

// The markup tools and download_plan's include_markups. Off unless set; needs the API
// layer's markup routes.
export const MARKUPS = (process.env.KAMAI_MARKUPS ?? "").trim() === "on";

// kamai_view: off until the API layer's /v1/view-commands is live and the release is approved.
export const VIEW_COMMANDS = (process.env.KAMAI_VIEW_COMMANDS ?? "").trim() === "on";
// find_onedrive_pdf and upload_from_onedrive: listed only for these OAuth clients, the same ids whose
// sign-in window offers the OneDrive connection (the sign-in service's ONEDRIVE_CONNECT_CLIENT_IDS). Empty: nobody is given the tools.
export const ONEDRIVE_CLIENT_IDS: readonly string[] = (process.env.ONEDRIVE_CONNECT_CLIENT_IDS ?? "")
  .split(",").map((id) => id.trim()).filter(Boolean);

// quote_reprocess + reprocess_sheets: off until the API layer runs the confirm-token routes and the release is approved.
export const REPROCESS = (process.env.KAMAI_REPROCESS ?? "").trim().toLowerCase() === "on";

// Claude.ai drops a server's `instructions`. Set this to test the tool descriptions on
// their own, the way that host reads them.
export const NO_INSTRUCTIONS = (process.env.KAMAI_MCP_NO_INSTRUCTIONS ?? "").trim() === "1";

// Needs KAMAI_AUTH_PANEL_CODE on in the same environment, or every open_kamai_session call fails.
export const PANEL_SIGN_IN = (process.env.KAMAI_PANEL_SIGN_IN ?? "").trim() === "on";

// PostHog MCP Analytics. No token, no client: nothing is captured or sent.
export const POSTHOG_PROJECT_TOKEN = (process.env.POSTHOG_PROJECT_TOKEN ?? "").trim();
export const POSTHOG_HOST = trim(process.env.POSTHOG_HOST, "https://t.kamai.io");

// The host-capability probe (probe_host, report_host_probe). KAMAI_HOST_PROBE=on|off sets
// it; unset, it follows the service name Cloud Run puts in K_SERVICE: on for a dev- or
// debug- service, off otherwise and anywhere unnamed.
export function hostProbeEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const flag = (env.KAMAI_HOST_PROBE ?? "").trim().toLowerCase();
  if (flag === "on") return true;
  if (flag === "off") return false;
  return /^(dev|debug)-/.test((env.K_SERVICE ?? "").trim());
}

export const HOST_PROBE = hostProbeEnabled();

// Which MCP clients get open_kamai as a link card instead of the framed app.
// KAMAI_OPEN_KAMAI_LINK is a comma list of client families (claude, chatgpt, codex, cursor,
// copilot, other) or "none"; unset = claude, the one host that refuses nested frames outright
// (claude-ai-mcp#40). ChatGPT keeps the signed-in frame unless listed here.
export function openKamaiLinkFamilies(env: Record<string, string | undefined> = process.env): Set<string> {
  const raw = (env.KAMAI_OPEN_KAMAI_LINK ?? "claude").trim().toLowerCase();
  if (!raw || raw === "none") return new Set();
  return new Set(raw.split(",").map((part) => part.trim()).filter(Boolean));
}

export const OPEN_KAMAI_LINK = openKamaiLinkFamilies();

// Microsoft 365 Copilot's MCP backend sends a stock Edge 91 string, so only an exact match counts:
// anything near it stays "other" and keeps today's behaviour.
export const COPILOT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36 Edg/91.0.864.59";

/** The calling MCP client's family, from the User-Agent its backend sends. */
export function clientFamily(userAgent: string | undefined): string {
  const ua = userAgent ?? "";
  if (ua === COPILOT_USER_AGENT) return "copilot";
  if (/^Claude-User\b|\bclaude-ai\b/i.test(ua)) return "claude";
  if (/\bopenai-mcp\/.*\(Codex\)/i.test(ua)) return "codex";
  if (/\bopenai-mcp\//i.test(ua)) return "chatgpt";
  if (/^Cursor\//i.test(ua)) return "cursor";
  return "other";
}

// Copilot's Entra SSO: a token Microsoft issued for our API is traded at the sign-in service's internal exchange for
// one of ours. Unset = such a token is refused like any other foreign token.
export const ENTRA_EXCHANGE_URL = (process.env.MCP_ENTRA_EXCHANGE_URL ?? "").trim();
export const ENTRA_EXCHANGE_AUDIENCE = (process.env.MCP_ENTRA_EXCHANGE_AUDIENCE ?? "").trim() || ENTRA_EXCHANGE_URL;
// The client id of our Entra app: the only `aud` worth a trip to the sign-in service (a cheap filter; the sign-in service and the API layer verify).
export const ENTRA_API_CLIENT_ID = (process.env.MCP_ENTRA_API_CLIENT_ID ?? "").trim().toLowerCase();
// Where a Microsoft account with no Kamai binding is sent to connect one; static, it names nobody.
export const ENTRA_CONNECT_URL = trim(process.env.MCP_ENTRA_CONNECT_URL, "https://app.kamai.io/settings/accounts");

// What a request with no Authorization header at all may reach: directory health checks (Glama and the
// like) send no token. Both protocol eras: initialize + notifications/initialized (2025), server/discover (2026-07-28).
// resources/list only while its answer is built from code constants and env, never from a token.
export const ANON_DISCOVERY_METHODS: readonly string[] = ["initialize", "notifications/initialized", "ping", "resources/list", "server/discover", "tools/list"];

// MCP_ANON_DISCOVERY, trimmed and case-folded: only on/true/1 opens every method above. Unset, empty or anything else
// = none, every tokenless request answers 401: a 200 initialize without a token makes Claude's «Add custom connector»
// pick «No sign-in», so the default must stay closed.
export function anonymousMethods(env: Record<string, string | undefined> = process.env): ReadonlySet<string> {
  const flag = (env.MCP_ANON_DISCOVERY ?? "").trim().toLowerCase();
  return new Set(["on", "true", "1"].includes(flag) ? ANON_DISCOVERY_METHODS : []);
}

export const ANON_METHODS = anonymousMethods();
