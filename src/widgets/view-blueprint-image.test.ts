import { afterEach, describe, expect, it, vi } from "vitest";

import { connect, stubApi } from "../testing/harness.ts";

const SIGNED = "https://storage.googleapis.com/b/p.png?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Signature=abc";
const PNG = Buffer.from("\x89PNG\r\n\x1a\nfake", "binary").toString("base64");
const GEOMETRY = "GET /v1/projects/p1/blueprints/bp1/geometry";
const VIEW = "POST /v1/projects/p1/blueprints/bp1/view";

const page = (over: Record<string, unknown> = {}) => ({
  blueprint_id: "bp1",
  name: "Haus F",
  project_id: "p1",
  project_name: "Default Project",
  state: "ready",
  grid: 2000,
  image: { url: SIGNED, w: 4000, h: 3000 },
  features: Array.from({ length: 400 }, (_, i) => ({ i, id: `r${i}`, cls: "room", name: `Room ${i}`, color: { r: 1, g: 2, b: 3, a: 1 }, pts: [1, 2] })),
  total: 1300,
  truncated: true,
  next_cursor: "400",
  classes: [{ cls: "room", count: 1300 }],
  scale_label: "1:50",
  needs_scale: false,
  scale_unconfirmed: false,
  units: { area: "m²", length: "m" },
  ...over,
});

const drawn = { blueprint_id: "bp1", status: "ok", whole_page: true, box: [0, 0, 1, 1], dpi: 72, px: [2048, 1536], mime_type: "image/png", bytes: 12, image_base64: PNG };

afterEach(() => vi.unstubAllGlobals());

type Result = { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; structuredContent: Record<string, unknown>; _meta?: Record<string, unknown>; isError?: boolean };

async function call(args: Record<string, unknown> = {}) {
  const client = await connect({ queryTools: true });
  return (await client.callTool({ name: "view_blueprint", arguments: { blueprint_id: "bp1", project_id: "p1", ...args } })) as unknown as Result;
}

const summary = (result: Result) => JSON.parse(result.content[0]!.text!) as Record<string, unknown>;

describe("view_blueprint gives the model the sheet", () => {
  it("puts the page PNG in an image block beside the text, and its bytes nowhere else", async () => {
    stubApi({ [GEOMETRY]: { body: page() }, [VIEW]: { body: drawn } });
    const result = await call();
    expect(result.isError).toBeFalsy();
    expect(result.content).toHaveLength(2);
    expect(result.content[1]).toEqual({ type: "image", data: PNG, mimeType: "image/png" });
    const text = result.content[0]!.text!;
    expect(text).not.toContain(PNG);
    expect(text).not.toContain("X-Goog-Signature");
    expect(summary(result).sheet_image).toEqual({ blueprint_id: "bp1", status: "ok", whole_page: true, box: [0, 0, 1, 1], dpi: 72, px: [2048, 1536] });
    expect(JSON.stringify(result.structuredContent)).not.toContain(PNG);
  });

  it("hands the widget the image link and the overlay cursor in _meta", async () => {
    stubApi({ [GEOMETRY]: { body: page() }, [VIEW]: { body: drawn } });
    const result = await call();
    expect(result._meta?.["kamai/widget"]).toEqual({ image: { url: SIGNED, w: 4000, h: 3000 }, next_cursor: "400" });
    expect((result.structuredContent.image as { url: string }).url).toBe(SIGNED);
    expect(result.structuredContent).not.toHaveProperty("next_cursor");
  });

  it("asks for the first overlay page and the whole page when no area is given", async () => {
    const calls = stubApi({ [GEOMETRY]: { body: page() }, [VIEW]: { body: drawn } });
    await call();
    const geometry = calls.find((c) => c.path.endsWith("/geometry"))!;
    expect(geometry.query).toMatchObject({ limit: "400", include: "classes" });
    expect(calls.find((c) => c.path.endsWith("/view"))!.body).toEqual({});
  });

  it("sends refs, or box with its grid, to the view route", async () => {
    let calls = stubApi({ [GEOMETRY]: { body: page() }, [VIEW]: { body: { ...drawn, whole_page: false } } });
    await call({ refs: ["s1a2b:kitchen"] });
    expect(calls.find((c) => c.path.endsWith("/view"))!.body).toEqual({ refs: ["s1a2b:kitchen"] });
    calls = stubApi({ [GEOMETRY]: { body: page() }, [VIEW]: { body: { ...drawn, whole_page: false } } });
    await call({ box: [100, 100, 600, 400], grid: 2000 });
    expect(calls.find((c) => c.path.endsWith("/view"))!.body).toEqual({ box: [100, 100, 600, 400], grid: 2000 });
  });

  it.each([
    [429, "busy", "busy"],
    [504, "timeout", "timeout"],
    [503, "upstream_unavailable", "unavailable"],
    [400, "invalid_request", "refused"],
    [404, "not_found", "refused"],
    [500, "internal", "unavailable"],
  ])("answers with the text and outlines and no image when the view route says %i %s", async (status, code, said) => {
    stubApi({ [GEOMETRY]: { body: page() }, [VIEW]: { status, body: { code, detail: "upstream words https://internal" } } });
    const result = await call();
    expect(result.isError).toBeFalsy();
    expect(result.content).toHaveLength(1);
    const sheet = summary(result).sheet_image as { status: string; note: string };
    expect(sheet.status).toBe(said);
    expect(sheet.note).not.toContain("internal");
    expect(result.structuredContent.features as unknown[]).toHaveLength(400);
  });

  it.each(["too_small", "too_large"])("tells the model to zoom when the area is %s", async (status) => {
    stubApi({ [GEOMETRY]: { body: page() }, [VIEW]: { body: { blueprint_id: "bp1", status, whole_page: false, box: [0, 0, 1, 1], px: null } } });
    const result = await call({ box: [0, 0, 1, 1] });
    expect(result.content).toHaveLength(1);
    expect((summary(result).sheet_image as { note: string }).note).toMatch(/smaller box/);
  });

  it("draws nothing for a sheet that is not ready", async () => {
    const calls = stubApi({ [GEOMETRY]: { body: { ...page({ state: "processing" }), features: [], classes: null } }, [VIEW]: { body: drawn } });
    const result = await call();
    expect(calls.some((c) => c.path.endsWith("/view"))).toBe(false);
    expect(result.content).toHaveLength(1);
  });

  it("with the panel's cursor loads the next overlay page and draws no image", async () => {
    const calls = stubApi({ [GEOMETRY]: { body: page({ features: [], next_cursor: null, truncated: false, classes: null }) }, [VIEW]: { body: drawn } });
    const result = await call({ cursor: "400" });
    expect(calls.some((c) => c.path.endsWith("/view"))).toBe(false);
    expect(calls.find((c) => c.path.endsWith("/geometry"))!.query).toMatchObject({ limit: "400", cursor: "400" });
    expect(result.content).toHaveLength(1);
    expect(result._meta?.["kamai/widget"]).toMatchObject({ next_cursor: null });
    expect(summary(result).next_cursor).toBeNull();
  });

  it("puts the next cursor in the paging call's text too", async () => {
    stubApi({ [GEOMETRY]: { body: page({ next_cursor: "800", classes: null }) }, [VIEW]: { body: drawn } });
    const result = await call({ cursor: "400" });
    expect(summary(result).next_cursor).toBe("800");
    expect(result._meta?.["kamai/widget"]).toMatchObject({ next_cursor: "800" });
  });
});
