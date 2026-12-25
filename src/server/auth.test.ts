import { describe, expect, test } from "bun:test";
import { Auth, type AuthConfig } from "./auth";

const oidcCfg: AuthConfig = {
  mode: "oidc",
  issuer: "https://dex.example.com",
  clientId: "caka",
  clientSecret: "s3cret",
  redirectUri: "https://caka.example.com/auth/callback",
  cookieSecret: "cookie-secret-cookie-secret-cookie-secret",
};

const devCfg: AuthConfig = {
  mode: "dev",
  apiKey: "cak-dev-123",
  devUser: "dev@example.com",
};

describe("Auth session cookies (oidc)", () => {
  test("signs and verifies a session round-trip", () => {
    const auth = new Auth(oidcCfg);
    const s = { user: "andreas@example.com", exp: Math.floor(Date.now() / 1000) + 3600 };
    const cookie = auth.signSession(s);
    expect(auth.verifySession(cookie)).toEqual(s);
  });

  test("rejects a tampered payload", () => {
    const auth = new Auth(oidcCfg);
    const s = { user: "a@example.com", exp: Math.floor(Date.now() / 1000) + 3600 };
    const cookie = auth.signSession(s);
    const dot = cookie.lastIndexOf(".");
    const tampered = Buffer.from(
      JSON.stringify({ user: "evil@example.com", exp: s.exp }),
    ).toString("base64url");
    expect(auth.verifySession(`${tampered}${cookie.slice(dot)}`)).toBeNull();
  });

  test("rejects an expired session", () => {
    const auth = new Auth(oidcCfg);
    const cookie = auth.signSession({ user: "a@example.com", exp: 1000 });
    expect(auth.verifySession(cookie)).toBeNull();
  });
});

describe("Auth dev mode", () => {
  test("accepts the key via Authorization header", () => {
    const auth = new Auth(devCfg);
    const req = new Request("https://x/api/me", {
      headers: { authorization: "Bearer cak-dev-123" },
    });
    const session = auth.sessionFrom(req);
    expect(session?.user).toBe("dev@example.com");
  });

  test("accepts the key via x-api-key", () => {
    const auth = new Auth(devCfg);
    const req = new Request("https://x/api/me", { headers: { "x-api-key": "cak-dev-123" } });
    expect(auth.sessionFrom(req)).not.toBeNull();
  });

  test("accepts the key via ?key= (for SSE)", () => {
    const auth = new Auth(devCfg);
    const req = new Request("https://x/api/sessions/1/stream?key=cak-dev-123");
    expect(auth.sessionFrom(req)).not.toBeNull();
  });

  test("rejects a wrong key", () => {
    const auth = new Auth(devCfg);
    const req = new Request("https://x/api/me", {
      headers: { authorization: "Bearer wrong" },
    });
    expect(auth.sessionFrom(req)).toBeNull();
  });
});

describe("OIDC authorize URL", () => {
  test("carries code flow parameters", () => {
    const auth = new Auth(oidcCfg);
    const url = new URL(auth.authorizeUrl("st", "nc"));
    expect(url.origin).toBe("https://dex.example.com");
    expect(url.pathname).toBe("/auth");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("caka");
    expect(url.searchParams.get("redirect_uri")).toBe("https://caka.example.com/auth/callback");
    expect(url.searchParams.get("state")).toBe("st");
    expect(url.searchParams.get("nonce")).toBe("nc");
  });
});

describe("Auth oidc mode with optional dev key", () => {
  test("accepts the dev key when configured", () => {
    const auth = new Auth({ ...oidcCfg, devApiKey: "cak-x", devUser: "bot@example.com" });
    const req = new Request("https://x/api/me", { headers: { authorization: "Bearer cak-x" } });
    expect(auth.sessionFrom(req)?.user).toBe("bot@example.com");
  });

  test("rejects the dev key when not configured", () => {
    const auth = new Auth(oidcCfg);
    const req = new Request("https://x/api/me", { headers: { authorization: "Bearer cak-x" } });
    expect(auth.sessionFrom(req)).toBeNull();
  });

  test("prefers a valid cookie over the dev key", () => {
    const auth = new Auth({ ...oidcCfg, devApiKey: "cak-x", devUser: "bot@example.com" });
    const cookie = auth.signSession({ user: "human@example.com", exp: Math.floor(Date.now() / 1000) + 3600 });
    const req = new Request("https://x/api/me", {
      headers: { cookie: `caka_session=${cookie}`, authorization: "Bearer cak-x" },
    });
    expect(auth.sessionFrom(req)?.user).toBe("human@example.com");
  });
});
