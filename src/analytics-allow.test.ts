import { readFileSync, writeFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { connect } from "./testing/harness.ts";
import { holdVocabulary } from "./query/vocabulary.ts";

const FILE = new URL("./analytics-allow.json", import.meta.url);

type Schema = { type?: unknown; properties?: Record<string, Schema>; items?: Schema | Schema[]; enum?: unknown[];
  anyOf?: Schema[]; oneOf?: Schema[]; allOf?: Schema[]; additionalProperties?: unknown; const?: unknown };

function walk(s: Schema | undefined, key: string, keys: Set<string>, words: Map<string, Set<string>>): void {
  if (!s || typeof s !== "object") return;
  for (const v of [...(s.enum ?? []), ...(s.const !== undefined ? [s.const] : [])]) {
    if (typeof v === "string" && key) (words.get(key) ?? words.set(key, new Set()).get(key)!).add(v);
  }
  for (const [k, child] of Object.entries(s.properties ?? {})) {
    keys.add(k);
    walk(child, k, keys, words);
  }
  for (const child of [s.items, s.anyOf, s.oneOf, s.allOf].flat()) walk(child as Schema, key, keys, words);
  if (s.additionalProperties && typeof s.additionalProperties === "object") walk(s.additionalProperties as Schema, key, keys, words);
}

async function derived() {
  holdVocabulary();
  const keys = new Set<string>();
  const words = new Map<string, Set<string>>();
  const configs: Array<[Parameters<typeof connect>[0], Parameters<typeof connect>[1]]> = [
    [{ queryTools: false }, {}],
    [{ queryTools: true, printedTables: true, markups: true, rotation: true, viewCommands: true, integrityTools: false, reprocess: true }, { chatgpt: true }],
    [{ queryTools: true, printedTables: true, markups: true, rotation: true, viewCommands: true, integrityTools: true }, { chatgpt: true }],
  ];
  for (const [opts, host] of configs) {
    const client = await connect(opts, host);
    for (const tool of (await client.listTools()).tools) walk(tool.inputSchema as Schema, "", keys, words);
    await client.close();
  }
  return {
    keys: [...keys].sort(),
    words: Object.fromEntries([...words].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, [...v].sort()])),
  };
}

describe("analytics allowlist is exactly what tools/list declares", () => {
  it("matches analytics-allow.json (KAMAI_WRITE_ALLOW=1 rewrites it)", async () => {
    const now = await derived();
    if (process.env.KAMAI_WRITE_ALLOW === "1") writeFileSync(FILE, JSON.stringify(now, null, 1) + "\n");
    expect(JSON.parse(readFileSync(FILE, "utf8"))).toEqual(now);
  });
});
