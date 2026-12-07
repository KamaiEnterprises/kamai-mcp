import { afterEach, describe, expect, it, vi } from "vitest";

import { connect, structured, stubApi } from "./testing/harness.ts";

type Tool = { name: string; annotations?: Record<string, unknown> };
type Result = { isError?: boolean; content: Array<{ text?: string }> };

describe("kamai_view", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is not offered unless the flag is on, so the manifest is unchanged by default", async () => {
    const off = (await (await connect({})).listTools()).tools as Tool[];
    expect(off.map((t) => t.name)).not.toContain("kamai_view");
    const on = (await (await connect({ viewCommands: true })).listTools()).tools as Tool[];
    const tool = on.find((t) => t.name === "kamai_view")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: true });
    expect((tool as Tool & { description?: string }).description).toContain("never say a highlight or zoom was applied or shown");
  });

  it("is not offered to a host that opens Kamai as a link card, where no panel exists", async () => {
    const claude = (await (await connect({ viewCommands: true, openKamaiLink: new Set(["claude"]) }, { userAgent: "Claude-User" })).listTools()).tools as Tool[];
    expect(claude.map((t) => t.name)).not.toContain("kamai_view");
    const chatgpt = (await (await connect({ viewCommands: true, openKamaiLink: new Set(["claude"]) }, { userAgent: "openai-mcp/1.0.0", chatgpt: true })).listTools()).tools as Tool[];
    expect(chatgpt.map((t) => t.name)).toContain("kamai_view");
  });

  it("takes exactly the API layer's command fields: nothing that could name a panel, a URL or free text", async () => {
    const tools = (await (await connect({ viewCommands: true })).listTools()).tools as Array<Tool & { inputSchema: { properties: Record<string, unknown> } }>;
    const keys = Object.keys(tools.find((t) => t.name === "kamai_view")!.inputSchema.properties).sort();
    expect(keys).toEqual(["bbox", "blueprint_id", "command", "element_ids", "mode", "project_id"]);
  });

  it("passes the command to the API layer as it is, naming no panel", async () => {
    const calls = stubApi({ "POST /v1/view-commands": { body: { queued: true } } });
    const client = await connect({ viewCommands: true });
    const args = { command: "highlight", blueprint_id: "bp1", element_ids: ["e1", "e2"], mode: "replace" };
    expect(structured(await client.callTool({ name: "kamai_view", arguments: args }))).toEqual({ queued: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual(args);
  });

  it("tells the model to open Kamai first when no panel is open", async () => {
    stubApi({ "POST /v1/view-commands": { status: 409, body: { code: "no_open_view", status: 409, title: "No open Kamai panel" } } });
    const client = await connect({ viewCommands: true });
    const r = (await client.callTool({ name: "kamai_view", arguments: { command: "fit_sheet" } })) as Result;
    expect(r.isError).toBe(true);
    expect(r.content.map((c) => c.text).join(" ")).toContain("This works once Kamai is open here, which open_kamai does.");
  });

  it("says to wait on the per-minute limit, not that queries are running", async () => {
    stubApi({ "POST /v1/view-commands": { status: 429, body: { code: "busy", status: 429, title: "Too many" } } });
    const client = await connect({ viewCommands: true });
    const r = (await client.callTool({ name: "kamai_view", arguments: { command: "fit_sheet" } })) as Result;
    expect(r.content.map((c) => c.text).join(" ")).toContain("Too many changes to the Kamai panel");
  });

  it("refuses ids that could leave their path segment before calling anything", async () => {
    const calls = stubApi({ "POST /v1/view-commands": { body: { queued: true } } });
    const client = await connect({ viewCommands: true });
    for (const bad of ["../x", "a/b", "a?b", "a#b", ""]) {
      const r = (await client.callTool({ name: "kamai_view", arguments: { command: "open_sheet", blueprint_id: bad } })) as Result;
      expect(r.isError).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });
});
