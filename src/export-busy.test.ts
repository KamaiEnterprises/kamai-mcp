import { afterEach, describe, expect, it, vi } from "vitest";

import { MESSAGES } from "./api.ts";
import { connect, errorText, stubApi } from "./testing/harness.ts";
import { instructionsIn } from "./testing/model-instruction.ts";

const ROUTE = "POST /v1/projects/p1/blueprints/bp1/export";

const problem = (status: number, code: string, reason?: string) => ({
  type: `https://kamai.io/problems/${code}`,
  title: "Error",
  status,
  code,
  detail: "please try again",
  ...(reason ? { details: { reason } } : {}),
});

const busy = (retryAfter?: string) => ({
  status: 503,
  body: problem(503, "upstream_unavailable", "export_busy"),
  ...(retryAfter === undefined ? {} : { headers: { "Retry-After": retryAfter } }),
});

const tools = [
  { tool: "download_plan", opts: {} },
  { tool: "export", opts: { queryTools: true } },
] as const;

describe.each(tools)("$tool on a plan export the API layer refuses busy", ({ tool, opts }) => {
  afterEach(() => vi.unstubAllGlobals());

  async function textFor(reply: Parameters<typeof stubApi>[0][string]) {
    stubApi({ [ROUTE]: reply });
    const client = await connect(opts);
    const result = await client.callTool({ name: tool, arguments: { blueprint_id: "bp1", project_id: "p1" } });
    expect(result.isError).toBe(true);
    return errorText(result);
  }

  it("a busy export names the wait Retry-After gives", async () => {
    const text = await textFor(busy("10"));
    expect(text).toBe("Kamai's plan export is busy with other exports; it is free again in about 10 seconds.");
    expect(instructionsIn(text)).toEqual([]);
  });

  it("without Retry-After, or with a date, it says a few seconds", async () => {
    const expected = "Kamai's plan export is busy with other exports; it is free again in a few seconds.";
    expect(await textFor(busy())).toBe(expected);
    expect(await textFor(busy("Wed, 21 Oct 2026 07:28:00 GMT"))).toBe(expected);
    expect(instructionsIn(expected)).toEqual([]);
  });

  it("clamps the wait to 1..300 seconds", async () => {
    expect(await textFor(busy("99999"))).toBe("Kamai's plan export is busy with other exports; it is free again in about 300 seconds.");
    expect(await textFor(busy("0"))).toBe("Kamai's plan export is busy with other exports; it is free again in about 1 second.");
  });

  it("a negative, decimal, signed or exponent Retry-After says a few seconds", async () => {
    const expected = "Kamai's plan export is busy with other exports; it is free again in a few seconds.";
    for (const value of ["-5", "2.5", "+10", "1e3"]) expect(await textFor(busy(value)), value).toBe(expected);
  });

  it("a 503 with another reason or none keeps the generic text", async () => {
    const memory = { status: 503, body: problem(503, "upstream_unavailable", "export_memory"), headers: { "Retry-After": "10" } };
    expect(await textFor(memory)).toBe(MESSAGES.upstream_unavailable);
    expect(await textFor({ status: 503, body: problem(503, "upstream_unavailable") })).toBe(MESSAGES.upstream_unavailable);
  });

  it("the old 504 render timeout keeps its text", async () => {
    const text = await textFor({ status: 504, body: problem(504, "timeout", "render_timeout") });
    expect(text).toBe(
      `Kamai hit an internal error on ${tool}. One repeat of the call may succeed; a second failure means Kamai cannot complete it right now.`,
    );
  });
});

describe("export_busy off the plan-export route", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the generic 503 text", async () => {
    stubApi({ "GET /v1/projects/p1/blueprints/bp1": busy("10") });
    const client = await connect({ queryTools: true });
    const result = await client.callTool({ name: "get_blueprint", arguments: { project_id: "p1", blueprint_id: "bp1" } });
    expect(result.isError).toBe(true);
    expect(errorText(result)).not.toContain("plan export is busy");
    expect(errorText(result)).toContain(MESSAGES.upstream_unavailable);
  });
});
