import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, ONEDRIVE_IMPORT_BUSY, ONEDRIVE_NOT_CONNECTED_TEXT, ONEDRIVE_NOT_FOUND, ONEDRIVE_RECONNECT_TEXT } from "./api.ts";
import { COPILOT_USER_AGENT } from "./config.ts";
import { connect, errorText, stubApi } from "./testing/harness.ts";

// Copilot finds a PDF in the OneDrive the person connected to Kamai and uploads it by the id the search
// gave. The API layer holds the grant and fetches the file; this server forwards a search and an id, nothing else.

const COPILOT = { userAgent: COPILOT_USER_AGENT };
const FILES = {
  files: [{ item_id: "01ABC!7", name: "Level 1 - Floor Plan.pdf", folder: "/Projects/Tower A", size: 429612, modified: "2026-11-20T10:00:00Z" }],
};
const UPLOAD = {
  job_id: "job-1", upload_id: "up-1", project_id: "p1", project_name: "Tower A", filename: "Level 1 - Floor Plan.pdf",
  app_url: "https://app.kamai.io/projects/p1", reference_ids: { job_id: "job-1", project_id: "p1" }, already_uploaded: false,
};
const problem = (code: string, status: number, extra: Record<string, unknown> = {}) => ({
  status,
  body: { type: `https://kamai.io/problems/${code}`, title: "t", status, code, ...extra },
});

afterEach(() => vi.unstubAllGlobals());

const ON = { oneDriveClients: ["mcpc_other", "mcpc_listed"] };
const LISTED = { clientId: "mcpc_listed" };
const names = async (opts: Parameters<typeof connect>[0], host: Parameters<typeof connect>[1], who: Parameters<typeof connect>[2] = {}) =>
  (await (await connect(opts, host, who)).listTools()).tools.map((tool) => tool.name);

