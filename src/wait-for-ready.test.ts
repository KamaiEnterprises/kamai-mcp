import { describe, expect, it } from "vitest";

import { connect } from "./testing/harness.ts";

// 2026-10-18 18:59Z: a Codex agent ingested three blueprints into three projects, followed one
// job, and read all three inventories while one was still processing (a tester).
describe("waiting for a new blueprint", () => {
  it("is asked by both upload tools, and list_blueprints says what not-ready means", async () => {
    const client = await connect({ queryTools: true }, { chatgpt: true });
    const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t.description ?? ""]));
    for (const name of ["finalize_blueprint_upload", "ingest_blueprint_from_chat"]) {
      expect(tools.get(name)).toContain("list_blueprints without project_id shows `ready` for every blueprint of the projects it lists");
      expect(tools.get(name)).toContain("follow next_cursor when it is set");
    }
    expect(tools.get("list_blueprints")).toContain("`ready: false`, or an inventory `state` of processing");
  });
});
