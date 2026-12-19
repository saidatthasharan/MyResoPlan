// Service-to-service authentication: short-lived HS256 JWTs signed per calling client.
// Only node:crypto is used. The tenant comes from the verified token, never from the URL or body.

import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";

export interface ServiceClaims {
  iss: string; // calling client id, must equal the header kid
  aud: string;
  tenant_id: string;
  scope: string; // space-separated
  iat: number;
  exp: number;
  jti: string;
  sub?: string; // optional end-user id inside the calling product, recorded in the audit log
}

export interface VerifiedToken {
  clientId: string;
  tenantId: string;
  scopes: Set<string>;
  subject?: string;
}

export interface KeyLookup {
  (kid: string): { secrets: string[]; scopes: string[]; tenants: string[] } | undefined;
}

const b64url = (buf: Buffer) => buf.toString("base64url");

function hmac(secret: string, data: string): Buffer {
  return createHmac("sha256", secret).update(data).digest();
}

/** Used by calling products (and the tests) to mint a token. */
export function signServiceToken(
  secret: string,
  kid: string,
  claims: Omit<ServiceClaims, "iat" | "exp" | "jti" | "iss"> & Partial<Pick<ServiceClaims, "iat" | "exp" | "jti">>,
  ttlSec = 120,
): string {
  const now = Math.floor(Date.now() / 1000);
  const full: ServiceClaims = {
    iss: kid,
    iat: claims.iat ?? now,
    exp: claims.exp ?? now + ttlSec,
    jti: claims.jti ?? randomUUID(),
    ...claims,
  } as ServiceClaims;
  const head = b64url(Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT", kid })));
  const body = b64url(Buffer.from(JSON.stringify(full)));
  return `${head}.${body}.${b64url(hmac(secret, `${head}.${body}`))}`;
}

export class AuthError extends Error {
  readonly reason: string;
  readonly status: 401 | 403;
  constructor(status: 401 | 403, reason: string) {
    super(reason);
    this.status = status;
    this.reason = reason;
  }
}

function decodePart(part: string): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new AuthError(401, "malformed token");
  try {
    const v = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch {
    throw new AuthError(401, "malformed token");
  }
}

export function verifyServiceToken(
  authorization: string | undefined,
  lookup: KeyLookup,
  opts: { audience: string; maxTtlSec: number; skewSec?: number; nowSec?: number },
): VerifiedToken {
  if (!authorization || !authorization.startsWith("Bearer ")) throw new AuthError(401, "missing bearer token");
  const token = authorization.slice(7).trim();
  if (token.length > 4096) throw new AuthError(401, "token too large");
  const parts = token.split(".");
  if (parts.length !== 3) throw new AuthError(401, "malformed token");
  const [h, p, s] = parts as [string, string, string];
  const header = decodePart(h);
  // Fixed algorithm: "none", RS256/HS256 confusion and any other alg are refused outright.
  if (header.alg !== "HS256" || (header.typ !== undefined && header.typ !== "JWT")) throw new AuthError(401, "unsupported token algorithm");
  if (typeof header.kid !== "string") throw new AuthError(401, "token has no key id");
  const key = lookup(header.kid);
  if (!key) throw new AuthError(401, "unknown client");
  // Any currently active key of this client (rotation overlap). Every key is checked, so timing does not
  // reveal which one matched.
  const given = Buffer.from(s, "base64url");
  let matched = false;
  for (const secret of key.secrets) {
    const expected = hmac(secret, `${h}.${p}`);
    if (given.length === expected.length && timingSafeEqual(given, expected)) matched = true;
  }
  if (!matched) throw new AuthError(401, "bad token signature");

  const c = decodePart(p);
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const skew = opts.skewSec ?? 30;
  if (c.iss !== header.kid) throw new AuthError(401, "issuer does not match key id");
  if (c.aud !== opts.audience) throw new AuthError(401, "wrong audience");
  if (typeof c.exp !== "number" || typeof c.iat !== "number") throw new AuthError(401, "token lacks exp/iat");
  if (c.exp <= now - skew) throw new AuthError(401, "token expired");
  if (c.iat > now + skew) throw new AuthError(401, "token issued in the future");
  if (c.exp - c.iat > opts.maxTtlSec) throw new AuthError(401, "token lifetime exceeds the allowed maximum");
  if (typeof c.jti !== "string" || !c.jti) throw new AuthError(401, "token lacks jti");
  if (typeof c.tenant_id !== "string" || !c.tenant_id) throw new AuthError(401, "token lacks tenant_id");
  if (!key.tenants.includes(c.tenant_id)) throw new AuthError(403, "client is not allowed to act for this tenant");
  if (typeof c.scope !== "string") throw new AuthError(401, "token lacks scope");
  const scopes = new Set(c.scope.split(" ").filter(Boolean));
  for (const sc of scopes) if (!key.scopes.includes(sc)) throw new AuthError(403, `scope ${sc} is not granted to this client`);
  return {
    clientId: header.kid,
    tenantId: c.tenant_id,
    scopes,
    subject: typeof c.sub === "string" ? c.sub.slice(0, 200) : undefined,
  };
}