describe("who is given the OneDrive tools", () => {
  it("a listed client in Copilot", async () => {
    const listed = await names(ON, COPILOT, LISTED);
    expect(listed).toContain("find_onedrive_pdf");
    expect(listed).toContain("upload_from_onedrive");
  });

  // The Store agent and every other Copilot agent share this server: a client that is not listed keeps its tool list.
  it("no client that is not listed, no token without a client, nobody with an empty list, and no other host", async () => {
    for (const [opts, host, who] of [
      [ON, COPILOT, { clientId: "mcpc_store_agent" }],
      [ON, COPILOT, { clientId: "mcpc_liste" }],
      [ON, COPILOT, {}],
      [{ oneDriveClients: [] }, COPILOT, LISTED],
      [{}, COPILOT, LISTED],
      [ON, {}, LISTED],
      [ON, { chatgpt: true, userAgent: "openai-mcp/1.0" }, LISTED],
      [ON, { userAgent: "Claude-User" }, LISTED],
    ] as const) {
      const listed = await names(opts, host, who);
      expect(listed, JSON.stringify([opts, host, who])).not.toContain("find_onedrive_pdf");
      expect(listed, JSON.stringify([opts, host, who])).not.toContain("upload_from_onedrive");
    }
  });

  it("a listed client changes nothing else in the list", async () => {
    const without = await names({ oneDriveClients: [] }, COPILOT, LISTED);
    const withTools = await names(ON, COPILOT, LISTED);
    expect(withTools.filter((name) => !without.includes(name)).sort()).toEqual(["find_onedrive_pdf", "upload_from_onedrive"]);
    expect(without.filter((name) => !withTools.includes(name))).toEqual([]);
  });

  it("the search is read-only, the upload is a write, and both say they reach outside Kamai", async () => {
    const tools = (await (await connect(ON, COPILOT, LISTED)).listTools()).tools;
    const find = tools.find((tool) => tool.name === "find_onedrive_pdf")!;
    const upload = tools.find((tool) => tool.name === "upload_from_onedrive")!;
    expect(find.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    expect(upload.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    // Copilot prints the upload's description, whole, on the card the person confirms (no wall of
    // tool text there): one short sentence, with nothing in it that is only for the model.
    expect(upload.description).toBe("Upload this PDF from your OneDrive to Kamai.");
    // A model that «checks» a file by uploading it again a day later spends the account's pages:
    // it is still told so, on the parameter, which the card does not print.
    const project = (upload.inputSchema.properties as Record<string, { description?: string }>).project_id!.description!;
    expect(project).toContain("within 24 hours comes back with already_uploaded: true and uses no pages");
    expect(project).toContain("it is a new upload that uses pages");
    expect(project).toContain("the Default Project when omitted");
    expect(project).not.toMatch(/confirm|ask the user|must|never|always/i);
    expect(find.description).not.toMatch(/confirm|ask the user|must|never|always/i);
  });

  it("the upload's card names the file: file_name is asked for, first", async () => {
    const tools = (await (await connect(ON, COPILOT, LISTED)).listTools()).tools;
    const schema = tools.find((tool) => tool.name === "upload_from_onedrive")!.inputSchema;
    expect(Object.keys(schema.properties as object)).toEqual(["file_name", "item_id", "project_id"]);
    expect(schema.required).toEqual(["file_name", "item_id"]);
  });
});

describe("find_onedrive_pdf", () => {
  it("forwards the words and returns the API's list as it is", async () => {
    const calls = stubApi({ "POST /v1/onedrive/search": { body: FILES } });
    const result = await (await connect(ON, COPILOT, LISTED)).callTool({ name: "find_onedrive_pdf", arguments: { query: "floor plan level 1" } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(FILES);
    // In the body: the API's request log keeps addresses, and these words are file names.
    expect(calls).toEqual([{ method: "POST", path: "/v1/onedrive/search", query: {}, body: { query: "floor plan level 1" } }]);
  });

  it.each([
    ["no grant", problem("onedrive_not_connected", 409, { state: "not_connected" }), ONEDRIVE_NOT_CONNECTED_TEXT],
    ["a grant that ended", problem("onedrive_not_connected", 409, { state: "reconnect" }), ONEDRIVE_RECONNECT_TEXT],
    ["no state at all", problem("onedrive_not_connected", 409), ONEDRIVE_NOT_CONNECTED_TEXT],
  ])("says what is the matter on %s, in our own words", async (_name, reply, sentence) => {
    stubApi({ "POST /v1/onedrive/search": reply });
    const result = await (await connect(ON, COPILOT, LISTED)).callTool({ name: "find_onedrive_pdf", arguments: { query: "plan" } });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toContain(sentence);
    expect(errorText(result)).not.toMatch(/something went wrong/i);
  });

  // The search sits behind the API's write gate like the upload it serves: an account whose plan
  // refuses writes is told about the plan, not about an upload it did not ask for.
  it("a plan refusal on the search names the plan, not an upload", async () => {
    stubApi({ "POST /v1/onedrive/search": problem("subscription_expired", 403) });
    const result = await (await connect(ON, COPILOT, LISTED)).callTool({ name: "find_onedrive_pdf", arguments: { query: "plan" } });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toContain("The Kamai subscription has expired.");
    expect(errorText(result)).not.toContain("cannot be uploaded");
  });

  it("refuses a search of nothing before the API is asked", async () => {
    const calls = stubApi({ "POST /v1/onedrive/search": { body: FILES } });
    const result = await (await connect(ON, COPILOT, LISTED)).callTool({ name: "find_onedrive_pdf", arguments: { query: "" } });
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe("upload_from_onedrive", () => {
  it("sends the id and the project, nothing of an address, and returns the upload", async () => {
    const calls = stubApi({ "POST /v1/onedrive/imports": { status: 201, body: UPLOAD } });
    const result = await (await connect(ON, COPILOT, LISTED)).callTool({ name: "upload_from_onedrive", arguments: { file_name: "Level 1 - Floor Plan.pdf", item_id: "01ABC!7", project_id: "p1" } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(UPLOAD);
    expect(calls).toEqual([{ method: "POST", path: "/v1/onedrive/imports", query: {}, body: { item_id: "01ABC!7", expected_name: "Level 1 - Floor Plan.pdf", project_id: "p1" } }]);
  });

  it("leaves the project out when none was named, and passes already_uploaded through", async () => {
    const calls = stubApi({ "POST /v1/onedrive/imports": { status: 201, body: { ...UPLOAD, already_uploaded: true } } });
    const result = await (await connect(ON, COPILOT, LISTED)).callTool({ name: "upload_from_onedrive", arguments: { file_name: "Level 1 - Floor Plan.pdf", item_id: "01ABC!7" } });
    expect(calls[0]!.body).toEqual({ item_id: "01ABC!7", expected_name: "Level 1 - Floor Plan.pdf" });
    expect((result.structuredContent as { already_uploaded?: boolean }).already_uploaded).toBe(true);
  });

  it.each([{ item_id: "01ABC!7" }, { file_name: "", item_id: "01ABC!7" }, { file_name: "x".repeat(256), item_id: "01ABC!7" }])("refuses an upload with no usable file name before the API is asked: %j", async (args) => {
    const calls = stubApi({ "POST /v1/onedrive/imports": { status: 201, body: UPLOAD } });
    const result = await (await connect(ON, COPILOT, LISTED)).callTool({ name: "upload_from_onedrive", arguments: args });
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it.each(["https://evil.example/f.pdf", "../../me", "a b", "a/b", "", "x".repeat(129)])("refuses %j as an id before the API is asked", async (item_id) => {
    const calls = stubApi({ "POST /v1/onedrive/imports": { status: 201, body: UPLOAD } });
    const result = await (await connect(ON, COPILOT, LISTED)).callTool({ name: "upload_from_onedrive", arguments: { file_name: "Level 1 - Floor Plan.pdf", item_id } });
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it.each([
    ["the same file still copying", problem("busy", 429, { reason: "onedrive_import_in_progress" }), ONEDRIVE_IMPORT_BUSY],
    ["a name that is not this file's", problem("invalid_request", 400, { reason: "onedrive_name_mismatch", detail: "The file name given is not the name of this file in OneDrive. Nothing was uploaded and no pages were used." }), "The file name given is not the name of this file in OneDrive. Nothing was uploaded and no pages were used."],
    ["no grant", problem("onedrive_not_connected", 409, { state: "not_connected" }), ONEDRIVE_NOT_CONNECTED_TEXT],
    ["a grant that ended", problem("onedrive_not_connected", 409, { state: "reconnect" }), ONEDRIVE_RECONNECT_TEXT],
    ["no such file", problem("not_found", 404, { detail: "No such file in this OneDrive" }), ONEDRIVE_NOT_FOUND],
    ["not a PDF", problem("invalid_request", 400, { detail: "Only a PDF file of the person's own OneDrive can be uploaded" }), "Only a PDF file of the person's own OneDrive can be uploaded"],
    ["too large", problem("invalid_request", 400, { detail: "File too large (max 200 MB)" }), "File too large (max 200 MB)"],
    ["OneDrive out of reach", problem("upstream_unavailable", 503, { detail: "internal host name" }), "Kamai is temporarily unavailable. A repeat of the call shortly may succeed."],
  ])("says what is the matter on %s", async (_name, reply, sentence) => {
    stubApi({ "POST /v1/onedrive/imports": reply });
    const result = await (await connect(ON, COPILOT, LISTED)).callTool({ name: "upload_from_onedrive", arguments: { file_name: "Level 1 - Floor Plan.pdf", item_id: "01ABC!7" } });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toContain(sentence);
    expect(errorText(result)).not.toContain("internal host name");
  });

  it("a plan refusal names the upload, as on every other upload route", async () => {
    stubApi({ "POST /v1/onedrive/imports": problem("subscription_expired", 403) });
    const result = await (await connect(ON, COPILOT, LISTED)).callTool({ name: "upload_from_onedrive", arguments: { file_name: "Level 1 - Floor Plan.pdf", item_id: "01ABC!7" } });
    expect(errorText(result)).toContain("The Kamai subscription has expired, so blueprints cannot be uploaded.");
  });

  it("a past-due refusal names the upload and where the card is updated, never the internal-error text", async () => {
    stubApi({ "POST /v1/onedrive/imports": problem("payment_past_due", 403) });
    const result = await (await connect(ON, COPILOT, LISTED)).callTool({ name: "upload_from_onedrive", arguments: { file_name: "Level 1 - Floor Plan.pdf", item_id: "01ABC!7" } });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toContain("The renewal payment of this Kamai account failed, so blueprints cannot be uploaded until it is paid.");
    expect(errorText(result)).toContain("Settings → Subscription → Update card");
    expect(errorText(result)).not.toContain("Something went wrong on the Kamai side");
  });

  it("an API older than the tool answers that the feature is not there", async () => {
    stubApi({});
    const result = await (await connect(ON, COPILOT, LISTED)).callTool({ name: "upload_from_onedrive", arguments: { file_name: "Level 1 - Floor Plan.pdf", item_id: "01ABC!7" } });
    expect(errorText(result)).toContain("not available on the server yet");
  });
});

describe("the sentences", () => {
  it("another route's not_found keeps the sentence about ids, and another busy keeps its own", () => {
    expect(new ApiError("not_found", 404, {}, { route: "locateBlueprint" }).message).toContain("nothing with that id");
    expect(new ApiError("not_found", 404, {}, { route: "importFromOneDrive" }).message).toBe(ONEDRIVE_NOT_FOUND);
    expect(new ApiError("forbidden", 403, {}, { route: "findOneDriveFiles" }).message).toBe(ONEDRIVE_NOT_FOUND);
    expect(new ApiError("busy", 429, {}, { route: "importFromOneDrive" }).message).not.toBe(ONEDRIVE_IMPORT_BUSY);
  });

  it("say where OneDrive is connected and give no order to the model", () => {
    for (const sentence of [ONEDRIVE_NOT_CONNECTED_TEXT, ONEDRIVE_RECONNECT_TEXT, ONEDRIVE_IMPORT_BUSY, ONEDRIVE_NOT_FOUND]) {
      expect(sentence).not.toMatch(/\b(you must|do not|never|always|tell the user|ask the user)\b/i);
    }
    expect(ONEDRIVE_NOT_CONNECTED_TEXT).toContain("sign-in window");
    expect(ONEDRIVE_RECONNECT_TEXT).toContain("has ended");
  });
});
