import { describe, expect, it, vi } from "vitest";

import { ApiError } from "./api.ts";
import { BadArgument } from "./elements.ts";
import { toolErrorText } from "./errors.ts";

const on = { queryTools: true };
const off = { queryTools: false };

describe("toolErrorText", () => {
  it("names the tool in the generic internal error", () => {
    const expected =
      "Kamai hit an internal error on count_elements. One repeat of the call may succeed; a second failure means Kamai cannot complete it right now.";
    expect(toolErrorText(new Error("boom at 10.0.0.1"), "count_elements", on)).toBe(expected);
    expect(toolErrorText(new ApiError("internal", 500), "count_elements", on)).toBe(expected);
    expect(toolErrorText(new ApiError("some_future_code", 400), "count_elements", on)).toBe(expected);
  });

  it("passes a caller mistake through as written", () => {
    expect(toolErrorText(new BadArgument("Pass project_id."), "count_elements", on)).toBe("Pass project_id.");
  });

  // The grammar's refusal names the legal values, which is exactly what the model needs
  // to fix the call in the same turn.
  it("surfaces an invalid_request detail from the query routes only", () => {
    const detail = "unknown field 'colour'. Known fields: class, color, …";
    const query = new ApiError("invalid_request", 400, {}, { detail, route: "queryAggregate" });
    expect(toolErrorText(query, "count_elements", on)).toBe(detail);
    const legacy = new ApiError("invalid_request", 400, {}, { detail: "internal wording", route: "createFolder" });
    expect(toolErrorText(legacy, "create_folder", on)).toBe("That request was not valid.");
  });

  // The upload routes' refusals of the file itself are the API's own sentence, as on OneDrive.
  it.each([
    ["createUpload", "request_blueprint_upload", "File too large (max 200 MB)"],
    ["createUpload", "request_blueprint_upload", "Unsupported mime_type 'text/plain'. Allowed: ['application/pdf']"],
    ["completeUpload", "finalize_blueprint_upload", "Uploaded file exceeds the maximum allowed size"],
    ["importChatAttachment", "ingest_blueprint_from_chat", "The downloaded attachment was empty"],
    ["importChatAttachment", "ingest_blueprint_from_chat", "Attachment exceeds the maximum allowed size"],
  ] as const)("surfaces an invalid_request detail from %s (%s): %s", (route, tool, detail) => {
    expect(toolErrorText(new ApiError("invalid_request", 400, {}, { detail, route }), tool, on)).toBe(detail);
    expect(toolErrorText(new ApiError("invalid_request", 413, {}, { detail, route }), tool, off)).toBe(detail);
    expect(toolErrorText(new ApiError("invalid_request", 400, {}, { route }), tool, on)).toBe("That request was not valid.");
    expect(toolErrorText(new ApiError("upstream_unavailable", 503, {}, { detail: "internal host 10.0.0.1", route }), tool, on)).toBe(
      "Kamai is temporarily unavailable. A repeat of the call shortly may succeed.",
    );
  });

  it("ingest_blueprint_from_chat carries the API's sentence about the file end to end, bounded", async () => {
    const { connect, errorText, stubApi } = await import("./testing/harness.ts");
    const attachment = { download_url: "https://files.oaiusercontent.com/f.pdf", file_id: "file-1", file_name: "a.pdf" };
    const call = async (status: number, body: Record<string, unknown>) => {
      stubApi({ "POST /v1/imports/chat-attachment": { status, body: { type: "x", title: "Bad request", status, ...body } } });
      const result = await (await connect({}, { chatgpt: true })).callTool({ name: "ingest_blueprint_from_chat", arguments: { blueprint_file: attachment } });
      expect(result.isError).toBe(true);
      return errorText(result);
    };
    const tooLarge = await call(400, { code: "invalid_request", detail: "File too large (max 200 MB)" });
    expect(tooLarge).toContain("File too large (max 200 MB)");
    expect(tooLarge).not.toContain("That request was not valid.");
    const flood = await call(422, { code: "invalid_request", detail: `  ${"x".repeat(900)}  ` });
    expect(flood).toContain("x".repeat(600));
    expect(flood).not.toContain("x".repeat(601));
    const unavailable = await call(503, { code: "upstream_unavailable", detail: "internal host 10.0.0.1" });
    expect(unavailable).not.toContain("10.0.0.1");
    vi.unstubAllGlobals();
  });

  // Each plan, quota or entitlement refusal is told once, by its meter when Kamai knows it.
  it.each([
    ["subscription_pending", {}, "subscription_pending"],
    ["subscription_expired", {}, "subscription_expired"],
    ["payment_past_due", { refusal_code: "payment_past_due" }, "payment_past_due"],
    ["payment_past_due", {}, "payment_past_due"],
    ["quota_exceeded", {}, "quota_exceeded"],
    ["quota_exceeded", { refusal_code: "free_quota_exhausted", limit: 10 }, "free_quota_exhausted"],
    ["quota_exceeded", { refusal_code: "trial_quota_exhausted", limit: 10 }, "trial_quota_exhausted"],
    ["quota_exceeded", { refusal_code: "subscription_quota_exhausted", limit: 10 }, "subscription_quota_exhausted"],
    ["quota_exceeded", { refusal_code: "pack_quota_exhausted", limit: 10 }, "pack_quota_exhausted"],
    ["quota_exceeded", { refusal_code: "grant_quota_exhausted", limit: 10 }, "grant_quota_exhausted"],
    ["quota_exceeded", { refusal_code: "Call Dana at 052" }, "quota_exceeded"],
    ["org_quota_exceeded", { refusal_code: "org_member_quota_exhausted", limit: 10 }, "org_member_quota_exhausted"],
    ["org_quota_exceeded", { refusal_code: "org_company_quota_exhausted", limit: 10 }, "org_company_quota_exhausted"],
    ["org_quota_exceeded", { refusal_code: "org_total_quota_exhausted", limit: 10 }, "org_total_quota_exhausted"],
    ["org_quota_exceeded", {}, "org_quota_exceeded"],
    ["plan_quota_exceeded", { refusal_code: "partner_plan_quota_exhausted" }, "partner_plan_quota_exhausted"],
    ["plan_quota_exceeded", {}, "plan_quota_exceeded"],
  ] as const)("tells a %s refusal (%j) once as %s", (code, details, expected) => {
    const refused = vi.fn();
    toolErrorText(new ApiError(code, 403, details, { route: "completeUpload" }), "finalize_blueprint_upload", { ...on, refused });
    expect(refused.mock.calls).toEqual([[expected, "finalize_blueprint_upload"]]);
  });

  it.each([
    new ApiError("not_found", 404),
    new ApiError("invalid_request", 400, {}, { detail: "File too large (max 200 MB)", route: "createUpload" }),
    new ApiError("internal", 500),
    new ApiError("entitlement_unavailable", 503),
    new ApiError("busy", 429),
    new ApiError("forbidden", 403, { refusal_code: "free_quota_exhausted" }),
    new BadArgument("Pass project_id."),
    new Error("boom"),
  ])("tells no refusal for %s", (err) => {
    const refused = vi.fn();
    toolErrorText(err, "count_elements", { ...on, refused });
    expect(refused).not.toHaveBeenCalled();
  });

  it("says how to fix a missing scale, depending on whether set_scale exists", () => {
    const err = new ApiError("needs_scale", 400);
    expect(toolErrorText(err, "count_elements", on)).toMatch(/scale printed on the sheet, as the user reads it, can be set with set_scale/);
    expect(toolErrorText(err, "view_takeoff", off)).toMatch(/has to be set in Kamai first/);
    expect(toolErrorText(err, "view_takeoff", off)).not.toMatch(/set_scale/);
  });

  it("tells finalize what not_ready means there", () => {
    expect(toolErrorText(new ApiError("not_ready", 409), "finalize_blueprint_upload", on)).toBe(
      "The file has not reached Kamai yet: finalize works only after the file has been PUT to the signed URL.",
    );
    expect(toolErrorText(new ApiError("not_ready", 409), "view_blueprint", on)).toBe(
      "That blueprint is still being processed. list_jobs shows what is still processing; list_blueprints shows `ready`.",
    );
  });

  it("tells cancel_job that its 409 means the job already finished", () => {
    expect(toolErrorText(new ApiError("not_ready", 409), "cancel_job", on)).toMatch(/already finished, so there is nothing left to cancel/);
    expect(toolErrorText(new ApiError("not_ready", 409), "cancel_job", on)).not.toMatch(/still being processed/);
  });

  it("cancel_job answers a finished job with that sentence end to end", async () => {
    const { connect, stubApi } = await import("./testing/harness.ts");
    stubApi({ "POST /v1/projects/p1/jobs/j1/cancel": { status: 409, body: { type: "x", title: "Not ready", status: 409, code: "not_ready", detail: "Job is already SUCCEEDED" } } });
    const result = await (await connect()).callTool({ name: "cancel_job", arguments: { project_id: "p1", job_id: "j1" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("already finished");
  });

  it("tells the model a missing route is final for the conversation", () => {
    expect(toolErrorText(new ApiError("route_missing", 404), "set_scale", on)).toMatch(
      /not available on the server yet, so this could not be done\. A repeat of the call in this conversation fails the same way/,
    );
  });

  it("asks a busy caller to wait, once", () => {
    expect(toolErrorText(new ApiError("busy", 429), "count_elements", on)).toBe(
      "Kamai is still running this account's other queries. Once they finish, one repeat of the call may succeed.",
    );
  });
});
