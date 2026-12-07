import { createHash } from "node:crypto";

import { CLIENT_CAPABILITIES_META_KEY, inputRequired, inputResponse } from "@modelcontextprotocol/server";
import type { ClientCapabilities, McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";

import { ApiError, api, reprocessQuoteSchema, reprocessRunSchema } from "./api.ts";
import type { ProjectDetail } from "./api.ts";
import { looseOutput } from "./loose.ts";
import type { ToolContext } from "./query/context.ts";
import { BadArgument } from "./elements.ts";
import { PROJECT_ID_PARAM, RESULT_LINK } from "./query/descriptions.ts";
import { serviceIdToken } from "./service-auth.ts";
import { text } from "./tool-kit.ts";

// Re-process. Pass-through: the API layer holds the quoted selection, binds one
// run to one quote and charges. The model carries the confirm_token and the quote's selection, never a price.

export const MAX_REPROCESS_SHEETS = 50;

// Writes one token record on the server and nothing the user sees; a repeat makes a new quote.
const QUOTE_HINTS = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const RUN_HINTS = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;

// The Re-process dialog's own sentence in the web app.
export const KEEPS_USER_DRAWN = "Everything you added yourself stays.";

// One token runs once (token_used), so its hash is a stable request_id: a retry of the same call is the same pair and is
// answered with the first result, never charged twice. Fits the API layer's ^[A-Za-z0-9_-]{1,128}$.
export function requestIdFor(confirmToken: string): string {
  return createHash("sha256").update(`kamai-mcp:reprocess:${confirmToken}`).digest("base64url");
}

export function registerReprocessTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "quote_reprocess",
    {
      title: "Quote a Re-process",
      description:
        "Step 1 of 2 of a Re-process: Kamai analyses sheets it already analysed again, with its latest version. Use this " +
        "when the user asks Kamai to analyse sheets again. This call " +
        "runs nothing and charges nothing; it says what would run and what it would cost, and returns a `confirm_token` " +
        "that holds for 10 minutes (`expires_at`). Before reprocess_sheets, tell the user, in your own reply: the sheets in " +
        "`would_accept`, by its name in `sheet_names` and with its id; each sheet in `would_reject` with its `reason`; that `would_charge` pages come off their " +
        "plan, which has `pages_left` left; each sheet in `free` with the quote's `free_reason`; and the app's own sentence about the sheet's contents: \"" + KEEPS_USER_DRAWN +
        "\" Then ask whether to run it, and wait for the user's answer. Do not ask about floor plans: `treat_as_plan` is only " +
        "for a sheet the user, unasked, chose to analyse as a plan or not as one. Without it, a sheet keeps its earlier " +
        "choice, or runs as a floor plan when it was one before (the quote's `floor_plan_by_default`). " +
        `At most ${MAX_REPROCESS_SHEETS} sheets per quote.`,
      inputSchema: {
        project_id: z.string().min(1).describe(PROJECT_ID_PARAM),
        blueprint_ids: z.array(z.string().min(1)).min(1).max(MAX_REPROCESS_SHEETS).describe("The sheets to analyse again."),
        treat_as_plan: z
          .record(z.string(), z.boolean())
          .optional()
          .describe("Sheet id → true to analyse it as a floor plan; only for sheets the user chose that way."),
      },
      outputSchema: looseOutput(reprocessQuoteSchema),
      annotations: QUOTE_HINTS,
    },
    async ({ project_id, blueprint_ids, treat_as_plan }) => {
      try {
        const quote = await api.quoteReprocess(ctx.principal, project_id, {
          blueprint_ids, ...(treat_as_plan ? { treat_as_plan } : {}),
        });
        if (!quote.selection) return text(quote);
        const project = await api.getProject(ctx.principal, project_id);
        return text({ ...quote, project_name: project.name, sheet_names: namesOf(project, quote.selection.blueprint_ids) });
      } catch (err) {
        ctx.fail(err, "quote_reprocess");
      }
    },
  );

  server.registerTool(
    "reprocess_sheets",
    {
      title: "Run a Re-process",
      description:
        "Step 2 of 2 of a Re-process: runs exactly the sheets of one quote_reprocess, once. Call it only after the user " +
        "said yes to that quote in their own reply, never in the same turn as the quote. Each accepted sheet uses one " +
        "page of the user's plan, charged when this call is accepted, also for a sheet that was paid before; there is no " +
        "refund if the analysis then fails. A repeat of this same call charges nothing more and returns the first " +
        "result. A sheet in the quote's `free` runs as a free retry and charges nothing. Copy `blueprint_ids`, " +
        "`pages_charged` and, when present, `free` (as `free_blueprint_ids`) from that quote's `selection`, and `project_name` and " +
        "`sheet_names` from the quote, all unchanged: they are what the user approves. Kamai refuses a run whose sheets " +
        "differ from the quote, or whose names are not the project's and sheets' current names. Each accepted sheet runs " +
        "as its own job; list_jobs lists the newest first. " + RESULT_LINK,
      inputSchema: {
        project_id: z.string().min(1).describe(PROJECT_ID_PARAM),
        project_name: z.string().max(500).describe("The quote's project_name."),
        sheet_names: z.array(z.string().max(500)).min(1).max(MAX_REPROCESS_SHEETS)
          .describe("The quote's sheet_names, in the order of blueprint_ids."),
        pages_charged: z.number().int().min(0).max(MAX_REPROCESS_SHEETS)
          .describe("The quote's selection.pages_charged: the pages this run charges."),
        free_blueprint_ids: z.array(z.string().min(1)).max(MAX_REPROCESS_SHEETS).optional()
          .describe("The quote's selection.free, when it has one: the sheets that run as a free retry."),
        blueprint_ids: z.array(z.string().min(1)).min(1).max(MAX_REPROCESS_SHEETS)
          .describe("The quote's selection.blueprint_ids: the sheets that run."),
        confirm_token: z.string().min(1).max(1024).describe("The confirm_token of the quote the user agreed to."),
      },
      outputSchema: looseOutput(reprocessRunSchema.omit({ job_id: true })),
      annotations: RUN_HINTS,
    },
    async ({ project_id, confirm_token, blueprint_ids, pages_charged, free_blueprint_ids, project_name, sheet_names }, extra) => {
      try {
        const free = free_blueprint_ids ?? [];
        checkApproved(blueprint_ids, pages_charged, free);
        const project = await api.getProject(ctx.principal, project_id);
        checkNames(project, blueprint_ids, project_name, sheet_names);
        const send = () => api.runReprocess(ctx.principal, project_id, {
          confirm_token, request_id: requestIdFor(confirm_token), blueprint_ids, pages_charged, free,
        });
        let started = await send().catch(pendingOr);
        if (isPending(started)) {
          const tokenId = started.tokenId;
          if (!tokenId || !formElicitation(server, extra)) return pending(started.url);
          const state = `${project_id}:${tokenId}:${argsDigest([project_id, project_name, sheet_names, pages_charged, free, blueprint_ids, confirm_token])}`;
          const answer = inputResponse(extra.mcpReq.inputResponses, CONFIRM_KEY);
          if (answer.kind !== "elicit" || extra.mcpReq.requestState<string>() !== state) {
            return inputRequired({
              inputRequests: {
                [CONFIRM_KEY]: inputRequired.elicit({
                  message: chargeMessage(project.name, namesOf(project, blueprint_ids), blueprint_ids, pages_charged, free.length),
                  requestedSchema: { type: "object", properties: {} },
                }),
              },
              requestState: state,
            });
          }
          if (answer.action !== "accept") return notRun(answer.action === "decline" ? DECLINED : CLOSED);
          try {
            await api.confirmReprocess(ctx.principal, project_id, tokenId, await serviceIdToken());
          } catch (err) {
            // token_used: the token already ran, and the run below answers its first result.
            if (!(err instanceof ApiError && err.code === "token_used")) {
              return notRun(err instanceof ApiError && err.code === "token_expired" ? EXPIRED : CONFIRM_FAILED);
            }
          }
          started = await send().catch(pendingOr);
          if (isPending(started)) return pending(started.url);
        }
        // job_id is the run's job-tree root, which get_job and list_jobs never show (QA walk 35, item 8)
        const { job_id: _root, ...run } = started;
        const refs = run.reference_ids as Record<string, unknown> | undefined;
        if (refs && typeof refs === "object") {
          const { job_id: _rootRef, ...kept } = refs;
          return text({ ...run, reference_ids: kept });
        }
        return text(run);
      } catch (err) {
        ctx.fail(err, "reprocess_sheets");
      }
    },
  );
}

