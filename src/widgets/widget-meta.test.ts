import { describe, expect, it } from "vitest";

import { parseToolResultParams, withWidgetMeta } from "./app/tool-result.ts";

const SIGNED = "https://storage.googleapis.com/b/p.png?X-Goog-Signature=abc";

describe("the widget reads _meta[kamai/widget] over structuredContent", () => {
  it("lays the image link and the overlay cursor over the page", () => {
    const params = {
      structuredContent: { blueprint_id: "bp1", features: [], image: null },
      _meta: { ui: { resourceUri: "ui://kamai/blueprint@v34.html" }, "kamai/widget": { image: { url: SIGNED, w: 1, h: 1 }, next_cursor: "400" } },
    };
    expect(parseToolResultParams(params)).toEqual({ blueprint_id: "bp1", features: [], image: { url: SIGNED, w: 1, h: 1 }, next_cursor: "400" });
  });

  it("keeps structuredContent as it is when a result has no widget meta (a server before v34)", () => {
    const params = { structuredContent: { blueprint_id: "bp1", image: { url: SIGNED, w: 1, h: 1 } }, _meta: { ui: {} } };
    expect(parseToolResultParams(params)).toEqual(params.structuredContent);
  });

  it("lays ChatGPT's toolResponseMetadata over toolOutput the same way", () => {
    expect(withWidgetMeta({ a: 1 }, { "kamai/widget": { next_cursor: null } })).toEqual({ a: 1, next_cursor: null });
    expect(withWidgetMeta({ a: 1 }, undefined)).toEqual({ a: 1 });
    expect(withWidgetMeta(null, { "kamai/widget": { b: 2 } })).toBeNull();
    expect(withWidgetMeta({ a: 1 }, { "kamai/widget": [1] })).toEqual({ a: 1 });
  });
});

describe("the overlay cursor of a raw tool result", () => {
  it("reads _meta first, then the JSON text, so a host that drops _meta still pages", async () => {
    const { nextCursorOf } = await import("./app/tool-result.ts");
    expect(nextCursorOf({ _meta: { "kamai/widget": { next_cursor: "800" } }, content: [{ type: "text", text: '{"next_cursor":"x"}' }] })).toBe("800");
    expect(nextCursorOf({ _meta: { "kamai/widget": { next_cursor: null } } })).toBeNull();
    expect(nextCursorOf({ structuredContent: {}, content: [{ type: "text", text: '{"next_cursor":"1200"}' }] })).toBe("1200");
    expect(nextCursorOf({ result: { content: [{ type: "text", text: '{"next_cursor":"1600"}' }] } })).toBe("1600");
    expect(nextCursorOf({ content: [{ type: "text", text: "not json" }] })).toBeNull();
    expect(nextCursorOf(null)).toBeNull();
  });
});
