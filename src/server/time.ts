import type { Timestamp } from "@bufbuild/protobuf/wkt";

/** protobuf Timestamp → Date, tolerating undefined. */
export function timestampDate(ts: Timestamp | undefined): Date {
  if (!ts) return new Date(0);
  return new Date(Number(ts.seconds) * 1000 + Math.floor(ts.nanos / 1e6));
}
