import { createRemoteJWKSet, decodeJwt, errors, jwtVerify } from "jose";
import type { JWTPayload } from "jose";
import type { NextFunction, Request, Response } from "express";

import {
  ACCEPTED_AUDIENCES,
  AUTH_ISSUER,
  AUTH_JWKS_URI,
  CLOCK_SKEW_SECONDS,
  MCP_PATH,
  PUBLIC_URL,
  RESOURCE_URL,
} from "./config.ts";
import { EntraRefused, entraEnabled, entraPrincipal, isEntraToken, keepRefusal, plausibleEntraToken, refusalRetryAfter, releaseRefusal, reserveRefusal } from "./entra.ts";
import { claimedEmail, logEvent, once, spend } from "./log.ts";
import type { LogUser } from "./log.ts";

export interface Principal {
  uid: string;
  email?: string;
  token: string;
  // The OAuth client the token was issued to.
  clientId?: string;
  // A Microsoft account that reached us through Copilot's Entra SSO with no Kamai binding: it may list tools, and every
  // call answers with the connect link.
  entraUnlinked?: true;
}

// The anonymous discovery server's principal: no token, so the API client refuses before any request.
export const ANONYMOUS: Principal = Object.freeze({ uid: "", token: "" });

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      principal?: Principal;
    }
  }
}

const jwks = createRemoteJWKSet(new URL(AUTH_JWKS_URI));

