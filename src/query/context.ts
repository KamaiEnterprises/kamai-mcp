import type { Principal } from "../auth.ts";

/** What a tool module needs from buildServer: who is calling, which tool set is on, and
 * the one way a failed call is reported. */
export interface ToolContext {
  principal: Principal;
  queryTools: boolean;
  /** KAMAI_INTEGRITY_TOOLS: doors and windows own their pieces (data-integrity phase 1). */
  integrityTools: boolean;
  printedTables: boolean;
  rotation: boolean;
  /** clientFamily of the caller's User-Agent; unset = unknown. */
  family?: string;
  /** ingest_blueprint_from_chat is registered: the chat itself can carry a PDF to Kamai. */
  chatAttachments?: boolean;
  fail: (err: unknown, tool: string) => never;
  /** See ErrorContext.refused. */
  refused?: (code: string, tool: string) => void;
}
