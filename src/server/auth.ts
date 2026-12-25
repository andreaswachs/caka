/**
 * Authentication for the BFF.
 *
 * Two modes:
 *
 * - `oidc` — standard authorization-code flow against Dex (homelab). The BFF
 *   exchanges the code, stores the session in a signed cookie, and uses the
 *   verified email as the kagent identity (x-user-id → session creator).
 *   Client secret comes from the shared Dex client (1Password via ExternalSecret
 *   in the cluster, env var locally).
 *
 * - `dev` — a static API key in the Authorization header (or ?key= query for
 *   SSE, since EventSource cannot set headers). The configured dev user becomes
 *   the kagent identity. Used for local development and for scripted
 *   validation of the deployed service.
 *
 * The browser never talks to kagent; only the BFF does, so the browser needs
 * nothing but its session cookie.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { setCookie, getCookie } from "./cookies";

export type AuthConfig =
  | {
      mode: "oidc";
      issuer: string;
      clientId: string;
      clientSecret: string;
      redirectUri: string;
      /** Scopes requested from the provider. */
      scope?: string;
      /** Cookie signing secret (>= 32 bytes hex/base64/utf8). */
      cookieSecret: string;
      /**
       * Optional static API key for scripted access (CI, agents) under a
       * dedicated dev identity — works in oidc mode too, so deployments
       * can be validated without a browser. Absent = key auth disabled.
       */
      devApiKey?: string;
      /** Identity used for dev-key calls (defaults to dev@local). */
      devUser?: string;
    }
  | {
      mode: "dev";
      /** The static API key clients must present. */
      apiKey: string;
      /** Identity used for kagent calls. */
      devUser: string;
    };

export type AuthSession = {
  user: string;
  name?: string;
  /** Session expiry (unix seconds). */
  exp: number;
  /** OIDC mode: refresh token, if the provider issued one. */
  refreshToken?: string;
  /** OIDC mode: access token. */
  accessToken?: string;
};

export class Auth {
  constructor(public cfg: AuthConfig) {}

  get mode() {
    return this.cfg.mode;
  }

  /** Resolve the effective kagent user id for a session. */
  sessionUser(s: AuthSession): string {
    return s.user;
  }

  // ── Dev mode ─────────────────────────────────────────────────────

  private constantTimeEq(a: string, b: string): boolean {
    const ab = createHash("sha256").update(a).digest();
    const bb = createHash("sha256").update(b).digest();
    return timingSafeEqual(ab, bb);
  }

  /** Check a request's static key against `want` (header, x-api-key, or ?key= for SSE). */
  private checkKey(req: Request, want: string): boolean {
    const header = req.headers.get("authorization");
    if (header?.startsWith("Bearer ") && this.constantTimeEq(header.slice(7), want)) return true;
    const xkey = req.headers.get("x-api-key");
    if (xkey && this.constantTimeEq(xkey, want)) return true;
    const url = new URL(req.url);
    const qkey = url.searchParams.get("key");
    if (qkey && this.constantTimeEq(qkey, want)) return true;
    return false;
  }

  /** Check a request's dev API key (dev mode's configured key). */
  checkDevKey(req: Request): boolean {
    if (this.cfg.mode !== "dev") return false;
    return this.checkKey(req, this.cfg.apiKey);
  }

  // ── Session cookie ─────────────────────────────────────────────────

  private cookieName() {
    return "caka_session";
  }

  /** Create a signed session cookie value. */
  signSession(s: AuthSession): string {
    const payload = Buffer.from(JSON.stringify(s)).toString("base64url");
    const sig = createHash("sha256").update(`${payload}.${this.cookieSecret()}`).digest("base64url");
    return `${payload}.${sig}`;
  }

  private cookieSecret(): string {
    return this.cfg.mode === "oidc" ? this.cfg.cookieSecret : "dev-no-secret";
  }

