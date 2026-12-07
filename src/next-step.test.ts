import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEMO_ONLY_NEXT_STEP,
  EMPTY_ACCOUNT_NEXT_STEP,
  EMPTY_ACCOUNT_PANEL_NEXT_STEP,
  OWN_DRAWING_NEXT_STEP,
  OWN_DRAWING_PANEL_NEXT_STEP,
} from "./next-step.ts";
import { connect, structured } from "./testing/harness.ts";
import { instructionsIn } from "./testing/model-instruction.ts";

afterEach(() => vi.unstubAllGlobals());

const NOTICE = "This Kamai account has no active plan yet, so only its demo project can be explored here. " +
  "You can manage your Kamai account at kamai.io.";
const demo = { id: "d", name: "Demo Project", description: "", is_demo: true, blueprints: [{ id: "d1", name: "Plan", ready: true }] };
const own = { id: "o", name: "Tower", description: "", is_demo: false, blueprints: [] };

function serve(items: unknown[], nextCursor: string | null = null, notice?: string): void {
  vi.stubGlobal("fetch", async () =>
    new Response(JSON.stringify({ items, next_cursor: nextCursor }), {
      status: 200,
      headers: { "content-type": "application/json", ...(notice ? { "kamai-notice": notice } : {}) },
    }));
}

type Result = { content: Array<{ text?: string }>; structuredContent?: Record<string, unknown> };
const textOf = (r: Result) => r.content.map((c) => c.text ?? "").join(" ");

describe("next_step on a project list with nothing of the user's own", () => {
  it("list_blueprints: only the demo, an account that can upload → add their own drawing", async () => {
    serve([demo]);
    const client = await connect({ queryTools: false });
    const out = structured<Record<string, unknown>>(await client.callTool({ name: "list_blueprints", arguments: {} }));
    expect(out.next_step).toBe(OWN_DRAWING_PANEL_NEXT_STEP);
    expect(out).not.toHaveProperty("notice");
  });

  // A PDF attached to the chat reaches Kamai only where ingest_blueprint_from_chat is registered.
  it.each([
    ["ChatGPT", { userAgent: "openai-mcp/1.0.0", chatgpt: true }, true, OWN_DRAWING_NEXT_STEP, EMPTY_ACCOUNT_NEXT_STEP],
    // ingest_blueprint_from_chat is listed on Codex too, but it is ChatGPT web only.
    ["Codex", { userAgent: "openai-mcp/1.0.0 (Codex)", chatgpt: true }, true, OWN_DRAWING_PANEL_NEXT_STEP, EMPTY_ACCOUNT_PANEL_NEXT_STEP],
    ["Claude", { userAgent: "Claude-User" }, false, OWN_DRAWING_PANEL_NEXT_STEP, EMPTY_ACCOUNT_PANEL_NEXT_STEP],
  ])("names a PDF attached to the chat only on a host that can import one: %s", async (_host, host, ingest, own, empty) => {
    const attaches = own === OWN_DRAWING_NEXT_STEP;
    for (const queryTools of [false, true]) {
      const client = await connect({ queryTools }, host);
      expect((await client.listTools()).tools.some((t) => t.name === "ingest_blueprint_from_chat")).toBe(ingest);
      for (const [items, step] of [[[demo], own], [[], empty]] as const) {
        serve([...items]);
        const listed = structured<Record<string, unknown>>(await client.callTool({ name: "list_blueprints", arguments: {} }));
        expect(listed.next_step, `list_blueprints, query tools ${queryTools}`).toBe(step);
        serve([...items]);
        const viewed = (await client.callTool({ name: "view_projects", arguments: {} })) as Result;
        expect(textOf(viewed), `view_projects, query tools ${queryTools}`).toContain(step);
      }
      expect(own.includes("attached to this chat")).toBe(attaches);
      expect(empty.includes("attached to this chat")).toBe(attaches);
    }
  });

  it("list_blueprints: a pending account in demo mode → explore the demo, with the notice", async () => {
    serve([demo], null, NOTICE);
    const client = await connect({ queryTools: false }, { userAgent: "openai-mcp/1.0.0", chatgpt: true });
    const out = structured<Record<string, unknown>>(await client.callTool({ name: "list_blueprints", arguments: {} }));
    expect(out.next_step).toBe(DEMO_ONLY_NEXT_STEP);
    expect(out.notice).toBe(NOTICE);
  });

  it("an empty account (no project at all) is pointed at its own drawing, with no demo named", async () => {
    serve([]);
    const client = await connect({ queryTools: false });
    const out = structured<Record<string, unknown>>(await client.callTool({ name: "list_blueprints", arguments: {} }));
    expect(out.next_step).toBe(EMPTY_ACCOUNT_PANEL_NEXT_STEP);
    expect(String(out.next_step)).not.toMatch(/demo/i);
  });

  it("an empty account with a notice gets no step: the notice may not be the demo one", async () => {
    serve([], null, "Opening Kamai from this chat is not available on this client.");
    const client = await connect({ queryTools: false }, { userAgent: "openai-mcp/1.0.0", chatgpt: true });
    const out = structured<Record<string, unknown>>(await client.callTool({ name: "list_blueprints", arguments: {} }));
    expect(out).not.toHaveProperty("next_step");
  });

  it.each([
    ["an own project", [demo, own], null],
    ["a project without is_demo (older API)", [{ ...demo, is_demo: undefined }], null],
    ["a list that continues on another page", [demo], "c2"],
  ])("adds nothing for %s", async (_label, items, cursor) => {
    serve(items, cursor);
    const client = await connect({ queryTools: false });
    const out = structured<Record<string, unknown>>(await client.callTool({ name: "list_blueprints", arguments: {} }));
    expect(out).not.toHaveProperty("next_step");
  });

  it("adds nothing on a later page", async () => {
    serve([demo]);
    const client = await connect({ queryTools: false });
    const out = structured<Record<string, unknown>>(await client.callTool({ name: "list_blueprints", arguments: { cursor: "c2" } }));
    expect(out).not.toHaveProperty("next_step");
  });

  it("view_projects tells the model, and keeps it out of the widget's structuredContent", async () => {
    serve([demo], null, NOTICE);
    const client = await connect({}, { userAgent: "openai-mcp/1.0.0", chatgpt: true });
    const result = (await client.callTool({ name: "view_projects", arguments: {} })) as Result;
    expect(textOf(result)).toContain(DEMO_ONLY_NEXT_STEP);
    expect(result.structuredContent).not.toHaveProperty("next_step");
  });

  it.each([
    ["own drawing", OWN_DRAWING_NEXT_STEP],
    ["own drawing, panel only", OWN_DRAWING_PANEL_NEXT_STEP],
    ["empty account", EMPTY_ACCOUNT_NEXT_STEP],
    ["empty account, panel only", EMPTY_ACCOUNT_PANEL_NEXT_STEP],
    ["demo only", DEMO_ONLY_NEXT_STEP],
  ])(
    "the %s step is data about the user, with no instruction to the model", (_label, step) => {
      expect(instructionsIn(step)).toEqual([]);
      // A next step is about the user, so these words are refused anywhere in it, not only at a sentence start.
      expect(step).not.toMatch(/\b(offer|tell|say|give|reply|respond|write|answer|mention|ask|end your|you must|you should)\b/i);
    });

  it("the pending step never names a plan or a purchase", () => {
    expect(DEMO_ONLY_NEXT_STEP).not.toMatch(/plan|price|buy|purchase|subscri|checkout|upgrade/i);
  });
});
