import { afterEach, describe, expect, it, vi } from "vitest";

import { redactArguments } from "./analytics.ts";
import { COPILOT_USER_AGENT } from "./config.ts";
import { KEEPS_USER_DRAWN, MAX_REPROCESS_SHEETS, requestIdFor, sameName } from "./reprocess.ts";
import { RESULT_LINK } from "./query/descriptions.ts";
import { connect, errorText, stubApi, structured } from "./testing/harness.ts";

const TOOLS = ["quote_reprocess", "reprocess_sheets"];
const QUOTE = "POST /v1/projects/p1/reprocess/quote";
const RUN = "POST /v1/projects/p1/reprocess";
const TOKEN = "v1.k1.payload.sig";
const PROJECT = "GET /v1/projects/p1";
const project = {
  id: "p1", name: "Tower", description: "", jobs: [],
  blueprints: [{ id: "bp1", name: "A-101", ready: true }, { id: "bp2", name: null, ready: true }, { id: "bp3", name: "A-103", ready: true }],
};
const NAMES = { project_name: "Tower", sheet_names: ["A-101", ""] };

const quote = {
  project_id: "p1",
  would_accept: ["bp1", "bp2"],
  would_reject: [{ blueprint_id: "bp3", code: "analysis_running", reason: "This sheet is still being analysed." }],
  would_charge: 2,
  pages_left: 40,
  floor_plan_by_default: ["bp1"],
  confirm_token: TOKEN,
  expires_at: "2026-11-16T18:10:00Z",
  selection: { blueprint_ids: ["bp1", "bp2"], treat_as_plan: {}, pages_charged: 2 },
};
const run = {
  job_id: "root-5d1e", project_id: "p1", accepted: ["bp1", "bp2"], rejected: [], charged: 2, free: [], pages_left: 38,
  app_url: "https://app.kamai.io/projects/p1", reference_ids: { project_id: "p1", job_id: "root-5d1e" },
};
const refusal = (status: number, code: string, extra: Record<string, unknown> = {}) => ({
  status,
  body: { type: `https://kamai.io/problems/${code}`, title: code, status, code, detail: "internal words", error: code, ...extra },
});

async function listed(reprocess: boolean, userAgent?: string) {
  const client = await connect({ reprocess }, userAgent ? { userAgent } : {});
  return (await client.listTools()).tools;
}

