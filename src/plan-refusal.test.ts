import { afterEach, describe, expect, it, vi } from "vitest";

import { connect, errorText, stubApi } from "./testing/harness.ts";

// Wave 2 enforce: a pending or expired account is refused on every route but /v1/me and the upload paths.
// For an info_only client (ChatGPT) the API layer drops every plan link and sends `remedy`; the whole tool result the
// host receives must then carry no purchase link, even when the upstream `detail` still holds one.
const ACCOUNT_LINE = "You can manage your Kamai account at kamai.io.";
const LINK = "https://app.kamai.io/get-started";
const problem = (code: string, members: Record<string, unknown>) => ({
  status: 403,
  body: { type: "about:blank", title: "Forbidden", status: 403, code, detail: `Finish choosing a plan at ${LINK} to use Kamai.`, ...members },
});
const CALLS: Array<[string, Record<string, unknown>, string]> = [
  ["list_projects", {}, "GET /v1/projects"],
  ["get_project", { project_id: "p1" }, "GET /v1/projects/p1"],
  ["list_jobs", { project_id: "p1" }, "GET /v1/projects/p1/jobs"],
];

describe("plan refusals off the upload routes", () => {
  afterEach(() => vi.unstubAllGlobals());

  for (const code of ["subscription_pending", "subscription_expired"]) {
    for (const [tool, args, route] of CALLS) {
      it(`${tool}, ${code}, info_only: no purchase link anywhere in the result`, async () => {
        stubApi({ [route]: problem(code, { remedy: ACCOUNT_LINE }) });
        const result = await (await connect()).callTool({ name: tool, arguments: args });
        const serialized = JSON.stringify(result);
        expect(serialized).not.toMatch(/get-started|checkout|renew|https?:/i);
        expect(serialized).not.toContain("upload");
        expect(errorText(result)).toContain(ACCOUNT_LINE);
      });
    }
  }

  it("a full client gets the plan link and a sentence that does not mention the upload", async () => {
    stubApi({ "GET /v1/projects": problem("subscription_pending", { action_required: "subscribe", checkout_url: LINK }) });
    const text = errorText(await (await connect()).callTool({ name: "list_projects", arguments: {} }));
    expect(text).toMatch(/^This Kamai account has no active plan yet\. A plan can be chosen at https:\/\/app\.kamai\.io\/get-started /);
    expect(text).not.toContain("upload");
  });
});

describe("a renewal payment past due (payment_past_due)", () => {
  afterEach(() => vi.unstubAllGlobals());

  const CARD = "https://app.kamai.io/settings/subscription";
  const pastDue = (members: Record<string, unknown>) => ({
    status: 403,
    body: { type: "about:blank", title: "Renewal payment failed", status: 403, code: "payment_past_due", detail: "internal", ...members },
  });

  it("a full client gets the update_card_url from the problem body", async () => {
    stubApi({ "GET /v1/projects": pastDue({ action_required: "update_payment_method", update_card_url: CARD }) });
    const result = await (await connect()).callTool({ name: "list_projects", arguments: {} });
    expect(result.isError).toBe(true);
    const text = errorText(result);
    expect(text).not.toContain("Something went wrong on the Kamai side");
    expect(text).toMatch(/^The renewal payment of this Kamai account failed\. /);
    expect(text).toContain(`The card can be updated at ${CARD} (Settings → Subscription → Update card).`);
    expect(text).not.toContain("cannot be uploaded");
  });

  it("an info_only client gets the account line and no card link anywhere in the result", async () => {
    stubApi({ "GET /v1/projects": pastDue({ remedy: ACCOUNT_LINE }) });
    const result = await (await connect()).callTool({ name: "list_projects", arguments: {} });
    expect(JSON.stringify(result)).not.toMatch(/settings\/subscription|Update card|https?:/i);
    expect(errorText(result)).toMatch(/^The renewal payment of this Kamai account failed\. /);
    expect(errorText(result)).toContain(ACCOUNT_LINE);
  });
});

describe("the partner plan's page allowance", () => {
  afterEach(() => vi.unstubAllGlobals());

  const planProblem = (members: Record<string, unknown>) => ({
    status: 403,
    body: {
      type: "about:blank", title: "Plan page allowance reached", status: 403, code: "plan_quota_exceeded",
      detail: "This file has 6 pages, but your free plan allows 20 pages a month and 4 are left.", ...members,
    },
  });

  it("a tool refused by it carries the server's remedy and the plan's name, and no administrator or Kamai plan link", async () => {
    stubApi({
      "GET /v1/projects": planProblem({
        partner: "contractor_foreman", plan: "free", limit: 20, left: 4, period_start: "2026-11-01", resets_at: "2026-12-01T00:00:00Z",
        remedy: "The allowance comes back at the reset on 2026-12-01, or with a change of plan made with the provider.",
      }),
    });
    const text = errorText(await (await connect()).callTool({ name: "list_projects", arguments: {} }));
    expect(text).toContain("This account has reached the page allowance of its free plan for this period.");
    expect(text).toContain("The allowance comes back at the reset on 2026-12-01, or with a change of plan made with the provider.");
    expect(text).not.toMatch(/administrator|organization|open_kamai|get-started|checkout/i);
  });

  it("with no remedy from the server, its own", async () => {
    stubApi({ "GET /v1/projects": planProblem({ resets_at: "2026-12-01T00:00:00Z" }) });
    const text = errorText(await (await connect()).callTool({ name: "list_projects", arguments: {} }));
    expect(text).toContain("This account has reached its plan's page allowance for this period. The allowance comes back at the reset, or with a change of plan made with the provider.");
  });
});
