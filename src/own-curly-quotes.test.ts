import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// testing/model-instruction.ts reads a “…” span as a user's value, never as our wording. That holds only
// while no model-facing source text of ours writes “ or ”: quoted() in result-facts.ts is their one source.
const SRC = import.meta.dirname;
const EXCLUDED: Record<string, string> = {
  "testing/": "test helpers; model-instruction.ts itself names the quotes it masks",
  "result-facts.ts": "quoted(), the one place a user value is wrapped in “…”",
  "quote.ts": "quoted(), shared by the server and the widgets",
};

// Widgets send the model text too (updateModelContext, sendPrompt), so they are scanned; only these literals are UI-only.
const UI_ONLY: Array<{ file: string; literal: string; reason: string }> = [
  { file: "widgets/app/UploadWidget.tsx", literal: "`uploads to “${", reason: "the drop zone's caption, shown to the user only" },
  { file: "widgets/app/UploadWidget.tsx", literal: "}”`", reason: "the drop zone's caption, shown to the user only" },
];

const excluded = (path: string) => Object.keys(EXCLUDED).some((prefix) => path === prefix || path.startsWith(prefix));
const uiOnly = (found: Literal) => UI_ONLY.some(({ file, literal }) => found.file === file && found.literal === literal);

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });

type Literal = { file: string; line: number; literal: string };

function curlyQuotedLiterals(fileName: string, text: string): Literal[] {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const found: Literal[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
      if (/[“”]/.test(node.text)) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        found.push({ file: fileName, line: line + 1, literal: node.getText(source) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("our own source text", () => {
  it("finds a curly quote in a literal, written or escaped, and not in a comment", () => {
    const text = 'const a = "x \\u201cy\\u201d"; const b = `z “${a}`; // “c”\nconst c = <p>“d”</p>;';
    expect(curlyQuotedLiterals("probe.tsx", text)).toHaveLength(3);
  });

  it("writes no “ or ” in a string literal outside quoted()", () => {
    const files = sourceFiles(SRC)
      .map((full) => relative(SRC, full).split("\\").join("/"))
      .filter((path) => !excluded(path));
    const topLevel = files.filter((path) => !path.includes("/"));
    expect(topLevel.length).toBeGreaterThan(20);
    expect(files.length).toBeGreaterThan(topLevel.length);
    expect(files.some((path) => path.startsWith("query/"))).toBe(true);
    expect(files).toContain("widgets/app/UploadWidget.tsx");
    const found = files.flatMap((path) => curlyQuotedLiterals(path, readFileSync(join(SRC, path), "utf8")));
    expect(found.filter(uiOnly).map(({ literal }) => literal)).toEqual(UI_ONLY.map(({ literal }) => literal));
    expect(found.filter((literal) => !uiOnly(literal)).map(({ file, line, literal }) => `${file}:${line}: ${literal}`)).toEqual([]);
  });
});