class NoSubject extends Error {
  constructor(readonly payload: JWTPayload) {
    super("token has no subject");
  }
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

const verifiedUser = (p: JWTPayload): LogUser => ({ id: text(p.sub), email: text(p.email) });

export interface Rejection {
  reason: string;
  client_id?: string;
  user?: LogUser;
}

// jose checks exp and the other claims only after the signature verified, so those failures carry genuine claims
// (an expired token names its user); any other failure's claims are whatever the caller wrote.
export function rejectionOf(err: unknown, token: string): Rejection {
  const verified = err instanceof errors.JWTExpired || err instanceof errors.JWTClaimValidationFailed || err instanceof NoSubject;
  if (verified) {
    const reason = err instanceof errors.JWTExpired ? "expired" : err instanceof NoSubject ? "no_subject" : `claim_${err.claim}`;
    return { reason, client_id: text(err.payload.client_id), user: verifiedUser(err.payload) };
  }
  const code = err instanceof errors.JOSEError ? err.code.replace(/^ERR_/, "").toLowerCase() : "rejected";
  try {
    return { reason: code, user: claimedEmail(decodeJwt(token).email) };
  } catch {
    return { reason: code };
  }
}

// A caller without a verified user can rotate its user agent or claimed address at will.
const ANONYMOUS_PER_HOUR = 60;

function noteRejection(req: Request, rejection: Rejection): void {
  const userAgent = String(req.headers["user-agent"] ?? "").slice(0, 120);
  const who = rejection.user?.id ?? rejection.user?.email_claimed ?? userAgent;
  if (!once(`401|${rejection.reason}|${rejection.client_id ?? ""}|${who}`)) return;
  if (!rejection.user?.id) {
    const budget = spend("mcp_auth_rejected_anonymous", ANONYMOUS_PER_HOUR);
    if (budget.closed) {
      logEvent("mcp_auth_rejected_suppressed", { phase: "window_closed", limit: ANONYMOUS_PER_HOUR, ...budget.closed }, undefined, "WARNING");
    }
    if (budget.capReached) {
      logEvent("mcp_auth_rejected_suppressed", { phase: "cap_reached", limit: ANONYMOUS_PER_HOUR }, undefined, "WARNING");
    }
    if (!budget.allow) return;
  }
  logEvent(
    "mcp_auth_rejected",
    { reason: rejection.reason, client_id: rejection.client_id ?? null, user_agent: userAgent, path: req.path === MCP_PATH ? MCP_PATH : "/" },
    rejection.user,
  );
}

export async function verifyAccessToken(token: string): Promise<Principal> {
  const { payload } = await jwtVerify(token, jwks, {
    issuer: AUTH_ISSUER,
    audience: ACCEPTED_AUDIENCES,
    algorithms: ["RS256"],
    clockTolerance: CLOCK_SKEW_SECONDS,
  });
  return principalOf(payload, token);
}

export function principalOf(payload: JWTPayload, token: string): Principal {
  const uid = typeof payload.sub === "string" ? payload.sub : "";
  if (!uid) throw new NoSubject(payload);
  const email = typeof payload.email === "string" ? payload.email : undefined;
  const clientId = typeof payload.client_id === "string" && payload.client_id ? payload.client_id : undefined;
  return { uid, email, token, ...(clientId ? { clientId } : {}) };
}

function challenge(req: Request, res: Response, description: string): void {
  // The transport answers on two paths, so this server exposes two distinct resources and serves
  // a metadata document for each. Pointing every challenge at the un-suffixed one told a client
  // refused at /mcp to go read a document declaring `resource` as the bare root - not the
  // resource it asked for. RFC 9728 requires the advertised resource to be identical to the URL
  // the client used, so the pointer has to follow the route.
  //
  // Keyed off the MCP_PATH constant rather than raw req.path: nothing caller-controlled is ever
  // reflected into a response header.
  const suffix = req.path === MCP_PATH ? MCP_PATH : "";
  res
    .status(401)
    .set(
      "WWW-Authenticate",
      `Bearer error="invalid_token", error_description="${description}", ` +
        `resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource${suffix}"`,
    )
    .json({ error: "invalid_token", error_description: description });
}

// mcp.kamai.io sits behind the Google load balancer, which appends "<client>,<lb-ip>" to whatever X-Forwarded-For the
// caller sent; the leftmost entries are the caller's to choose, so count back from the trusted end (as the sign-in service does).
function clientAddress(req: Request): string {
  const hops = String(req.headers["x-forwarded-for"] ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  return (hops[hops.length - 2] ?? req.socket.remoteAddress ?? "").slice(0, 64);
}

export async function requireBearer(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const header = req.headers.authorization ?? "";
  const [scheme, token] = header.split(" ");
  if (!token || scheme?.toLowerCase() !== "bearer") {
    noteRejection(req, { reason: "missing_bearer" });
    challenge(req, res, "missing bearer token");
    return;
  }
  if (entraEnabled() && isEntraToken(token)) {
    if (!plausibleEntraToken(token)) {
      noteRejection(req, { reason: "entra_rejected" });
      challenge(req, res, "token rejected");
      return;
    }
    const address = clientAddress(req);
    if (!reserveRefusal(address)) {
      noteRejection(req, { reason: "entra_rate_limited" });
      res.status(429).set("Retry-After", String(refusalRetryAfter(address)))
        .json({ error: "rate_limited", error_description: "too many sign-in attempts from this address" });
      return;
    }
    let principal: Principal | null;
    try {
      principal = await entraPrincipal(token, verifyAccessToken);
    } catch (err) {
      if (err instanceof EntraRefused && err.status === 401) {
        keepRefusal(address);
        noteRejection(req, { reason: "entra_rejected" });
        challenge(req, res, "token rejected");
        return;
      }
      releaseRefusal(address);
      res.status(503).json({ error: "temporarily_unavailable", error_description: "sign-in service unavailable" });
      return;
    }
    releaseRefusal(address);
    req.principal = principal ?? { uid: "", token: "", entraUnlinked: true };
    next();
    return;
  }
  try {
    req.principal = await verifyAccessToken(token);
    next();
  } catch (err) {
    if (!req.principal) noteRejection(req, rejectionOf(err, token));
    challenge(req, res, err instanceof Error ? err.message : "token rejected");
  }
}

// RFC 9728. Served for both live resource forms because the transport answers
// at /mcp and at bare root, and a client discovers metadata per resource.
export function protectedResourceMetadata(resource: string) {
  return {
    resource,
    authorization_servers: [AUTH_ISSUER],
    bearer_methods_supported: ["header"],
    scopes_supported: [],
    resource_name: "Kamai MCP Server",
  };
}

export const RESOURCE_FORMS = [RESOURCE_URL, `${PUBLIC_URL}/`];
