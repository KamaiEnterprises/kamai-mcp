import { describe, expect, it } from "vitest";

import { failureReason } from "./failure.ts";
import { instructionsIn } from "../../testing/model-instruction.ts";

describe("the upload widget's failure line ", () => {
  it("says the API layer's own refusal sentence, which the API layer already filtered for this reader", () => {
    const message = "This file has 12 pages, but only 10 of your 100 trial pages are left.";
    expect(failureReason({ error_code: "page_quota_exceeded", error_message: message })).toBe(message);
  });

  it.each(["page_quota_exceeded", "org_page_quota_exceeded", "plan_quota_exceeded"])(
    "%s without a message: a quota line that sells nothing, not «try again»",
    (code) => {
      const text = failureReason({ error_code: code, error_message: null });
      expect(text).toBe("This blueprint was not processed: the account's page quota is used up.");
      expect(text).not.toMatch(/upgrade|plan|try/i);
      expect(instructionsIn(text)).toEqual([]);
    },
  );

  it.each(["pdf_unreadable", "quota_check_failed", "plan_quota_check_failed"])("%s keeps today's line", (code) => {
    expect(failureReason({ error_code: code, error_message: null })).toBe(
      "Processing failed. Try uploading this blueprint again.",
    );
  });
});
