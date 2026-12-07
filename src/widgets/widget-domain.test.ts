import { afterEach, describe, expect, it, vi } from "vitest";

import { COPILOT_USER_AGENT } from "../config.ts";
import type { HostHints } from "../server.ts";
import { connect } from "../testing/harness.ts";
import { resourceMeta, WIDGET_NAMES, widgetUri } from "./index.ts";

const GCS = "https://storage.googleapis.com";

type Meta = { ui?: Record<string, unknown> } & Record<string, unknown>;

const CHATGPT: HostHints = { chatgpt: true, userAgent: "openai-mcp/1.0.0" };
const OTHERS: Array<[string, HostHints]> = [
  ["claude", { userAgent: "Claude-User" }],
  ["copilot", { userAgent: COPILOT_USER_AGENT }],
  ["unknown", {}],
];

async function metas(host: HostHints) {
  const client = await connect({ hostProbe: true, queryTools: true }, host);
  const listed = (await client.listResources()).resources;
  const read = await Promise.all(WIDGET_NAMES.map((name) => client.readResource({ uri: widgetUri(name) })));
  const legacy = await client.readResource({ uri: "ui://kamai/blueprint@v10.html" });
  return [
    ...listed.map((r) => r._meta as Meta),
    ...read.map((r) => r.contents[0]?._meta as Meta),
    legacy.contents[0]?._meta as Meta,
  ];
}

describe("widget domain", () => {
  it("ChatGPT gets ui.domain and openai/widgetDomain = the app origin on every widget resource", async () => {
    const all = await metas(CHATGPT);
    expect(all).toHaveLength(WIDGET_NAMES.length * 2 + 1);
    for (const meta of all) {
      expect(meta.ui?.domain).toBe("https://app.kamai.io");
      expect(meta["openai/widgetDomain"]).toBe("https://app.kamai.io");
    }
  });

  it.each(OTHERS)("%s gets no domain key and the resource meta it had before", async (_family, host) => {
    const all = await metas(host);
    expect(all).toHaveLength(WIDGET_NAMES.length * 2 + 1);
    for (const meta of all) {
      expect(meta.ui).not.toHaveProperty("domain");
      expect(meta).not.toHaveProperty("openai/widgetDomain");
    }
    const read = await (await connect({}, host)).readResource({ uri: widgetUri("upload") });
    expect(read.contents[0]?._meta).toEqual({
      ui: { prefersBorder: true, csp: { connectDomains: [GCS], resourceDomains: [GCS] } },
      "openai/widgetCSP": { connect_domains: [GCS], resource_domains: [GCS] },
    });
  });

  it("ChatGPT's meta differs from the default only by the two domain keys", () => {
    for (const name of WIDGET_NAMES) {
      const base = resourceMeta(name) as Meta;
      const { "openai/widgetDomain": domain, ui, ...rest } = resourceMeta(name, true) as Meta;
      const { domain: uiDomain, ...uiRest } = ui ?? {};
      expect([domain, uiDomain]).toEqual(["https://app.kamai.io", "https://app.kamai.io"]);
      expect({ ...rest, ui: uiRest }).toEqual(base);
    }
  });
});

describe("widget domain from KAMAI_APP_ORIGINS", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("is the first configured app origin when the env is set", async () => {
    vi.resetModules();
    vi.stubEnv("KAMAI_APP_ORIGINS", "https://lane.example.com/, https://app.kamai.io");
    const widgets = await import("./index.ts");
    expect(widgets.APP_DOMAIN).toBe("https://lane.example.com");
    const meta = widgets.resourceMeta("blueprint", true) as Meta;
    expect(meta.ui?.domain).toBe("https://lane.example.com");
    expect(meta["openai/widgetDomain"]).toBe("https://lane.example.com");
    expect(widgets.resourceMeta("blueprint")).not.toHaveProperty("openai/widgetDomain");
  });

  it("is https://app.kamai.io when the env is unset", async () => {
    vi.resetModules();
    vi.stubEnv("KAMAI_APP_ORIGINS", "");
    expect((await import("./index.ts")).APP_DOMAIN).toBe("https://app.kamai.io");
  });
});