const CONFIRM_KEY = "confirm_charge";
const DECLINED = "Not run: the user declined this charge. Nothing was charged.";
const CLOSED = "Not run: the confirmation of this charge was closed without an answer. Nothing was charged.";
const EXPIRED = "Not run: this quote expired before the charge was confirmed. Nothing was charged.";
const CONFIRM_FAILED = "Not run: Kamai did not record the confirmation of this charge. Nothing was charged.";

type Pending = { pending: true; url?: string | null; tokenId?: string };
const isPending = (value: unknown): value is Pending => (value as Pending | undefined)?.pending === true;

function pendingOr(err: unknown): Pending {
  if (!(err instanceof ApiError && err.code === "confirm_pending")) throw err;
  const id = err.details.token_id;
  return { pending: true, url: err.details.confirm_url, tokenId: id && JTI.test(id) ? id : undefined };
}

// Unsigned on purpose: no new secret, and a client can answer for the person anyway; it only ties the answer to the call shown.
const argsDigest = (args: unknown[]) => createHash("sha256").update(JSON.stringify(args)).digest("base64url").slice(0, 22);

const notRun = (sentence: string) => ({ content: [{ type: "text" as const, text: sentence }], isError: true });

function pending(raw: string | null | undefined) {
  const url = confirmUrl(raw);
  return {
    content: [{
      type: "text" as const,
      text: url
        ? `Not run: this charge needs confirmation in Kamai: ${url}. Nothing was charged.`
        : "Not run: this charge needs confirmation in Kamai. Nothing was charged.",
    }],
    structuredContent: { charged: 0, confirm_url: url },
    isError: true,
  };
}

function confirmUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const t = url.searchParams.get("t") ?? "";
    return url.protocol === "https:" && !url.username && !url.password && url.pathname === "/confirm-charge" && JTI.test(t)
      ? `${url.origin}/confirm-charge?t=${t}`
      : null;
  } catch {
    return null;
  }
}

const JTI = /^[A-Za-z0-9_-]{1,64}$/;

// The SDK's own gate: the request's envelope on 2026-07-28, the initialize state on a 2025 connection (none when stateless).
function formElicitation(server: McpServer, extra: ServerContext): boolean {
  const envelope = extra.mcpReq.envelope as Record<string, unknown> | undefined;
  const declared = (envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? server.server.getClientCapabilities()) as ClientCapabilities | undefined;
  const elicitation = declared?.elicitation as { form?: unknown; url?: unknown } | undefined;
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}

const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function chargeMessage(projectName: string, names: readonly string[], ids: readonly string[], pages: number, free: number): string {
  const sheets = ids.map((id, i) => names[i] || id).join(", ");
  return [
    `Re-process ${counted(ids.length, "sheet", "sheets")} in the Kamai project "${projectName}": ${sheets}.`,
    `${counted(pages, "page comes", "pages come")} off the plan${free ? `; ${counted(free, "sheet runs", "sheets run")} as a free retry, not charged` : ""}.`,
    "There is no refund if the analysis then fails.",
    KEEPS_USER_DRAWN,
  ].join(" ");
}

// The API layer compares the echoed ids as a set and binds a token to n + len(free) == len(ids): one page per sheet, or a free retry
// ; this repeats that rule so the host prompt's ids and pages match the charge.
export function checkApproved(blueprintIds: readonly string[], pagesCharged: number, freeIds: readonly string[] = []): void {
  if (new Set(blueprintIds).size !== blueprintIds.length) {
    throw new BadArgument("blueprint_ids names a sheet twice, so this call ran nothing and charged nothing. The quote's selection.blueprint_ids lists each sheet once.");
  }
  const ids = new Set(blueprintIds);
  if (new Set(freeIds).size !== freeIds.length || freeIds.some((id) => !ids.has(id))) {
    throw new BadArgument("free_blueprint_ids must be sheets of blueprint_ids, each once, so this call ran nothing and charged nothing. It is the quote's selection.free.");
  }
  if (pagesCharged + freeIds.length !== blueprintIds.length) {
    throw new BadArgument(
      `pages_charged is ${pagesCharged} with ${freeIds.length} free sheets, but blueprint_ids has ${blueprintIds.length} sheets, and each sheet is one page or a free retry, ` +
      "so this call ran nothing and charged nothing. All three come from the quote's selection.",
    );
  }
}

// 1.7 % of prod sheet names carry double or edge spaces, NFD, control or direction marks, which a
// model may change while copying; two names equal after this look the same to a person.
export function sameName(name: string): string {
  return name.normalize("NFC").replace(/\s+/gu, " ").replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/\s+/gu, " ").trim();
}

// A sheet with no name is "" on both sides; ids, not names, tell two sheets of one name apart.
export function namesOf(project: ProjectDetail, blueprintIds: readonly string[]): string[] {
  const byId = new Map(project.blueprints.map((b) => [b.id, b.name ?? ""]));
  return blueprintIds.map((id) => byId.get(id) ?? "");
}

// The names the host prompt shows are compared with the server's own record, read at run time, so a name cannot
// say one sheet while the id runs another.
export function checkNames(project: ProjectDetail, blueprintIds: readonly string[], projectName: string, sheetNames: readonly string[]): void {
  const requote = "so this call ran nothing and charged nothing. A new quote_reprocess gives the current names.";
  if (sheetNames.length !== blueprintIds.length) {
    throw new BadArgument(`sheet_names has ${sheetNames.length} names for ${blueprintIds.length} sheets, ${requote}`);
  }
  if (sameName(projectName) !== sameName(project.name)) {
    throw new BadArgument(`The project is named "${project.name}" in Kamai, not "${projectName}", ${requote}`);
  }
  const known = new Map(project.blueprints.map((b) => [b.id, b.name ?? ""]));
  blueprintIds.forEach((id, i) => {
    const current = known.get(id);
    if (current === undefined) throw new BadArgument(`Sheet ${id} is not in this project, ${requote}`);
    if (sameName(current) !== sameName(sheetNames[i]!)) throw new BadArgument(`Sheet ${id} is named "${current}" in Kamai, not "${sheetNames[i]}", ${requote}`);
  });
}
