import { RESULT_BUDGET } from "./elements.ts";

export type CsvColumn = { key: string; label: string };
export type CsvRow = { cells: Record<string, unknown>; kind?: string };

/** RFC 4180: quoted when it holds a comma, a quote, CR or LF; a quote inside is doubled. */
export function csvField(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** The table as CSV: a header of the column labels, one line per row, CRLF line ends. */
export function toCsv(columns: CsvColumn[], rows: CsvRow[]): string {
  const lines = [columns.map((c) => csvField(c.label)).join(",")];
  for (const row of rows) lines.push(columns.map((c) => csvField(row.cells?.[c.key])).join(","));
  return lines.join("\r\n") + "\r\n";
}

/** The rows a file export of a selection carries: the table's rows, then each note it does not already show
 * as a row of its own, under the first column (as the API layer's table export does). */
export function withNotes(columns: CsvColumn[], rows: CsvRow[], notes: readonly string[]): CsvRow[] {
  const first = columns[0]?.key ?? "note";
  const shown = new Set(rows.filter((r) => r.kind === "note").flatMap((r) => Object.values(r.cells ?? {}).map(String)));
  return [...rows, ...notes.filter((n) => !shown.has(String(n))).map((n) => ({ cells: { [first]: n }, kind: "note" }))];
}

// The CSV goes into the result twice (the text content and structuredContent), each JSON-escaped on the wire, so a
// table is answered inline only while both escaped copies fit the host's result ceiling with room for the envelope.
const CSV_ENVELOPE_RESERVE = 2_000;

export function csvFits(csv: string): boolean {
  return 2 * JSON.stringify(csv).length <= RESULT_BUDGET - CSV_ENVELOPE_RESERVE;
}

/** A file name for the table: its title with characters a file system refuses taken out. */
export function csvFileName(title: string | undefined | null): string {
  const stem = (title ?? "").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return `${stem || "table"}.csv`;
}
