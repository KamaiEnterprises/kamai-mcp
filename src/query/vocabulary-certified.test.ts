import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { connect, errorText, stubApi } from "../testing/harness.ts";
import aggregate from "./__fixtures__/aggregate.json" with { type: "json" };
import type { Vocabulary } from "./contract.ts";
import certified from "./vocabulary.certified.json" with { type: "json" };
import { holdVocabulary, liveVocabulary, refreshVocabulary, resetVocabulary, vocabulary } from "./vocabulary.ts";

// sha256 of src/query/vocabulary.certified.json: the vocabulary the Copilot listing was certified with,
// plus the two exterior wall surface classes. A re-recorded certified file fails here, not on a store.
const CERTIFIED_SHA256 = "afa1274f82fb53bab1c8fa27d0785791af5587af48c87491a96f784cc9af65df";

const P = "proj-eval";
const live = (over: Partial<Vocabulary> = {}) => ({ ...(certified as unknown as Vocabulary), ...over });

const certifiedLists = () => ({
  categories: Object.keys(certified.categories),
  classes: certified.classes,
  sub_classes: certified.sub_classes,
  handing: certified.handing,
  group_by: certified.group_by,
  order_by: certified.order_by,
});

async function inputEnums(): Promise<Record<string, string[]>> {
  holdVocabulary();
  const client = await connect({ queryTools: true });
  const tools = (await client.listTools()).tools;
  await client.close();
  const props = (name: string) => tools.find((t) => t.name === name)!.inputSchema.properties as Record<string, any>;
  const count = props("count_elements");
  return {
    categories: count.category.enum,
    classes: count.class.items.enum,
    sub_classes: count.sub_class.items.enum,
    handing: count.handing.items.enum,
    group_by: count.group_by.items.enum,
    order_by: props("find_elements").order_by.items.properties.field.enum,
  };
}

function captureLog() {
  const events: Array<{ event_name: string; event_data: Record<string, unknown> }> = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    for (const line of String(chunk).split("\n").filter(Boolean)) events.push(JSON.parse(line));
    return true;
  });
  return events;
}

describe("tool input enums are pinned to the certified vocabulary", () => {
  beforeEach(() => resetVocabulary());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetVocabulary();
    holdVocabulary();
  });

  it("keeps the certified file at its recorded bytes", () => {
    const bytes = readFileSync(new URL("./vocabulary.certified.json", import.meta.url));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(CERTIFIED_SHA256);
  });

  it("builds the six schema lists from the certified file, in its order", async () => {
    expect(vocabulary()).toEqual(certifiedLists());
    expect(await inputEnums()).toEqual(certifiedLists());
  });

  it("keeps the certified schema when the API answers other lists, and logs the drift per list", async () => {
    const events = captureLog();
    const categories = { ...certified.categories, stairs_and_lifts: certified.categories.doors };
    const group_by = [...certified.group_by.filter((k) => k !== "color"), "wall_group"];
    await refreshVocabulary(async () => live({ categories, group_by } as Partial<Vocabulary>), 0);
    vi.restoreAllMocks();
    expect(liveVocabulary()?.group_by).toEqual(group_by);
    expect(vocabulary()).toEqual(certifiedLists());
    expect(await inputEnums()).toEqual(certifiedLists());
    expect(events.filter((e) => e.event_name === "vocabulary_drift").map((e) => e.event_data)).toEqual([
      { list: "categories", added: ["stairs_and_lifts"], removed: [], reordered: false },
      { list: "group_by", added: ["wall_group"], removed: ["color"], reordered: false },
    ]);
  });

  it("logs a list the API answers in another order as drift, and keeps the certified order", async () => {
    const events = captureLog();
    const order_by = [...certified.order_by].reverse();
    const handing = [...certified.handing.slice(1), certified.handing[0]!, "NA"];
    await refreshVocabulary(async () => live({ order_by, handing }), 0);
    vi.restoreAllMocks();
    expect(events.find((e) => e.event_name === "vocabulary_read")!.event_data).toEqual({ ok: true, changed: true, drift: true });
    expect(events.filter((e) => e.event_name === "vocabulary_drift").map((e) => e.event_data)).toEqual([
      { list: "handing", added: ["NA"], removed: [], reordered: true },
      { list: "order_by", added: [], removed: [], reordered: true },
    ]);
    expect(await inputEnums()).toEqual(certifiedLists());
  });

  it("logs no drift while the API answers the certified lists", async () => {
    const events = captureLog();
    await refreshVocabulary(async () => live(), 0);
    vi.restoreAllMocks();
    expect(liveVocabulary()).toEqual(certifiedLists());
    expect(events.map((e) => e.event_name)).toEqual(["vocabulary_read"]);
    expect(events[0]!.event_data).toEqual({ ok: true, changed: true, drift: false });
  });

  it("keeps the certified schema when the API fails or answers an empty list", async () => {
    await refreshVocabulary(async () => { throw new Error("down"); }, 0);
    await refreshVocabulary(async () => live({ classes: [] }), 120_000);
    expect(liveVocabulary()).toBeNull();
    expect(await inputEnums()).toEqual(certifiedLists());
  });

  // The freeze's accepted regression: no wall_group group key until a release adds one; a where on
  // wall_group still reaches the API.
  it("refuses group_by wall_group after the API lists it, and sends a where on wall_group", async () => {
    await refreshVocabulary(async () => live({ group_by: [...certified.group_by, "wall_group"] }), 0);
    holdVocabulary();
    const client = await connect({ queryTools: true });
    let calls = stubApi({});
    const refused = await client.callTool({ name: "count_elements", arguments: { project_id: P, category: "walls", group_by: ["wall_group"] } });
    expect(refused.isError).toBe(true);
    expect(calls).toHaveLength(0);
    const where = { field: "wall_group", op: "eq", value: "Group A" };
    calls = stubApi({ [`POST /v1/projects/${P}/query/aggregate`]: { body: structuredClone(aggregate) } });
    const result = await client.callTool({ name: "count_elements", arguments: { project_id: P, category: "walls", where } });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect((calls[0]!.body as Record<string, unknown>).where).toEqual(where);
    await client.close();
  });
});
