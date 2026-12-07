import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, integrityError, ONEDRIVE_IMPORT_BUSY } from "./api.ts";
import { connect, errorText, stubApi } from "./testing/harness.ts";

// The API layer runs one chat-attachment import per instance and refuses the next one
// 429 busy with reason chat_import_in_progress. That refusal is about an upload, not about queries.
const BUSY_BODY = {
  type: "https://kamai.io/problems/busy",
  title: "Too many queries in flight",
  status: 429,
  code: "busy",
  detail: "Another attachment is being imported right now. Try again in a few seconds.",
  reason: "chat_import_in_progress",
};
const ATTACHMENT = { download_url: "https://files.oaiusercontent.com/f.pdf", file_id: "file-1", file_name: "a.pdf" };
// Our sentence, not the API layer's detail above.
const IMPORT_BUSY = "Another attachment is being imported right now. A repeat of the call in a few seconds may succeed.";
const QUERIES_BUSY = "Kamai is still running this account's other queries. Once they finish, one repeat of the call may succeed.";

afterEach(() => vi.unstubAllGlobals());

describe("a chat-attachment import refused busy", () => {
  it("tells the model another attachment is being imported", async () => {
    stubApi({ "POST /v1/imports/chat-attachment": { status: 429, body: BUSY_BODY } });
    const result = await (await connect({}, { chatgpt: true })).callTool({
      name: "ingest_blueprint_from_chat",
      arguments: { blueprint_file: ATTACHMENT },
    });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toContain(IMPORT_BUSY);
    expect(errorText(result)).not.toContain("queries");
  });

  it("a top-level reason beats details.reason", async () => {
    stubApi({
      "POST /v1/imports/chat-attachment": {
        status: 429,
        body: { ...BUSY_BODY, details: { reason: "onedrive_import_in_progress" } },
      },
    });
    const result = await (await connect({}, { chatgpt: true })).callTool({
      name: "ingest_blueprint_from_chat",
      arguments: { blueprint_file: ATTACHMENT },
    });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toContain(IMPORT_BUSY);
    expect(errorText(result)).not.toContain(ONEDRIVE_IMPORT_BUSY);
  });

  it("keeps the queries sentence for every other busy", async () => {
    stubApi({ "POST /v1/imports/chat-attachment": { status: 429, body: { ...BUSY_BODY, reason: undefined } } });
    const result = await (await connect({}, { chatgpt: true })).callTool({
      name: "ingest_blueprint_from_chat",
      arguments: { blueprint_file: ATTACHMENT },
    });
    expect(errorText(result)).toContain(QUERIES_BUSY);
    expect(new ApiError("busy", 429, {}, { route: "querySelect" }).message).toBe(QUERIES_BUSY);
    expect(new ApiError("busy", 429, {}, { route: "querySelect", reason: "other" }).message).toBe(QUERIES_BUSY);
  });

  it("keeps the sentence when the integrity tools re-read the refusal", () => {
    const err = new ApiError("busy", 429, {}, {
      route: "importChatAttachment",
      reason: "chat_import_in_progress",
      integrity: { code: "busy", detail: BUSY_BODY.detail, details: { reason: "chat_import_in_progress" } },
    });
    expect(integrityError(err).message).toBe(IMPORT_BUSY);
  });
});