describe("Re-process tools", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("are listed only with the flag, and the flag off leaves every other tool as it was", async () => {
    const off = await listed(false);
    expect(off.map((t) => t.name).filter((n) => TOOLS.includes(n))).toEqual([]);
    const on = await listed(true);
    expect(on.map((t) => t.name).filter((n) => TOOLS.includes(n)).sort()).toEqual(TOOLS);
    expect(on.filter((t) => !TOOLS.includes(t.name))).toEqual(off);
    expect(await listed(false)).toEqual(await connect({}).then(async (c) => (await c.listTools()).tools));
  });

  it("mark the run destructive and the quote read-only, with all four hints", async () => {
    const on = Object.fromEntries((await listed(true)).filter((t) => TOOLS.includes(t.name)).map((t) => [t.name, t.annotations]));
    expect(on.reprocess_sheets).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(on.quote_reprocess).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  });

  it("take the token and the quote's selection on the run, and cap a quote at 50 sheets", async () => {
    const on = Object.fromEntries((await listed(true)).map((t) => [t.name, t]));
    expect(Object.keys(on.reprocess_sheets!.inputSchema.properties ?? {}).sort()).toEqual(["blueprint_ids", "confirm_token", "free_blueprint_ids", "pages_charged", "project_id", "project_name", "sheet_names"]);
    expect(on.quote_reprocess!.inputSchema.properties!.blueprint_ids).toMatchObject({ maxItems: MAX_REPROCESS_SHEETS });
    expect(MAX_REPROCESS_SHEETS).toBe(50);

    stubApi({ [PROJECT]: { body: project }, [QUOTE]: { body: quote } });
    const client = await connect({ reprocess: true });
    const ids = Array.from({ length: 51 }, (_, i) => `bp${i}`);
    const r = await client.callTool({ name: "quote_reprocess", arguments: { project_id: "p1", blueprint_ids: ids } });
    expect(r.isError).toBe(true);
  });

  it("say in the descriptions what runs, what is charged and when, and the app's sentence", async () => {
    const on = Object.fromEntries((await listed(true)).map((t) => [t.name, t.description ?? ""]));
    expect(on.quote_reprocess).toContain("charges nothing");
    expect(on.quote_reprocess).toContain(KEEPS_USER_DRAWN);
    expect(on.quote_reprocess).toContain("wait for the user's answer");
    expect(on.reprocess_sheets).toContain("never in the same turn as the quote");
    expect(on.reprocess_sheets).toContain("no refund");
    expect(on.reprocess_sheets).toContain(RESULT_LINK);
    const copilot = Object.fromEntries((await listed(true, COPILOT_USER_AGENT)).map((t) => [t.name, t.description ?? ""]));
    expect(copilot.reprocess_sheets).not.toContain(RESULT_LINK);
  });

  it("pass the quote through and return only data", async () => {
    const calls = stubApi({ [PROJECT]: { body: project }, [QUOTE]: { body: quote } });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({
      name: "quote_reprocess",
      arguments: { project_id: "p1", blueprint_ids: ["bp1", "bp2", "bp3"], treat_as_plan: { bp2: true } },
    });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([QUOTE, PROJECT]);
    expect(calls[0]!.body).toEqual({ blueprint_ids: ["bp1", "bp2", "bp3"], treat_as_plan: { bp2: true } });
    expect(structured(r)).toMatchObject({ would_charge: 2, pages_left: 40, confirm_token: TOKEN, project_name: "Tower", sheet_names: ["A-101", ""] });
    expect((r.content as unknown[]).length).toBe(1);
  });

  it("leave treat_as_plan out of the quote when the model sends none", async () => {
    const calls = stubApi({ [PROJECT]: { body: project }, [QUOTE]: { body: quote } });
    const client = await connect({ reprocess: true });
    await client.callTool({ name: "quote_reprocess", arguments: { project_id: "p1", blueprint_ids: ["bp1"] } });
    expect(calls[0]!.body).toEqual({ blueprint_ids: ["bp1"] });
  });

  it("run with the token and a request_id derived from it, the same on a repeat", async () => {
    const calls = stubApi({ [PROJECT]: { body: project }, [RUN]: { status: 202, body: run } });
    const client = await connect({ reprocess: true });
    const args = { name: "reprocess_sheets", arguments: { project_id: "p1", confirm_token: TOKEN, blueprint_ids: ["bp1", "bp2"], pages_charged: 2, ...NAMES } };
    const r = await client.callTool(args);
    await client.callTool(args);
    expect(calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([
      { confirm_token: TOKEN, request_id: requestIdFor(TOKEN), blueprint_ids: ["bp1", "bp2"], pages_charged: 2, free: [] },
      { confirm_token: TOKEN, request_id: requestIdFor(TOKEN), blueprint_ids: ["bp1", "bp2"], pages_charged: 2, free: [] },
    ]);
    expect(requestIdFor(TOKEN)).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
    expect(requestIdFor(TOKEN)).not.toBe(requestIdFor(`${TOKEN}x`));
    expect(structured(r)).toMatchObject({ charged: 2, pages_left: 38, app_url: run.app_url });
    expect(structured(r)).not.toHaveProperty("job_id");
    expect(structured(r)).toMatchObject({ reference_ids: { project_id: "p1" } });
    expect(JSON.stringify(r.content)).not.toContain(run.job_id);
  });

  // Mirrors the API layer's check: a token binds n == len(ids), one page per sheet, and the ids are compared as a set.
  it.each([
    [["bp1", "bp1"], 2, "names a sheet twice"],
    [["bp1", "bp2"], 1, "pages_charged is 1 with 0 free sheets, but blueprint_ids has 2 sheets"],
    [["bp1"], 3, "pages_charged is 3 with 0 free sheets, but blueprint_ids has 1 sheets"],
  ])("refuse a run whose ids %j and pages %s cannot be the quote's, before any call", async (ids, pages, sentence) => {
    const calls = stubApi({ [PROJECT]: { body: project }, [RUN]: { status: 202, body: run } });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({ name: "reprocess_sheets", arguments: { project_id: "p1", confirm_token: TOKEN, blueprint_ids: ids, pages_charged: pages, ...NAMES } });
    expect(r.isError).toBe(true);
    expect(errorText(r)).toContain(sentence);
    expect(errorText(r)).toContain("this call ran nothing and charged nothing");
    expect(calls).toHaveLength(0);
  });

  // The names in the host prompt are checked against the project read at run time.
  it.each([
    [{ project_name: "Tower 2", sheet_names: ["A-101", ""] }, 'The project is named "Tower" in Kamai, not "Tower 2"'],
    [{ project_name: "Tower", sheet_names: ["A-102", ""] }, 'Sheet bp1 is named "A-101" in Kamai, not "A-102"'],
    [{ project_name: "Tower", sheet_names: ["A-101", "A-102"] }, 'Sheet bp2 is named "" in Kamai, not "A-102"'],
    [{ project_name: "Tower", sheet_names: ["A-101"] }, "sheet_names has 1 names for 2 sheets"],
  ])("refuse a run whose names are not the server's (%j), before it is sent", async (names, sentence) => {
    const calls = stubApi({ [PROJECT]: { body: project }, [RUN]: { status: 202, body: run } });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({ name: "reprocess_sheets", arguments: { project_id: "p1", confirm_token: TOKEN, blueprint_ids: ["bp1", "bp2"], pages_charged: 2, ...names } });
    expect(r.isError).toBe(true);
    expect(errorText(r)).toContain(sentence);
    expect(errorText(r)).toContain("this call ran nothing and charged nothing");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("accept a name a model copied with its spacing, form or invisible marks changed, and nothing else", async () => {
    const odd = { ...project, name: "Tower  B ", blueprints: [{ id: "bp1", name: "Cafe\u0301\u200e  A-101", ready: true }, { id: "bp2", name: null, ready: true }] };
    const calls = stubApi({ [PROJECT]: { body: odd }, [RUN]: { status: 202, body: run } });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({ name: "reprocess_sheets", arguments: { project_id: "p1", confirm_token: TOKEN, blueprint_ids: ["bp1", "bp2"], pages_charged: 2, project_name: "Tower B", sheet_names: ["Caf\u00e9 A-101", ""] } });
    expect(r.isError, errorText(r)).toBeFalsy();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(sameName("Cafe\u0301\u200e  A-101")).toBe("Caf\u00e9 A-101");
    expect(sameName("A-101")).not.toBe(sameName("A-102"));
    expect(sameName(" A 101 ")).not.toBe(sameName("A101"));
    expect(sameName("A\t101")).toBe(sameName("A 101"));
    expect(sameName("A\n101")).toBe(sameName("A 101"));
    expect(sameName("A\t101")).not.toBe(sameName("A101"));
    expect(sameName("A \u200e 101")).toBe(sameName("A 101"));
  });

  it("refuse a sheet id that is not in the project, before it is sent", async () => {
    const calls = stubApi({ [PROJECT]: { body: project }, [RUN]: { status: 202, body: run } });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({ name: "reprocess_sheets", arguments: { project_id: "p1", confirm_token: TOKEN, blueprint_ids: ["bp9"], pages_charged: 1, project_name: "Tower", sheet_names: ["A-109"] } });
    expect(errorText(r)).toContain("Sheet bp9 is not in this project");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("add no names to a quote with nothing to run, and read no project for it", async () => {
    const calls = stubApi({ [PROJECT]: { body: project }, [QUOTE]: { body: { ...quote, would_accept: [], confirm_token: null, selection: null } } });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({ name: "quote_reprocess", arguments: { project_id: "p1", blueprint_ids: ["bp3"] } });
    expect(structured(r)).not.toHaveProperty("sheet_names");
    expect(calls.map((c) => c.method)).toEqual(["POST"]);
  });

  // The API layer binds n + len(free) == len(ids): a free retry sheet counts with the charged pages.
  it("run a quote with a free retry sheet: pages_charged plus the free sheets is the id count", async () => {
    const calls = stubApi({ [PROJECT]: { body: project }, [RUN]: { status: 202, body: run } });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({ name: "reprocess_sheets", arguments: {
      project_id: "p1", confirm_token: TOKEN, blueprint_ids: ["bp1", "bp2"], pages_charged: 1, free_blueprint_ids: ["bp2"], ...NAMES,
    } });
    expect(r.isError, errorText(r)).toBeFalsy();
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({
      confirm_token: TOKEN, request_id: requestIdFor(TOKEN), blueprint_ids: ["bp1", "bp2"], pages_charged: 1, free: ["bp2"],
    });
  });

  it.each([
    [["bp3"], "free_blueprint_ids must be sheets of blueprint_ids"],
    [["bp2", "bp2"], "free_blueprint_ids must be sheets of blueprint_ids"],
    [["bp1", "bp2"], "pages_charged is 1 with 2 free sheets"],
  ])("refuse free sheets %j that cannot be the quote's, before any call", async (free, sentence) => {
    const calls = stubApi({ [PROJECT]: { body: project }, [RUN]: { status: 202, body: run } });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({ name: "reprocess_sheets", arguments: {
      project_id: "p1", confirm_token: TOKEN, blueprint_ids: ["bp1", "bp2"], pages_charged: 1, free_blueprint_ids: free, ...NAMES,
    } });
    expect(errorText(r)).toContain(sentence);
    expect(calls).toHaveLength(0);
  });

  it("send the approved ids, pages and free sheets to Kamai as the echo it checks", async () => {
    const calls = stubApi({ [PROJECT]: { body: project }, [RUN]: { status: 202, body: run } });
    const client = await connect({ reprocess: true });
    await client.callTool({ name: "reprocess_sheets", arguments: { project_id: "p1", confirm_token: TOKEN, blueprint_ids: ["bp2", "bp1"], pages_charged: 2, project_name: "Tower", sheet_names: ["", "A-101"] } });
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({
      confirm_token: TOKEN, request_id: requestIdFor(TOKEN), blueprint_ids: ["bp2", "bp1"], pages_charged: 2, free: [],
    });
  });

  it("tell the model to copy both from the quote's selection", async () => {
    const tool = (await listed(true)).find((t) => t.name === "reprocess_sheets")!;
    expect(tool.description).toContain("Copy `blueprint_ids`, `pages_charged` and, when present, `free` (as `free_blueprint_ids`) from that quote's `selection`");
  });

  it.each([
    ["confirm_required", "Nothing ran and nothing was charged. A new quote_reprocess"],
    ["token_invalid", "Nothing ran and nothing was charged. A new quote_reprocess"],
    ["user_mismatch", "another Kamai account"],
    ["project_mismatch", "another project"],
    ["selection_changed", "differ from the ones in that quote"],
    ["quote_stale", "changed after it was quoted"],
    ["token_used", "already run once"],
    ["token_expired", "holds for 10 minutes"],
    ["request_id_used", "already ran under another quote"],
    ["request_in_progress", "charges nothing more"],
  ])("turn a %s refusal of the run into our sentence, never the server's detail", async (code, sentence) => {
    stubApi({ [PROJECT]: { body: project }, [RUN]: refusal(code.endsWith("unavailable") ? 503 : 409, code, { retryable: false, quote_again: true }) });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({ name: "reprocess_sheets", arguments: { project_id: "p1", confirm_token: TOKEN, blueprint_ids: ["bp1", "bp2"], pages_charged: 2, ...NAMES } });
    expect(r.isError).toBe(true);
    expect(errorText(r)).toContain(sentence);
    expect(errorText(r)).not.toContain("internal words");
  });

  it.each(["confirm_unavailable", "token_store_unavailable", "upstream_unavailable", "upstream_timeout"])(
    "never say nothing was charged on a %s refusal of the run, and say the repeat is safe",
    async (code) => {
      stubApi({ [PROJECT]: { body: project }, [RUN]: refusal(503, code, { retryable: true, quote_again: false }) });
      const client = await connect({ reprocess: true });
      const r = await client.callTool({ name: "reprocess_sheets", arguments: { project_id: "p1", confirm_token: TOKEN, blueprint_ids: ["bp1", "bp2"], pages_charged: 2, ...NAMES } });
      expect(errorText(r)).not.toMatch(/nothing was charged/i);
      expect(errorText(r)).toContain("never charged twice");
    },
  );

  it("say nothing was charged when the quote itself could not be made", async () => {
    stubApi({ [PROJECT]: { body: project }, [QUOTE]: refusal(503, "token_store_unavailable", { retryable: true }) });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({ name: "quote_reprocess", arguments: { project_id: "p1", blueprint_ids: ["bp1"] } });
    expect(errorText(r)).toContain("nothing was charged");
  });

  it("hash the token with our own prefix, never the bare token", async () => {
    const { createHash } = await import("node:crypto");
    expect(requestIdFor(TOKEN)).not.toBe(createHash("sha256").update(TOKEN).digest("base64url"));
    expect(requestIdFor(TOKEN)).toBe(createHash("sha256").update(`kamai-mcp:reprocess:${TOKEN}`).digest("base64url"));
  });

  it("say a refused quote's rate limit plainly", async () => {
    stubApi({ [PROJECT]: { body: project }, [QUOTE]: refusal(429, "quote_rate_limited", { retryable: true }) });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({ name: "quote_reprocess", arguments: { project_id: "p1", blueprint_ids: ["bp1"] } });
    expect(errorText(r)).toContain("too many Re-process quotes");
  });

  it.each([
    ["quota_exceeded", "plan allowance"],
    ["org_quota_exceeded", "limit its organization set"],
    ["plan_quota_exceeded", "plan's page allowance"],
  ])("give a %s refusal as the fact with its numbers and no remedy of our own", async (code, fact) => {
    stubApi({ [PROJECT]: { body: project }, [RUN]: refusal(403, code, { requested: 2, pages_left: 1 }) });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({ name: "reprocess_sheets", arguments: { project_id: "p1", confirm_token: TOKEN, blueprint_ids: ["bp1", "bp2"], pages_charged: 2, ...NAMES } });
    expect(errorText(r)).toContain(fact);
    expect(errorText(r)).toContain("This Re-process needs 2 pages and 1 page is left.");
    expect(errorText(r)).not.toMatch(/upload|open_kamai|change of plan|administrator/i);
  });

  // With refusal_code the server names the meter, and the Re-process path uses the same sentence as uploads.
  it.each([["quote_reprocess", QUOTE], ["reprocess_sheets", RUN]])("give %s's metered quota refusal the meter's own sentence", async (tool, route) => {
    stubApi({ [PROJECT]: { body: project }, [route]: refusal(403, "quota_exceeded", {
      refusal_code: "subscription_quota_exhausted", limit: 150, used: 150, requested: 2, pages_left: 0,
      remedy: "More pages are available now with a larger plan, in the Kamai app.", remedy_kind: "upgrade",
    }) });
    const client = await connect({ reprocess: true });
    const args = tool === "quote_reprocess"
      ? { project_id: "p1", blueprint_ids: ["bp1", "bp2"] }
      : { project_id: "p1", confirm_token: TOKEN, blueprint_ids: ["bp1", "bp2"], pages_charged: 2, ...NAMES };
    const text = errorText(await client.callTool({ name: tool, arguments: args }));
    expect(text).toContain("This account's monthly page quota is used up (150 of 150 pages).");
    expect(text).toContain("This Re-process needs 2 pages and 0 pages are left.");
    expect(text).toContain("More pages are available now with a larger plan, in the Kamai app.");
  });

  it("pass the server's remedy through on a quota refusal", async () => {
    stubApi({ [PROJECT]: { body: project }, [QUOTE]: refusal(403, "quota_exceeded", { remedy: "Ask your account manager for more pages." }) });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({ name: "quote_reprocess", arguments: { project_id: "p1", blueprint_ids: ["bp1"] } });
    expect(errorText(r)).toContain("Ask your account manager for more pages.");
  });
  // A partner plan refusal names the plan as an object.
  it.each([["quote_reprocess", QUOTE], ["reprocess_sheets", RUN]])(
    "give %s's partner plan refusal its numbers and the server's remedy, with plan as the API layer sends it",
    async (tool, route) => {
      stubApi({ [PROJECT]: { body: project }, [route]: refusal(403, "plan_quota_exceeded", {
        requested: 5, pages_left: 2, remedy: "More pages come with the next period of the Trade plan.",
        plan: { id: "trade", name: "Trade", limit: 150, period_ends_on: "2026-12-01" },
      }) });
      const client = await connect({ reprocess: true });
      const args = tool === "quote_reprocess" ? { project_id: "p1", blueprint_ids: ["bp1"] } : { project_id: "p1", confirm_token: TOKEN, blueprint_ids: ["bp1", "bp2"], pages_charged: 2, ...NAMES };
      const r = await client.callTool({ name: tool, arguments: args });
      expect(errorText(r)).toContain("This Re-process needs 5 pages and 2 pages are left.");
      expect(errorText(r)).toContain("More pages come with the next period of the Trade plan.");
    },
  );

  it.each([
    [500, { detail: "boom" }],
    [500, { code: "internal", detail: "boom" }],
    [503, { code: "project_layout_unsupported", detail: "moved" }],
  ])("answer a run's %s without a known code as a safe repeat, never as a new quote", async (status, body) => {
    stubApi({ [PROJECT]: { body: project }, [RUN]: { status, body } });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({ name: "reprocess_sheets", arguments: { project_id: "p1", confirm_token: TOKEN, blueprint_ids: ["bp1", "bp2"], pages_charged: 2, ...NAMES } });
    expect(errorText(r)).toContain("never charged twice");
    expect(errorText(r)).not.toMatch(/nothing was charged|quote_reprocess/i);
  });

  it("answer a run whose 202 does not decode as a safe repeat", async () => {
    stubApi({ [PROJECT]: { body: project }, [RUN]: { status: 202, body: { job_id: 7 } } });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({ name: "reprocess_sheets", arguments: { project_id: "p1", confirm_token: TOKEN, blueprint_ids: ["bp1", "bp2"], pages_charged: 2, ...NAMES } });
    expect(errorText(r)).toContain("never charged twice");
  });

  it("refuse a token over 1024 characters before any call", async () => {
    const calls = stubApi({ [PROJECT]: { body: project }, [RUN]: { status: 202, body: run } });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({ name: "reprocess_sheets", arguments: { project_id: "p1", confirm_token: "x".repeat(1025), blueprint_ids: ["bp1"], pages_charged: 1, project_name: "Tower", sheet_names: ["A-101"] } });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("send no confirm_token and no name to analytics, as the allowlist reads the run's arguments", () => {
    const params = { request: { method: "tools/call", params: { name: "reprocess_sheets", arguments: {
      project_id: "p1", confirm_token: TOKEN, blueprint_ids: ["bp1", "bp2"], pages_charged: 2, project_name: "Secret Tower", sheet_names: ["A-101 Lobby", ""],
    } } } };
    redactArguments(params);
    const sent = JSON.stringify(params);
    expect(sent).not.toContain(TOKEN);
    expect(sent).not.toContain("Secret Tower");
    expect(sent).not.toContain("A-101 Lobby");
  });
});

describe("KAMAI_REPROCESS spelling", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

  it.each([["on", true], ["ON", true], [" On ", true], ["oN\n", true], ["1", false], ["true", false], ["off", false], ["", false]])(
    "reads %j as %s",
    async (value, on) => {
      vi.stubEnv("KAMAI_REPROCESS", value);
      vi.resetModules();
      expect((await import("./config.ts")).REPROCESS).toBe(on);
    },
  );
});

describe("reprocess: walk 35 texts", () => {
  it("lists the run's human-readable inputs before the token", async () => {
    const tool = (await listed(true)).find((t) => t.name === "reprocess_sheets")!;
    expect(Object.keys((tool.inputSchema as { properties: Record<string, unknown> }).properties)).toEqual([
      "project_id", "project_name", "sheet_names", "pages_charged", "free_blueprint_ids", "blueprint_ids", "confirm_token",
    ]);
  });

  it("does not have the model ask about floor plans, and names where the run's jobs show", async () => {
    const tools = await listed(true);
    expect(tools.find((t) => t.name === "quote_reprocess")!.description).toContain("Do not ask about floor plans");
    const run = tools.find((t) => t.name === "reprocess_sheets")!.description!;
    expect(run).toContain("list_jobs lists the newest first");
    expect(run).not.toContain("under the sheet's name");
  });
});
