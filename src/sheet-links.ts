import { quoted } from "./quote.ts";
import { FRAME_ORIGINS } from "./widgets/index.ts";

// A sheet's web-app page rides as a fact line in the tool's text, and as `app_url` on the sheet answers, but only when it is the app's own page of that sheet.
const LINKS_MAX = 100;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const PLANS_OFF = "?plans=0";

type Sheet = { id: string; name?: string | null; app_url?: unknown };

// Only the app's own route for exactly this project and sheet, so a line can say nothing else.
function isSheetPage(url: unknown, projectId: string, sheetId: string): url is string {
  if (typeof url !== "string" || !ID.test(projectId) || !ID.test(sheetId)) return false;
  return FRAME_ORIGINS.some((origin) => {
    const page = `${origin}/projects/${projectId}/${sheetId}`;
    return url === page || url === page + PLANS_OFF;
  });
}

export function sheetAppUrl(url: unknown, projectId: string, sheetId: string): string | undefined {
  return isSheetPage(url, projectId, sheetId) ? url : undefined;
}

export function withSheetAppUrl<T extends object>(value: T, projectId: string, sheetId: string): T {
  const { app_url: url, ...rest } = value as T & { app_url?: unknown };
  const kept = sheetAppUrl(url, projectId, sheetId);
  return (kept ? { ...rest, app_url: kept } : rest) as T;
}

export function sheetLinks(projectId: string, sheets: Sheet[]): string | null {
  const lines = sheets.flatMap((b) =>
    isSheetPage(b.app_url, projectId, b.id) ? [`Sheet ${quoted(b.name ?? "", "with no name")} (${b.id}) opens at ${b.app_url}`] : [],
  );
  if (!lines.length) return null;
  const shown = lines.slice(0, LINKS_MAX);
  if (lines.length > shown.length) shown.push(`Links for ${lines.length - shown.length} more sheet(s) are not listed here.`);
  return shown.join("\n");
}

/** A text() result plus the link lines as a second text block, when there are any. */
export function withLinks<R extends { content: { type: "text"; text: string }[] }>(result: R, links: string | null): R {
  return links ? { ...result, content: [...result.content, { type: "text" as const, text: links }] } : result;
}
