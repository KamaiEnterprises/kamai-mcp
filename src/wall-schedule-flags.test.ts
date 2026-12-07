import { afterEach, describe, expect, it, vi } from "vitest";

import wall from "./query/__fixtures__/wall-surface-area.json" with { type: "json" };
import { connect, errorText, stubApi, structured } from "./testing/harness.ts";

// The API layer's MCP wall answer carries the schedule flags at the answer level and says pending / partial
// in `notes`. Nothing here declares them: they reach the model only because the wall schema is loose, which this pins.

afterEach(() => vi.unstubAllGlobals());

const P = wall.project_id;
const PENDING_NOTE = "The project's printed door and window schedules were still being read: door and window heights in this answer are the defaults.";
const FLAGS = { schedule_pending: true, schedule_partial: true, schedule_unread_sheets: 2 };

async function wallCall(body: unknown, integrityTools: boolean) {
  stubApi({ [`POST /v1/projects/${P}/query/wall-surface-area`]: { body } });
  const client = await connect({ queryTools: true, integrityTools });
  return client.callTool({ name: "calculate_wall_surface_area", arguments: { project_id: P, blueprint_ids: ["bp-a"] } });
}

describe("wall surface schedule flags", () => {
  it.each([false, true])("pass the three flags and the note through as the API layer sent them (integrity tools %s)", async (integrityTools) => {
    const result = await wallCall({ ...structuredClone(wall), ...FLAGS, notes: [PENDING_NOTE] }, integrityTools);
    expect(result.isError, errorText(result)).toBeFalsy();
    const out = structured<Record<string, unknown>>(result);
    expect(out).toMatchObject(FLAGS);
    expect(out.notes).toEqual([PENDING_NOTE]);
  });

  it("add no flag when the API layer sends none (the rung off)", async () => {
    const out = structured<Record<string, unknown>>(await wallCall(structuredClone(wall), false));
    expect(Object.keys(out).filter((k) => k.startsWith("schedule"))).toEqual([]);
  });

  it("advertise no schedule key in the wall tool's outputSchema", async () => {
    const client = await connect({ queryTools: true });
    const tool = (await client.listTools()).tools.find((t) => t.name === "calculate_wall_surface_area")!;
    expect(JSON.stringify(tool.outputSchema ?? {})).not.toContain("schedule");
  });
});
