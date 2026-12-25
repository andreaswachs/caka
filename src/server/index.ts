/**
 * caka — kagent chat frontend BFF.
 *
 * One Bun server serves:
 *   - the React app (Bun HTML import: dev serves it with HMR straight from
 *     src/, production serves the pre-built bundle)
 *   - /api/*            → authenticated JSON/SSE API (routes.ts)
 *   - /auth/*           → OIDC sign-in/out endpoints (oidc mode only)
 *
 * Configuration via env (see config.ts). All kagent access flows through the
 * BFF, so the browser needs only its session cookie.
 *
 * Bun's router matches specific patterns before the catch-all, so `/api/*`
 * and `/auth/*` win over `/*` (verified against a live server).
 */

import { serve } from "bun";
import index from "../index.html";
import { loadConfig } from "./config";
import { Auth } from "./auth";
import { EventBus } from "./nats";
import { KagentApi } from "./kagent/api";
import { handleApi, type ServerDeps } from "./routes";
import { TurnTracker } from "./turns";

const cfg = loadConfig();
const isProd = process.env.NODE_ENV === "production";

// Per-request API client: the kagent identity is the authenticated user.
const apiFor = (user: string) =>
  new KagentApi({ baseUrl: cfg.kagent.baseUrl, userId: user, token: cfg.kagent.token });

const auth = new Auth(cfg.auth);
const bus = new EventBus(cfg.nats);

const deps: ServerDeps = {
  api: apiFor,
  bus,
  auth,
  turns: new TurnTracker(),
};

const HEALTHY = new Response("ok", { headers: { "cache-control": "no-store" } });

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

const DIST_DIR = new URL("../../dist/", import.meta.url).pathname;

/**
 * Serve a built file from dist/. Returns null when the path is not a built
 * asset (SPA routes fall back to the shell). Only used in production.
 */
function distFile(pathname: string): Response | null {
  if (!isProd) return null;
  const rel = pathname.replace(/^\/+/, "");
  if (rel) {
    const f = Bun.file(`${DIST_DIR}${rel}`);
    if (f.size > 0) {
      const ext = rel.slice(rel.lastIndexOf("."));
      return new Response(f, {
        headers: {
          "content-type": MIME[ext] ?? "application/octet-stream",
          // Fingerprinted assets are immutable; html is never cached.
          "cache-control": ext === ".html" || ext === ".map" ? "no-store" : "public, max-age=31536000, immutable",
        },
      });
    }
  }
  return null;
}

const HTML_HEADERS = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" };

// ── OIDC flow handlers ────────────────────────────────────────────────

async function handleAuth(req: Request, url: URL): Promise<Response | null> {
  const path = url.pathname;

  if (auth.mode === "oidc" && path === "/auth/login" && req.method === "GET") {
    const state = crypto.randomUUID().replace(/-/g, "");
    const nonce = crypto.randomUUID();
    const redirect = url.searchParams.get("rd") ?? "/";
    const headers = new Headers({
      location: auth.authorizeUrl(state, nonce),
      "set-cookie": `caka_oauth=${state}.${encodeURIComponent(redirect)}; HttpOnly; Secure; SameSite=Lax; Path=/auth; Max-Age=600`,
    });
    return new Response(null, { status: 302, headers });
  }

  if (auth.mode === "oidc" && path === "/auth/callback" && req.method === "GET") {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const cookies = req.headers.get("cookie") ?? "";
    const oauthCookie = /caka_oauth=([^;]+)/.exec(cookies)?.[1] ?? "";
    const dotAt = oauthCookie.indexOf(".");
    const wantState = oauthCookie.slice(0, dotAt);
    const redirect = decodeURIComponent(oauthCookie.slice(dotAt + 1) || "/");
    if (!code || !state || !wantState || state !== wantState) {
      return new Response("invalid oauth state", { status: 400 });
    }
    try {
      const tok = await auth.exchangeCode(code);
      const claims = tok.claims;
      const user = claims.email || claims.sub;
      const s = {
        user,
        name: claims.name,
        exp: claims.exp ?? Math.floor(Date.now() / 1000) + 12 * 3600,
        refreshToken: tok.refreshToken,
        accessToken: tok.accessToken,
      };
      const headers = new Headers({ location: redirect });
      headers.append("set-cookie", auth.sessionCookie(s));
      headers.append("set-cookie", "caka_oauth=; HttpOnly; Secure; SameSite=Lax; Path=/auth; Max-Age=0");
      return new Response(null, { status: 302, headers });
    } catch (e) {
      console.error("[auth] code exchange failed:", e);
      return new Response("sign-in failed", { status: 502 });
    }
  }

  if (path === "/auth/logout" && req.method === "GET") {
    const headers = new Headers({ location: "/" });
    headers.append("set-cookie", auth.clearCookie());
    return new Response(null, { status: 302, headers });
  }

  return null;
}

// ── request handling ───────────────────────────────────────────────────

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  if (path === "/healthz" || path === "/health") return HEALTHY;

  const authRes = await handleAuth(req, url);
  if (authRes) return authRes;

  if (path.startsWith("/api/")) {
    if (req.method === "OPTIONS" && cfg.corsOrigin) {
      return new Response(null, {
        headers: {
          "access-control-allow-origin": cfg.corsOrigin,
          "access-control-allow-credentials": "true",
          "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
          "access-control-allow-headers": "authorization, content-type, x-api-key, last-event-id",
        },
      });
    }
    const res = await handleApi(req, deps);
    if (cfg.corsOrigin && res) {
      res.headers.set("access-control-allow-origin", cfg.corsOrigin);
      res.headers.set("access-control-allow-credentials", "true");
    }
    return res ?? new Response("not found", { status: 404 });
  }

  // Static assets (production): fingerprinted files under dist/.
  const asset = distFile(path);
  if (asset) return asset;

  if (isProd) {
    // The built SPA shell. dist/ is created by `bun run build` (the
    // container does this in its build stage).
    const shell = Bun.file(`${DIST_DIR}index.html`);
    if (shell.size > 0) {
      return new Response(shell, { headers: HTML_HEADERS });
    }
    return new Response("app bundle missing: run bun run build", { status: 500 });
  }

  // Dev: Bun's HTML import gives the live app shell with HMR.
  // (HTMLBundle is a valid BodyInit at runtime; the type predates Bun
  // adding it to the Response union.)
  return new Response(index as unknown as BodyInit, { headers: HTML_HEADERS });
}

// Dev only: the live app shell routes. Bun's router matches more-specific
// patterns first (verified live), so /api/* and /auth/* win over the catch-all.
// In production these routes are omitted: distFile() serves dist/index.html
// and these would shadow it with the source page.
const server = serve({
  port: cfg.port,
  // SSE streams are long-lived: the default 10s idle timeout would cut them.
  // Bun caps idleTimeout at 255s; a lower value still beats heartbeats.
  idleTimeout: 255,
  routes: {
    "/healthz": HEALTHY,
    "/api/*": handle,
    "/auth/*": handle,
    // Everything else: the SPA (prod = built dist/ shell, dev = live HTML
    // import). The handle() fallback inside resolves static assets first.
    "/": handle,
    "/*": handle,
  } as never,
  development: !isProd && {
    hmr: true,
    console: true,
  },
});

console.log(
  `caka listening on :${server.port} (auth: ${auth.mode}, kagent: ${cfg.kagent.baseUrl}, nats: ${cfg.nats.url}${isProd ? "" : ", dev"})`,
);
