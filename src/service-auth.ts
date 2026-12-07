import { API_BASE_URL } from "./config.ts";

const IDENTITY_URL = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";
const RENEW_BEFORE_MS = 5 * 60_000;

export type IdTokenSource = (audience: string) => Promise<string>;

export const metadataIdToken: IdTokenSource = async (audience) => {
  const url = `${IDENTITY_URL}?audience=${encodeURIComponent(audience)}&format=full`;
  const response = await fetch(url, { headers: { "Metadata-Flavor": "Google" }, signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`metadata identity answered ${response.status}`);
  const token = (await response.text()).trim();
  if (!token) throw new Error("metadata identity answered empty");
  return token;
};

let source: IdTokenSource = metadataIdToken;
const cache = new Map<string, { token: string; renewAt: number }>();

export function setIdTokenSource(next: IdTokenSource = metadataIdToken): void {
  source = next;
  cache.clear();
}

function expiresAtMs(token: string): number | undefined {
  try {
    const exp = (JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: unknown }).exp;
    return typeof exp === "number" ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** A Google-signed ID token of this service's runtime account, for the API layer's X-Kamai-Service-Auth. */
export async function serviceIdToken(audience: string = API_BASE_URL, now: number = Date.now()): Promise<string> {
  const hit = cache.get(audience);
  if (hit && now < hit.renewAt) return hit.token;
  const token = await source(audience);
  const exp = expiresAtMs(token);
  if (exp !== undefined) cache.set(audience, { token, renewAt: exp - RENEW_BEFORE_MS });
  return token;
}
