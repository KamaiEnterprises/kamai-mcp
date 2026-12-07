import type { JobSummary } from "./types";

const QUOTA_CODES = new Set(["page_quota_exceeded", "org_page_quota_exceeded", "plan_quota_exceeded"]);

// The API layer writes the refusal sentence and filters it for the reader's commerce, so the widget adds none of its own.
export function failureReason(job: Pick<JobSummary, "error_code" | "error_message">): string {
  if (job.error_message) return job.error_message;
  return QUOTA_CODES.has(job.error_code ?? "")
    ? "This blueprint was not processed: the account's page quota is used up."
    : "Processing failed. Try uploading this blueprint again.";
}
