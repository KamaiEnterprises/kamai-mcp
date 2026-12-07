import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetForTests, clean, noteInitialize } from "./client-version.ts";

describe("client_version_seen", () => {
  let lines: string[];
  beforeEach(() => {
    _resetForTests();
    lines = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    });
  });
  afterEach(() => vi.restoreAllMocks());

  const events = () => lines.map((l) => JSON.parse(l)).filter((e) => e.event_name === "client_version_seen");

  it("logs the client, its version and the protocol once per hour", () => {
    const params = { protocolVersion: "2025-06-18", clientInfo: { name: "codex-mcp-client", version: "0.162.0-alpha.17.2" } };
    expect(noteInitialize("u1", params, 0)).toBe(true);
    expect(noteInitialize("u1", params, 3_599_999)).toBe(false);
    expect(noteInitialize("u1", params, 3_600_000)).toBe(true);
    expect(events()).toHaveLength(2);
    expect(events()[0].event_data).toEqual({
      surface: "mcp", uid: "u1", client: "codex-mcp-client", version: "0.162.0-alpha.17.2", protocol: "2025-06-18",
    });
  });

  it("marks values outside the allowed shape invalid and missing ones absent", () => {
    noteInitialize("u1", { clientInfo: { name: "x\n{\"inject\":1}", version: "a".repeat(65) } }, 0);
    expect(events()[0].event_data).toMatchObject({ client: "invalid", version: "invalid", protocol: null });
    noteInitialize("u2", undefined, 0);
    expect(events()[1].event_data).toMatchObject({ client: "none", version: null });
  });

  it("logs at most five distinct versions per uid an hour", () => {
    for (let i = 0; i < 100; i++) noteInitialize("u1", { clientInfo: { name: "c", version: `1.0.${i}` } }, 10);
    expect(events()).toHaveLength(5);
    noteInitialize("u2", { clientInfo: { name: "c", version: "1.0.0" } }, 10);
    noteInitialize("u1", { clientInfo: { name: "c", version: "2.0.0" } }, 3_600_010);
    expect(events()).toHaveLength(7);
  });

  it("clean keeps short plain names", () => {
    expect(clean("claude-ai 0.1.0")).toBe("claude-ai 0.1.0");
    expect(clean("  ")).toBeNull();
    expect(clean(42)).toBeNull();
  });
});
