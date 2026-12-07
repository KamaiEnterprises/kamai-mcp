import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { api, oneDriveFilesSchema, oneDriveUploadSchema } from "./api.ts";
import { looseOutput } from "./loose.ts";
import type { ToolContext } from "./query/context.ts";
import { READONLY, text } from "./tool-kit.ts";

// OneDrive, Copilot host only: the person connected their OneDrive to Kamai once, in the sign-in window.
// The API layer holds that grant and fetches the file; this server only forwards a search and an item id.

// The upload reaches the person's OneDrive through Kamai's API, and the same file is uploaded once.
const UPLOAD = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const READ = { ...READONLY, openWorldHint: true } as const;

export function registerOneDriveTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "find_onedrive_pdf",
    {
      title: "Find a PDF in OneDrive",
      description:
        "Find PDF files in the user's own OneDrive by name, for upload_from_onedrive. Returns at most ten: item_id, " +
        "name, folder, size and the time it was last changed. Only the OneDrive the user connected to Kamai is searched.",
      inputSchema: {
        query: z.string().min(1).max(200).describe("Words of the file's name, as the user said them."),
      },
      outputSchema: looseOutput(oneDriveFilesSchema),
      annotations: READ,
    },
    async ({ query }) => {
      try {
        return text(await api.findOneDriveFiles(ctx.principal, query));
      } catch (err) {
        ctx.fail(err, "find_onedrive_pdf");
      }
    },
  );

  server.registerTool(
    "upload_from_onedrive",
    {
      title: "Upload a PDF from OneDrive",
      // Microsoft 365 Copilot prints this description, whole, and the arguments on the confirm card the person reads
      // before every upload: one sentence for them, and file_name so the card names the file. The API gets it as
      // expected_name and uploads nothing when it is not that item's name.
      description: "Upload this PDF from your OneDrive to Kamai.",
      inputSchema: {
        file_name: z.string().min(1).max(255).describe("The file's name from find_onedrive_pdf, as it is."),
        item_id: z.string().regex(/^[A-Za-z0-9!_-]{1,128}$/).describe("The file's item_id from find_onedrive_pdf, as it is."),
        project_id: z
          .string()
          .optional()
          .describe(
            "The Kamai project to upload into; the Default Project when omitted. The same file sent to the same " +
              "project again within 24 hours comes back with already_uploaded: true and uses no pages; after that, " +
              "or into another project, it is a new upload that uses pages.",
          ),
      },
      outputSchema: looseOutput(oneDriveUploadSchema),
      annotations: UPLOAD,
    },
    async ({ file_name, item_id, project_id }) => {
      try {
        return text(await api.importFromOneDrive(ctx.principal, { item_id, expected_name: file_name, ...(project_id ? { project_id } : {}) }));
      } catch (err) {
        ctx.fail(err, "upload_from_onedrive");
      }
    },
  );
}
