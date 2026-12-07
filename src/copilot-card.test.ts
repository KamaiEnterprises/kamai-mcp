import { InMemoryTransport } from "@modelcontextprotocol/client";
import { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";

import { COPILOT_USER_AGENT, clientFamily } from "./config.ts";
import { RESULT_LINK } from "./query/descriptions.ts";
import { buildServer } from "./server.ts";

async function tools(userAgent: string | undefined) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" }, { capabilities: {} });
  const server = buildServer({ uid: "test", token: "test" }, { userAgent }, { queryTools: true, markups: true, rotation: true, hostProbe: false });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return (await client.listTools()).tools;
}

describe("copilot client family", () => {
  it("matches Copilot's exact User-Agent only", () => {
    expect(clientFamily(COPILOT_USER_AGENT)).toBe("copilot");
    expect(clientFamily(COPILOT_USER_AGENT.replace("Edg/91.0.864.59", "Edg/91.0.864.58"))).toBe("other");
    expect(clientFamily(`${COPILOT_USER_AGENT} extra`)).toBe("other");
    expect(clientFamily(COPILOT_USER_AGENT.toLowerCase())).toBe("other");
    expect(clientFamily("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0")).toBe("other");
  });
});

describe("action-tool descriptions on Copilot's confirm card", () => {
  it("drop RESULT_LINK for Copilot and keep every tool and its lead text", async () => {
    const copilot = await tools(COPILOT_USER_AGENT);
    const other = await tools("python-httpx/0.28.1");
    expect(copilot.map((t) => t.name)).toEqual(other.map((t) => t.name));
    for (const t of copilot) expect(t.description ?? "", t.name).not.toContain(RESULT_LINK);
    expect(copilot.find((t) => t.name === "create_project")?.description).toBe(
      "Create a new Kamai project to hold blueprints. Use this when the user wants a new project for their drawings.",
    );
    const stripped = other.filter((t) => t.description?.includes(RESULT_LINK)).map((t) => t.name);
    expect(stripped.length).toBeGreaterThanOrEqual(10);
    for (const name of stripped) {
      const before = other.find((t) => t.name === name)!.description!;
      expect(copilot.find((t) => t.name === name)!.description, name).toBe(before.split(RESULT_LINK).join("").trimEnd());
    }
  });

  it("keeps tools/list unchanged for every other host", async () => {
    const baseline = JSON.stringify(await tools("python-httpx/0.28.1"));
    for (const ua of [undefined, "Claude-User", "Cursor/1.7.0 (darwin arm64)", `${COPILOT_USER_AGENT} extra`]) {
      expect(JSON.stringify(await tools(ua)), String(ua)).toBe(baseline);
    }
    const claude = await tools("Claude-User");
    expect(claude.find((t) => t.name === "create_project")?.description).toContain(RESULT_LINK);
    const chatgpt = await tools("openai-mcp/1.0.0");
    expect(chatgpt.find((t) => t.name === "create_project")?.description).toContain(RESULT_LINK);
  });
});

describe("view_upload description", () => {
  it("says the result is the panel's starting state, not the project's contents", async () => {
    for (const ua of [COPILOT_USER_AGENT, "Claude-User"]) {
      const d = (await tools(ua)).find((t) => t.name === "view_upload")?.description ?? "";
      expect(d, ua).toMatch(/starting state, not the project's contents/);
    }
  });
});
