import { describe, expect, test } from "bun:test";
import { GrpcWebFrameReader, decodeGrpcMessage } from "./grpc";

/** [flag][len u32 BE][payload] */
function frame(flag: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  out[0] = flag;
  new DataView(out.buffer).setUint32(1, payload.length, false);
  out.set(payload, 5);
  return out;
}

describe("GrpcWebFrameReader", () => {
  test("parses a complete data frame", () => {
    const r = new GrpcWebFrameReader();
    const frames = r.push(frame(0, new Uint8Array([1, 2, 3])));
    expect(frames).toHaveLength(1);
    expect(frames[0]!.kind).toBe("data");
    if (frames[0]!.kind === "data") {
      expect(Array.from(frames[0]!.data)).toEqual([1, 2, 3]);
    }
  });

  test("reassembles frames split across chunks", () => {
    const r = new GrpcWebFrameReader();
    const whole = frame(0, new Uint8Array([9, 8, 7, 6]));
    const first = r.push(whole.slice(0, 4));
    expect(first).toHaveLength(0); // incomplete
    const second = r.push(whole.slice(4));
    expect(second).toHaveLength(1);
    if (second[0]!.kind === "data") {
      expect(second[0]!.data.length).toBe(4);
    }
  });

  test("parses a trailer frame into status", () => {
    const r = new GrpcWebFrameReader();
    const trailer = new TextEncoder().encode("grpc-status: 0\r\ngrpc-message: ok");
    const frames = r.push(frame(0x80, trailer));
    expect(frames[0]!.kind).toBe("trailer");
    if (frames[0]!.kind === "trailer") {
      expect(frames[0]!.status).toBe(0);
      expect(frames[0]!.message).toBe("ok");
    }
  });

  test("yields multiple frames from one chunk", () => {
    const r = new GrpcWebFrameReader();
    const both = new Uint8Array([
      ...frame(0, new Uint8Array([1])),
      ...frame(0x80, new TextEncoder().encode("grpc-status: 5")),
    ]);
    const frames = r.push(both);
    expect(frames).toHaveLength(2);
    expect(frames[0]!.kind).toBe("data");
    expect(frames[1]!.kind).toBe("trailer");
  });
});

describe("decodeGrpcMessage", () => {
  test("decodes percent-encoded messages", () => {
    expect(decodeGrpcMessage("task%20not%20found")).toBe("task not found");
  });
  test("passes through plain messages", () => {
    expect(decodeGrpcMessage("plain")).toBe("plain");
  });
  test("tolerates null", () => {
    expect(decodeGrpcMessage(null)).toBe("");
  });
});
