type JsonRecord = Record<string, unknown>;

function unwrap(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as JsonRecord;
  return Object.keys(record).length === 1 && "result" in record ? record.result : value;
}

/** Resolve a ui/notifications/tool-result (or tools/call) payload.
 *
 * Prefers structuredContent; falls back to JSON in content[0].text so hosts that
 * drop structuredContent (ext-apps#696) or only forward content text (Open WebUI's
 * MCP App Bridge) still hydrate the widget.
 */
export function parseToolResultParams(params: JsonRecord | undefined): unknown {
  if (!params) return undefined;
  return withWidgetMeta(contentOf(params), params._meta);
}

const WIDGET_META = "kamai/widget";

/** The widget-only part of a result (`_meta["kamai/widget"]`: on ChatGPT `toolResponseMetadata`), laid over the payload.
 * The model never sees `_meta`, so this is where a signed image link travels. */
export function withWidgetMeta(payload: unknown, meta: unknown): unknown {
  const extra = meta && typeof meta === "object" ? (meta as JsonRecord)[WIDGET_META] : undefined;
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) return payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  return { ...(payload as JsonRecord), ...(extra as JsonRecord) };
}

function contentOf(params: JsonRecord): unknown {
  if (params.structuredContent !== undefined && params.structuredContent !== null) {
    return unwrap(params.structuredContent);
  }
  const block = Array.isArray(params.content) ? params.content[0] : null;
  if (block && typeof block === "object" && typeof (block as JsonRecord).text === "string") {
    const text = (block as JsonRecord).text as string;
    if (!text) return undefined;
    try {
      return unwrap(JSON.parse(text));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Bootstrap values hosts inject as globals before (or instead of) tool-result RPC. */
export function parseInjectedToolResult(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    if (!value) return undefined;
    try {
      return unwrap(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  if (typeof value === "object") return unwrap(value);
  return undefined;
}

/** `next_cursor` of a raw tool result: `_meta["kamai/widget"]` first, else the JSON text the result carries. */
export function nextCursorOf(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const record = unwrap(result) as JsonRecord;
  const meta = record._meta && typeof record._meta === "object" ? (record._meta as JsonRecord)[WIDGET_META] : undefined;
  if (meta && typeof meta === "object" && "next_cursor" in (meta as JsonRecord)) {
    const value = (meta as JsonRecord).next_cursor;
    return typeof value === "string" && value ? value : null;
  }
  const block = Array.isArray(record.content) ? record.content[0] : null;
  if (block && typeof block === "object" && typeof (block as JsonRecord).text === "string") {
    try {
      const value = (JSON.parse((block as JsonRecord).text as string) as JsonRecord).next_cursor;
      return typeof value === "string" && value ? value : null;
    } catch {
      return null;
    }
  }
  return null;
}
