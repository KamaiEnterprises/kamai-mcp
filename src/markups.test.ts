import { afterEach, describe, expect, it, vi } from "vitest";

import { CLIP_TIMEOUT_MS } from "./api.ts";
import { COPILOT_USER_AGENT } from "./config.ts";
import { RESULT_LINK } from "./query/descriptions.ts";
import { connect, errorText, stubApi, structured } from "./testing/harness.ts";

const base = "/v1/projects/p1/blueprints/bp1/markups";
const cloud = {
  id: "mk_1", kind: "cloud", blueprint_id: "bp1", box: [0.1, 0.1, 0.3, 0.3], text: null,
  delta: 1, version: 1, can_edit: true, style: { color: "#E4462A" },
};
const CLIP_TIMEOUT_TEXT =
  "Kamai took too long to make the clip PDF, so it was stopped and no link was made. A smaller box may succeed, and so may one repeat of the call; a second failure means the clip cannot be made right now.";
const CLIP_NO_ANSWER_TEXT =
  "Kamai did not answer in time, so this call was stopped; the clip may still be finishing on the Kamai side. One repeat of the call after a moment may succeed; a second failure means the clip cannot be made right now.";
const CLIP_BUSY_TEXT = "Kamai is making too many clips right now, so this one was not started. A repeat of the call after a few seconds may succeed.";
const MARKUP_TOOLS = ["add_markup", "clip_markups", "delete_markup", "list_markups", "update_markup"];

async function tools(markups: boolean) {
  const client = await connect({ markups });
  return (await client.listTools()).tools;
}

