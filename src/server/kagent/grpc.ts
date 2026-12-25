/**
 * gRPC-Web transport to the kagent controller.
 *
 * The controller serves its whole API as gRPC + gRPC-Web on one HTTP port
 * (:8083). The BFF talks gRPC-Web with plain `fetch` over HTTP/1.1 — verified
 * against the live controller, including incremental reads of server-streaming
 * responses. Being plain fetch means it works the same in Bun, in the browser,
 * and through any HTTP proxy, and needs no HTTP/2 trailers.
 *
 * Wire format (application/grpc-web+proto):
 *   request body:  [flag=0x00][len u32 BE][protobuf message]
 *   response body: any number of frames
 *     flag=0x00 data frame: [len u32 BE][protobuf message]
 *     flag=0x80 trailer frame: ASCII "grpc-status: N\r\ngrpc-message: ..."
 * Unary responses carry headers grpc-status/grpc-message as response headers
 * when the call errors (the improbable-eng wrapper moves trailers to headers).
 *
 * The A2A service additionally requires the `a2a-version: 1.0` metadata
 * (unset is treated as 0.3 and rejected) and takes `tenant` = "<ns>/<agent>".
 * Identity travels as `x-user-id` (the homelab controller runs auth mode
 * "insecure"; sessions are scoped to the creator).
 */

import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import type { DescMessage, Message, MessageShape } from "@bufbuild/protobuf";

export type KagentConfig = {
  /** Base URL of the controller, e.g. http://kagent-controller.kagent:8083 */
  baseUrl: string;
  /** Identity forwarded as x-user-id (OIDC email or dev user). */
  userId: string;
  /** Optional bearer token for controllers with real auth. */
  token?: string;
};

/** A gRPC error with status code + message. */
export class GrpcError extends Error {
  constructor(
    public code: number,
    message: string,
    public details?: unknown,
  ) {
    super(`gRPC ${code}: ${message}`);
    this.name = "GrpcError";
  }
}

export const GRPC_STATUS = {
  OK: 0,
  CANCELED: 1,
  UNKNOWN: 2,
  INVALID_ARGUMENT: 3,
  DEADLINE_EXCEEDED: 4,
  NOT_FOUND: 5,
  ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  FAILED_PRECONDITION: 9,
  ABORTED: 10,
  OUT_OF_RANGE: 11,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  DATA_LOSS: 15,
  UNAUTHENTICATED: 16,
} as const;