  /** Verify and decode a session cookie value. Returns null if invalid/expired. */
  verifySession(cookieVal: string | undefined): AuthSession | null {
    if (!cookieVal) return null;
    const dot = cookieVal.lastIndexOf(".");
    if (dot < 0) return null;
    const payload = cookieVal.slice(0, dot);
    const sig = cookieVal.slice(dot + 1);
    const want = createHash("sha256").update(`${payload}.${this.cookieSecret()}`).digest("base64url");
    if (!timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
    try {
      const s = JSON.parse(Buffer.from(payload, "base64url").toString()) as AuthSession;
      if (s.exp < Math.floor(Date.now() / 1000)) return null;
      return s;
    } catch {
      return null;
    }
  }

  /** Read the session off a request (cookie in oidc mode; key-validated in dev mode). */
  sessionFrom(req: Request): AuthSession | null {
    if (this.cfg.mode === "dev") {
      if (!this.checkDevKey(req)) return null;
      return { user: this.cfg.devUser, exp: Math.floor(Date.now() / 1000) + 3600 };
    }
    // oidc: cookie first, then the optional dev key (scripted access).
    const cookies = req.headers.get("cookie") ?? "";
    const val = getCookie(cookies, this.cookieName());
    const session = this.verifySession(val);
    if (session) return session;
    const devKey = this.cfg.mode === "oidc" ? this.cfg.devApiKey : undefined;
    if (devKey && this.checkKey(req, devKey)) {
      return { user: this.cfg.devUser ?? "dev@local", exp: Math.floor(Date.now() / 1000) + 3600 };
    }
    return null;
  }

  // ── OIDC flow ──────────────────────────────────────────────────────

  /** Build the provider's authorize URL for a redirect. */
  authorizeUrl(state: string, nonce: string): string {
    if (this.cfg.mode !== "oidc") throw new Error("not in oidc mode");
    const params = new URLSearchParams({
      response_type: "code",
      client_id: this.cfg.clientId,
      redirect_uri: this.cfg.redirectUri,
      state,
      nonce,
      scope: this.cfg.scope ?? "openid profile email",
    });
    return `${this.cfg.issuer}/auth?${params}`;
  }

  /** Exchange the auth code for tokens at the token endpoint. */
  async exchangeCode(code: string): Promise<{
    idToken?: string;
    accessToken?: string;
    refreshToken?: string;
    claims: { sub: string; email?: string; name?: string; exp?: number; emailVerified?: boolean };
  }> {
    if (this.cfg.mode !== "oidc") throw new Error("not in oidc mode");
    const res = await fetch(`${this.cfg.issuer}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: this.cfg.redirectUri,
        client_id: this.cfg.clientId,
        client_secret: this.cfg.clientSecret,
      }),
    });
    if (!res.ok) throw new Error(`token exchange failed: HTTP ${res.status} ${await res.text()}`);
    const tok = (await res.json()) as Record<string, string>;
    const claims = decodeJwtPayload(tok.id_token ?? tok.access_token ?? "");
    return {
      idToken: tok.id_token,
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      claims,
    };
  }

  /** Build the Set-Cookie header value for a session. */
  sessionCookie(s: AuthSession): string {
    const maxAge = Math.max(0, s.exp - Math.floor(Date.now() / 1000));
    return setCookie(this.cookieName(), this.signSession(s), {
      httpOnly: true,
      sameSite: "lax",
      secure: true,
      path: "/",
      maxAge,
    });
  }

  clearCookie(): string {
    return setCookie(this.cookieName(), "", {
      httpOnly: true,
      sameSite: "lax",
      secure: true,
      path: "/",
      maxAge: 0,
    });
  }
}

/** Decode the payload of a JWT without verifying (verification happened server-side at the issuer). */
export function decodeJwtPayload(jwt: string): {
  sub: string;
  email?: string;
  name?: string;
  exp?: number;
  emailVerified?: boolean;
} {
  const parts = jwt.split(".");
  if (parts.length < 2) throw new Error("invalid JWT");
  return JSON.parse(Buffer.from(parts[1]!, "base64url").toString());
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}