describe("markup tools", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("mark every change to an existing markup destructive (ChatGPT's review holds update_markup otherwise)", async () => {
    const hints = Object.fromEntries((await tools(true)).filter((t) => MARKUP_TOOLS.includes(t.name)).map((t) => [t.name, t.annotations]));
    expect(hints.update_markup).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(hints.delete_markup).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(hints.add_markup).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(hints.list_markups).toMatchObject({ readOnlyHint: true });
    expect(hints.clip_markups).toMatchObject({ readOnlyHint: true });
  });

  it("are listed only with the flag, and download_plan gains include_markups only then", async () => {
    const off = await tools(false);
    expect(off.map((t) => t.name).filter((n) => MARKUP_TOOLS.includes(n))).toEqual([]);
    expect(off.find((t) => t.name === "download_plan")!.inputSchema.properties).not.toHaveProperty("include_markups");
    const on = await tools(true);
    expect(on.map((t) => t.name).filter((n) => MARKUP_TOOLS.includes(n)).sort()).toEqual(MARKUP_TOOLS);
    expect(on.find((t) => t.name === "download_plan")!.inputSchema.properties).toHaveProperty("include_markups");
    for (const t of on.filter((t) => MARKUP_TOOLS.includes(t.name))) {
      expect(Object.keys(t.annotations ?? {}).sort()).toEqual(
        ["destructiveHint", "idempotentHint", "openWorldHint", "readOnlyHint"]);
    }
  });

  it("pass add_markup through unchanged and return only data", async () => {
    const calls = stubApi({ [`POST ${base}`]: { body: { status: "created", markup: cloud } } });
    const client = await connect({ markups: true });
    const result = await client.callTool({
      name: "add_markup",
      arguments: { blueprint_id: "bp1", project_id: "p1", kind: "note", box: [0.5, 0.5, 0.7, 0.55], pointer: [0.2, 0.8], text: "Missing door?" },
    });
    expect(calls[0]!.body).toEqual({ kind: "note", box: [0.5, 0.5, 0.7, 0.55], pointer: [0.2, 0.8], text: "Missing door?" });
    expect(structured(result)).toMatchObject({ status: "created", markup: { id: "mk_1" } });
    expect((result.content as { type: string }[]).length).toBe(1);
  });

  it("give a change's sheet page (app_url) to Copilot only, and keep every other host's reply as it was", async () => {
    const page = "https://app.kamai.io/projects/p1/bp1";
    const routes = {
      [`POST ${base}`]: { body: { status: "created", markup: cloud, app_url: page } },
      [`PATCH ${base}/mk_1`]: { body: { status: "conflict", markup: { ...cloud, version: 2 }, app_url: page } },
      [`DELETE ${base}/mk_1`]: { body: { status: "deleted", markup: { ...cloud, deleted: true }, app_url: page } },
    };
    const run = async (userAgent: string) => {
      stubApi(routes);
      const client = await connect({ markups: true }, { userAgent });
      const b = { blueprint_id: "bp1", project_id: "p1" };
      return [
        await client.callTool({ name: "add_markup", arguments: { ...b, kind: "cloud", box: [0.1, 0.1, 0.3, 0.3] } }),
        await client.callTool({ name: "update_markup", arguments: { ...b, markup_id: "mk_1", version: 1, text: "x" } }),
        await client.callTool({ name: "delete_markup", arguments: { ...b, markup_id: "mk_1", version: 1 } }),
      ].map((r) => structured(r) as Record<string, unknown>);
    };
    for (const r of await run(COPILOT_USER_AGENT)) expect(r).toMatchObject({ app_url: page });
    for (const ua of ["Claude-User", "python-httpx/0.28.1", "Visual Studio Code/1.142.0"]) {
      for (const r of await run(ua)) {
        expect(r, ua).not.toHaveProperty("app_url");
        expect(r, ua).toHaveProperty("markup.id", "mk_1");
      }
    }
    for (const t of (await tools(true)).filter((t) => ["add_markup", "update_markup", "delete_markup"].includes(t.name))) {
      expect(t.description, t.name).not.toContain(RESULT_LINK);
    }
  });

  it("sends the version on update and delete, and hands a conflict back as data", async () => {
    const calls = stubApi({
      [`PATCH ${base}/mk_1`]: { body: { status: "conflict", markup: { ...cloud, version: 2 } } },
      [`DELETE ${base}/mk_1`]: { body: { status: "deleted", markup: { ...cloud, deleted: true } } },
    });
    const client = await connect({ markups: true });
    const up = await client.callTool({ name: "update_markup", arguments: { blueprint_id: "bp1", project_id: "p1", markup_id: "mk_1", version: 1, text: "x" } });
    expect(calls[0]!.body).toEqual({ version: 1, text: "x" });
    expect(structured(up)).toMatchObject({ status: "conflict", markup: { version: 2 } });
    await client.callTool({ name: "delete_markup", arguments: { blueprint_id: "bp1", project_id: "p1", markup_id: "mk_1", version: 2 } });
    expect(calls[1]!.query).toEqual({ version: "2" });
  });

  it("returns the clip link as data, with no instruction text in the result", async () => {
    const clip = {
      blueprint_id: "bp1", name: "Ground Floor", url: "https://storage.googleapis.com/x.pdf?sig=s",
      file_name: "Ground Floor - clip.pdf", bytes: 999, expires_in: 900, page: "A4", markups: 1,
    };
    const calls = stubApi({ [`POST ${base}/clip`]: { body: clip } });
    const client = await connect({ markups: true });
    const result = await client.callTool({ name: "clip_markups", arguments: { blueprint_id: "bp1", project_id: "p1", box: [0.1, 0.1, 0.5, 0.5] } });
    expect(calls[0]!.body).toEqual({ box: [0.1, 0.1, 0.5, 0.5] });
    const texts = (result.content as { text: string }[]).map((c) => c.text);
    expect(texts).toHaveLength(1);
    expect(JSON.parse(texts[0]!)).toEqual(clip);
  });

  it("describes the clip as the boxed area only, and accepts key_plan without sending it", async () => {
    const calls = stubApi({ [`POST ${base}/clip`]: { body: { blueprint_id: "bp1", url: "u", file_name: "f.pdf", bytes: 1, expires_in: 900, page: "A4", markups: 0 } } });
    const client = await connect({ markups: true });
    const tool = (await client.listTools()).tools.find((t) => t.name === "clip_markups")!;
    expect(tool.description).toContain("The file holds only the area inside the box.");
    expect(tool.description).not.toMatch(/rest of the sheet|key plan|cropped|subcontractor/i);
    expect(tool.inputSchema.properties).toHaveProperty("key_plan.description", "Not available yet; ignored.");
    const result = await client.callTool({ name: "clip_markups", arguments: { blueprint_id: "bp1", project_id: "p1", box: [0.1, 0.1, 0.5, 0.5], key_plan: true } });
    expect(result.isError).toBeFalsy();
    expect(calls[0]!.body).toEqual({ box: [0.1, 0.1, 0.5, 0.5] });
  });

  it("passes the server's key_plan through, and still decodes a clip without it", async () => {
    const clip = { blueprint_id: "bp1", url: "u", file_name: "f.pdf", bytes: 1, expires_in: 900, page: "A4", markups: 0 };
    const args = { blueprint_id: "bp1", project_id: "p1", box: [0.1, 0.1, 0.5, 0.5] };
    stubApi({ [`POST ${base}/clip`]: { body: { ...clip, key_plan: false } } });
    let client = await connect({ markups: true });
    expect(structured(await client.callTool({ name: "clip_markups", arguments: args }))).toMatchObject({ key_plan: false });
    stubApi({ [`POST ${base}/clip`]: { body: clip } });
    client = await connect({ markups: true });
    const result = await client.callTool({ name: "clip_markups", arguments: args });
    expect(result.isError).toBeFalsy();
    expect(structured(result)).toEqual(clip);
  });

  it("bounds only the clip call under the SDK client's 60 s, and says so when it runs out", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort(new DOMException("t", "TimeoutError")));
    const signals: Array<AbortSignal | null | undefined> = [];
    vi.stubGlobal("fetch", async (_input: URL | string, init?: RequestInit) => {
      signals.push(init?.signal);
      init?.signal?.throwIfAborted();
      return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const client = await connect({ markups: true });
    const result = await client.callTool({ name: "clip_markups", arguments: { blueprint_id: "bp1", project_id: "p1", box: [0.1, 0.1, 0.5, 0.5] } });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(CLIP_TIMEOUT_MS);
    expect(CLIP_TIMEOUT_MS).toBe(55_000);
    expect(result.isError).toBe(true);
    expect(errorText(result)).toBe(CLIP_NO_ANSWER_TEXT);

    await client.callTool({ name: "list_markups", arguments: { blueprint_id: "bp1", project_id: "p1" } });
    expect(signals.at(-1)).toBeUndefined();
    timeout.mockRestore();
  });

  it("aborts a clip that does not answer in time", async () => {
    vi.stubGlobal("fetch", (_input: URL | string, init?: RequestInit) =>
      new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))));
    const real = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => real(20));
    const client = await connect({ markups: true });
    const result = await client.callTool({ name: "clip_markups", arguments: { blueprint_id: "bp1", project_id: "p1", box: [0.1, 0.1, 0.5, 0.5] } });
    expect(errorText(result)).toBe(CLIP_NO_ANSWER_TEXT);
    timeout.mockRestore();
  });

  it("tells the API layer's clip timeout (504) apart from its busy (429), whatever code they carry", async () => {
    const args = { blueprint_id: "bp1", project_id: "p1", box: [0.1, 0.1, 0.5, 0.5] };
    for (const [status, body, text] of [
      [504, { code: "timeout", detail: "The clip took too long to make; please try again" }, CLIP_TIMEOUT_TEXT],
      [504, { detail: "upstream request timeout" }, CLIP_TIMEOUT_TEXT],
      [429, { code: "busy", detail: "Too many clips are being made right now; please try again" }, CLIP_BUSY_TEXT],
      [429, {}, CLIP_BUSY_TEXT],
    ] as const) {
      stubApi({ [`POST ${base}/clip`]: { status, body } });
      const client = await connect({ markups: true });
      expect(errorText(await client.callTool({ name: "clip_markups", arguments: args })), `${status} ${JSON.stringify(body)}`).toBe(text);
    }
  });

  it("refuses positions outside the page before calling the API", async () => {
    const calls = stubApi({});
    const client = await connect({ markups: true });
    const result = await client.callTool({ name: "add_markup", arguments: { blueprint_id: "bp1", project_id: "p1", kind: "cloud", box: [0.1, 0.1, 1.5, 0.2] } });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("shows the API layer's fix message for a refused markup", async () => {
    stubApi({ [`POST ${base}`]: { status: 400, body: { code: "invalid_request", status: 400, detail: "a highlight takes points (the stroke), not a box" } } });
    const client = await connect({ markups: true });
    const result = await client.callTool({ name: "add_markup", arguments: { blueprint_id: "bp1", project_id: "p1", kind: "highlight", box: [0.1, 0.1, 0.2, 0.2] } });
    expect(errorText(result)).toBe("a highlight takes points (the stroke), not a box");
  });

  it("sends include_markups on download_plan only when asked", async () => {
    const exported = {
      blueprint_id: "bp1", project_id: "p1", url: "u", file_name: "f.pdf", format: "pdf", expires_in: 900,
      bytes: 1, elements: 0, legend: [], unmatched_highlight: [], missing_ids: [], markups: 2,
    };
    const calls = stubApi({ "POST /v1/projects/p1/blueprints/bp1/export": { body: exported } });
    const client = await connect({ markups: true });
    await client.callTool({ name: "download_plan", arguments: { blueprint_id: "bp1", project_id: "p1" } });
    await client.callTool({ name: "download_plan", arguments: { blueprint_id: "bp1", project_id: "p1", include_markups: true } });
    expect(calls.map((c) => c.body)).toEqual([{}, { include_markups: true }]);
  });
});