function u32be(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

function readU32be(buf: Uint8Array, off: number): number {
  const b0 = buf[off] ?? 0, b1 = buf[off + 1] ?? 0, b2 = buf[off + 2] ?? 0, b3 = buf[off + 3] ?? 0;
  return (((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0);
}

/**
 * A single decoded frame from a gRPC-Web response body.
 * Data frames yield the raw protobuf message bytes; the trailer frame yields
 * parsed status + message (and ends the stream).
 */
export type GrpcWebFrame =
  | { kind: "data"; data: Uint8Array }
  | { kind: "trailer"; status: number; message: string; trailers: Record<string, string> };

/**
 * Incremental gRPC-Web frame parser. Feed it response-body chunks; it yields
 * complete frames as they arrive.
 */
export class GrpcWebFrameReader {
  private buf = new Uint8Array(0);

  /** Feed a chunk; returns all frames completed by it. */
  push(chunk: Uint8Array): GrpcWebFrame[] {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf, 0);
    merged.set(chunk, this.buf.length);
    this.buf = merged;

    const frames: GrpcWebFrame[] = [];
    let off = 0;
    while (off + 5 <= this.buf.length) {
      const flag = this.buf[off] ?? 0;
      const len = readU32be(this.buf, off + 1);
      if (off + 5 + len > this.buf.length) break; // incomplete frame
      const payload = this.buf.slice(off + 5, off + 5 + len);
      if (flag & 0x80) {
        const trailers = parseTrailers(payload);
        frames.push({
          kind: "trailer",
          status: Number(trailers["grpc-status"] ?? 0),
          message: trailers["grpc-message"] ?? "",
          trailers,
        });
      } else {
        frames.push({ kind: "data", data: payload });
      }
      off += 5 + len;
    }
    this.buf = this.buf.slice(off);
    return frames;
  }
}

function parseTrailers(data: Uint8Array): Record<string, string> {
  const text = new TextDecoder().decode(data);
  const out: Record<string, string> = {};
  for (const line of text.split("\r\n")) {
    const idx = line.indexOf(":");
    if (idx > 0) out[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
  }
  return out;
}

/** Decode a grpc-message header value (percent-encoded per gRPC spec). */
export function decodeGrpcMessage(msg: string | null): string {
  if (!msg) return "";
  try {
    return decodeURIComponent(msg);
  } catch {
    return msg;
  }
}

export class KagentClient {
  constructor(private cfg: KagentConfig) {}

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = {
      "content-type": "application/grpc-web+proto",
      "x-user-id": this.cfg.userId,
      ...extra,
    };
    if (this.cfg.token) h["authorization"] = `Bearer ${this.cfg.token}`;
    return h;
  }

  /** Unary call: send one message, receive one message. */
  async unary<Req extends DescMessage, Res extends DescMessage>(
    service: string,
    method: string,
    reqSchema: Req,
    resSchema: Res,
    request: MessageShape<Req>,
    extraHeaders?: Record<string, string>,
    opts?: { retries?: number },
  ): Promise<MessageShape<Res>> {
    const retries = opts?.retries ?? 0;
    let lastErr: GrpcError | undefined;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await this.unaryOnce(service, method, reqSchema, resSchema, request, extraHeaders);
      } catch (err) {
        if (err instanceof GrpcError) {
          lastErr = err;
          // Session lifecycle operations can transiently fail while the
          // substrate settles (RUNTIME_OPERATION in flight). Retry those.
          const retryable = err.code === GRPC_STATUS.FAILED_PRECONDITION ||
            err.code === GRPC_STATUS.UNAVAILABLE;
          if (retryable && attempt < retries) {
            await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
            continue;
          }
        }
        throw err;
      }
    }
    throw lastErr ?? new GrpcError(GRPC_STATUS.INTERNAL, "unreachable");
  }

  private async unaryOnce<Req extends DescMessage, Res extends DescMessage>(
    service: string,
    method: string,
    reqSchema: Req,
    resSchema: Res,
    request: MessageShape<Req>,
    extraHeaders?: Record<string, string>,
  ): Promise<MessageShape<Res>> {
    const msg = toBinary(reqSchema, request);
    const framed = new Uint8Array(5 + msg.length);
    framed.set(u32be(msg.length), 1);
    framed.set(msg, 5);

    const res = await fetch(`${this.cfg.baseUrl}/${service}/${method}`, {
      method: "POST",
      headers: this.headers(extraHeaders),
      body: framed,
    });
    if (!res.ok) {
      throw new GrpcError(GRPC_STATUS.UNKNOWN, `HTTP ${res.status} ${res.statusText}`);
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    const frames = new GrpcWebFrameReader().push(buf);
    let data: Uint8Array | undefined;
    let status = 0;
    let message = "";
    for (const f of frames) {
      if (f.kind === "data") {
        if (data) throw new GrpcError(GRPC_STATUS.INTERNAL, "multiple messages on unary call");
        data = f.data;
      } else {
        status = f.status;
        message = f.message;
      }
    }
    // Errors can surface as response headers instead of a trailer frame.
    const hdrStatus = res.headers.get("grpc-status");
    const finalStatus = hdrStatus !== null ? Number(hdrStatus) : status;
    const finalMessage = decodeGrpcMessage(res.headers.get("grpc-message")) || message;
    if (finalStatus !== 0) {
      throw new GrpcError(finalStatus, finalMessage || "request failed");
    }
    if (!data) throw new GrpcError(GRPC_STATUS.INTERNAL, "no message in response");
    return fromBinary(resSchema, data);
  }

  /**
   * Server-streaming call. Yields data frames' decoded messages until the
   * trailer arrives (or the HTTP stream ends). Throws GrpcError on non-OK.
   */
  async *stream<Req extends DescMessage, Res extends DescMessage>(
    service: string,
    method: string,
    reqSchema: Req,
    resSchema: Res,
    request: MessageShape<Req>,
    extraHeaders?: Record<string, string>,
  ): AsyncGenerator<MessageShape<Res>, void, unknown> {
    const msg = toBinary(reqSchema, request);
    const framed = new Uint8Array(5 + msg.length);
    framed.set(u32be(msg.length), 1);
    framed.set(msg, 5);

    const res = await fetch(`${this.cfg.baseUrl}/${service}/${method}`, {
      method: "POST",
      headers: this.headers(extraHeaders),
      body: framed,
    });
    if (!res.ok || !res.body) {
      throw new GrpcError(GRPC_STATUS.UNKNOWN, `HTTP ${res.status} ${res.statusText}`);
    }

    const reader = res.body.getReader();
    const frameReader = new GrpcWebFrameReader();
    let finished = false;

    while (!finished) {
      const { done, value } = await reader.read();
      if (done) {
        // Stream ended without a trailer: check headers.
        const hdrStatus = res.headers.get("grpc-status");
        if (hdrStatus !== null && Number(hdrStatus) !== 0) {
          throw new GrpcError(Number(hdrStatus), decodeGrpcMessage(res.headers.get("grpc-message")));
        }
        break;
      }
      for (const f of frameReader.push(value)) {
        if (f.kind === "data") {
          yield fromBinary(resSchema, f.data);
        } else {
          if (f.status !== 0) throw new GrpcError(f.status, f.message || "stream failed");
          finished = true;
        }
      }
    }
  }
}

/** The A2A-version header every lf.a2a.v1 call needs. */
export const A2A_HEADERS = { "a2a-version": "1.0" } as const;

/** Build a tenant string for an agent reference. */
export function agentTenant(namespace: string, name: string): string {
  return `${namespace}/${name}`;
}

export { create };
