import { HostMonitorSample } from "@t3tools/contracts/monitors";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const MAX_LINE_BYTES = 64 * 1024;
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeSample = Schema.decodeUnknownEffect(HostMonitorSample);

export function hostMonitorSamples<E, R>(stdout: Stream.Stream<Uint8Array, E, R>) {
  return Stream.suspend(() => {
    const buffer = Buffer.alloc(MAX_LINE_BYTES);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let length = 0;

    return stdout.pipe(
      Stream.flatMap((bytes) => {
        const lines: Array<Uint8Array | null> = [];
        let start = 0;
        while (start < bytes.length) {
          const newline = bytes.indexOf(10, start);
          const end = newline === -1 ? bytes.length : newline;
          const size = end - start;
          if (length + size > buffer.length) {
            lines.push(null);
            break;
          }
          buffer.set(bytes.subarray(start, end), length);
          length += size;
          if (newline === -1) break;
          lines.push(Buffer.from(buffer.subarray(0, length)));
          length = 0;
          start = newline + 1;
        }
        return Stream.fromIterable(lines);
      }),
      Stream.mapEffect((line) =>
        Effect.gen(function* () {
          if (line === null) return yield* Effect.fail("invalid-sample" as const);
          const text = yield* Effect.try({
            try: () => decoder.decode(line),
            catch: () => "invalid-sample" as const,
          });
          const value = yield* decodeJson(text).pipe(
            Effect.mapError(() => "invalid-sample" as const),
          );
          if (
            value !== null &&
            typeof value === "object" &&
            "version" in value &&
            value.version !== 1
          ) {
            return yield* Effect.fail("unsupported-version" as const);
          }
          return yield* decodeSample(value).pipe(Effect.mapError(() => "invalid-sample" as const));
        }),
      ),
    );
  });
}