describe("font_size on a markup that is not a note", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is not sent for a cloud, and is sent for a note", async () => {
    const calls = stubApi({ [`POST ${base}`]: { body: { status: "created", markup: cloud } } });
    const client = await connect({ markups: true });
    await client.callTool({ name: "add_markup", arguments: { blueprint_id: "bp1", project_id: "p1", kind: "cloud",
      box: [0.1, 0.1, 0.3, 0.3], style: { color: "#E4462A", font_size: 12 } } });
    await client.callTool({ name: "add_markup", arguments: { blueprint_id: "bp1", project_id: "p1", kind: "highlight",
      points: [[0.1, 0.1], [0.3, 0.3]], style: { font_size: 12 } } });
    await client.callTool({ name: "add_markup", arguments: { blueprint_id: "bp1", project_id: "p1", kind: "note",
      box: [0.5, 0.5, 0.7, 0.55], pointer: [0.2, 0.8], text: "Missing door?", style: { font_size: 12 } } });
    expect(calls[0]!.body).toEqual({ kind: "cloud", box: [0.1, 0.1, 0.3, 0.3], style: { color: "#E4462A" } });
    expect(calls[1]!.body).toEqual({ kind: "highlight", points: [[0.1, 0.1], [0.3, 0.3]] });
    expect(calls[2]!.body).toMatchObject({ kind: "note", style: { font_size: 12 } });
  });
});
