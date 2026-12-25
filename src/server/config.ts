/**
 * Environment-driven configuration.
 *
 * Local (docker compose / dev):
 *   AUTH_MODE=dev CAKA_DEV_API_KEY=... CAKA_DEV_USER=andreas@wachs.email
 *   KAGENT_API_URL=http://localhost:18083   (port-forward to controller)
 *   NATS_URL=nats://nats:4222 NATS_USER=caka NATS_PASSWORD=...
 *
 * Cluster (homelab):
 *   AUTH_MODE=oidc OIDC_ISSUER=https://dex.wachs.software OIDC_CLIENT_ID=cloud-agents
 *   OIDC_CLIENT_SECRET / OIDC_REDIRECT_URI=https://agents.wachs.software/auth/callback
 *   KAGENT_API_URL=http://kagent-controller.kagent.svc:8083
 *   NATS_URL=nats://caka-nats:4222 ...
 */

import type { AuthConfig } from "./auth";

export type Config = {
  port: number;
  kagent: { baseUrl: string; token?: string };
  nats: { url: string; user?: string; password?: string };
  auth: AuthConfig;
  corsOrigin?: string;
};

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing required env ${name}`);
  return v;
}

export function loadConfig(): Config {
  const port = Number(process.env.PORT ?? 8080);
  const kagentBaseUrl = process.env.KAGENT_API_URL ?? "http://kagent-controller.kagent.svc:8083";
  const natsUrl = process.env.NATS_URL ?? "nats://127.0.0.1:4222";

  const authMode = process.env.AUTH_MODE ?? "dev";

  let auth: AuthConfig;
  if (authMode === "oidc") {
    auth = {
      mode: "oidc",
      issuer: need("OIDC_ISSUER"),
      clientId: need("OIDC_CLIENT_ID"),
      clientSecret: need("OIDC_CLIENT_SECRET"),
      redirectUri: need("OIDC_REDIRECT_URI"),
      scope: process.env.OIDC_SCOPE,
      cookieSecret: need("CAKA_COOKIE_SECRET"),
      // Optional: enables scripted access in oidc deployments too.
      devApiKey: process.env.CAKA_DEV_API_KEY,
      devUser: process.env.CAKA_DEV_USER,
    };
  } else if (authMode === "dev") {
    auth = {
      mode: "dev",
      apiKey: need("CAKA_DEV_API_KEY"),
      devUser: process.env.CAKA_DEV_USER ?? "dev@local",
    };
  } else {
    throw new Error(`AUTH_MODE must be "oidc" or "dev", got ${authMode}`);
  }

  return {
    port,
    kagent: {
      baseUrl: kagentBaseUrl,
      token: process.env.KAGENT_API_TOKEN,
    },
    nats: {
      url: natsUrl,
      user: process.env.NATS_USER,
      password: process.env.NATS_PASSWORD,
    },
    auth,
    corsOrigin: process.env.CAKA_CORS_ORIGIN,
  };
}
