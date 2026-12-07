import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { api } from "./api.ts";
import { looseOutput } from "./loose.ts";
import type { ToolContext } from "./query/context.ts";
import { PROJECT_ID_PARAM } from "./query/descriptions.ts";
import { READONLY, text } from "./tool-kit.ts";

// Host view commands (contract v1): change what the user's open Kamai panel shows. View only:
// The API layer sends the command to the panel this connector opened, and nothing is saved.

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

export const viewCommandOutput = z.object({ queued: z.boolean() });

export function registerViewCommandTool(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "kamai_view",
    {
      title: "Show in the open Kamai panel",
      description:
        "Change what the Kamai panel open in this chat shows: open a project or a sheet, highlight elements by id, zoom " +
        "to elements or to a box, clear the highlight, or fit the whole sheet. Use this when the user asks to see something in that panel. Needs a Kamai panel opened with open_kamai " +
        "in this chat; with Kamai open in two chats, the most recently opened panel gets it. View only: nothing is saved, " +
        "and a reload clears highlights. bbox is in the sheet's own units, the same as element geometry. The result " +
        "`queued: true` means Kamai sent the change to the panel, not that the user saw it: never say a highlight or zoom " +
        "was applied or shown.",
      inputSchema: {
        command: z.enum(["open_project", "open_sheet", "highlight", "clear_highlight", "zoom_to", "fit_sheet"]),
        project_id: id.optional().describe(PROJECT_ID_PARAM),
        blueprint_id: id.optional().describe("The sheet; required for open_sheet, highlight and zoom_to."),
        element_ids: z.array(id).min(1).max(500).optional().describe("For highlight, or zoom_to instead of bbox."),
        bbox: z.array(z.number()).length(4).optional().describe("For zoom_to instead of element_ids: [x0, y0, x1, y1]."),
        mode: z.enum(["replace", "add"]).optional().describe("highlight only: replace (default) or add to the current highlight."),
      },
      outputSchema: looseOutput(viewCommandOutput),
      annotations: READONLY,
    },
    async (args) => {
      try {
        return text(await api.postViewCommand(ctx.principal, args));
      } catch (err) {
        ctx.fail(err, "kamai_view");
      }
    },
  );
}
