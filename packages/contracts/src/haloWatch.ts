import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

function strictStruct<Fields extends Schema.Struct.Fields>(fields: Fields) {
  return Schema.Unknown.check(
    Schema.makeFilter(
      (input) =>
        typeof input === "object" &&
        input !== null &&
        !Array.isArray(input) &&
        Reflect.ownKeys(input).every((key) => Object.hasOwn(fields, key)),
      { description: "an object with only the declared fields" },
    ),
  ).pipe(Schema.decodeTo(Schema.Struct(fields)));
}

export const HaloWatchTicketId = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(2_147_483_647),
);

export const HaloWatchNativeOperation = Schema.Union([
  strictStruct({ operation: Schema.Literals(["status", "signIn", "signOut"]) }),
  strictStruct({ operation: Schema.Literal("readTicket"), ticketId: HaloWatchTicketId }),
]);
export type HaloWatchNativeOperation = typeof HaloWatchNativeOperation.Type;

export const HaloWatchNativeStatus = Schema.Literals([
  "unavailable",
  "signedOut",
  "signingIn",
  "signedIn",
  "portInUse",
  "signInTimedOut",
  "signInRejected",
  "scopeRejected",
  "notFound",
  "requestFailed",
]);
export type HaloWatchNativeStatus = typeof HaloWatchNativeStatus.Type;

function displayText(limit: number) {
  return Schema.String.check(
    Schema.isMaxLength(limit),
    Schema.makeFilter((text) => !/[<>\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(text), {
      description: "plain display text",
    }),
  );
}

export const HaloWatchNativeResult = Schema.Union([
  strictStruct({ status: HaloWatchNativeStatus }),
  strictStruct({
    status: Schema.Literal("ticket"),
    displayLifetimeMs: Schema.Int.check(
      Schema.isGreaterThan(0),
      Schema.isLessThanOrEqualTo(3_600_000),
    ),
    ticket: strictStruct({
      id: HaloWatchTicketId,
      summary: displayText(240),
      details: displayText(4_000),
      openUrl: Schema.String.check(Schema.isMaxLength(255)),
    }).check(
      Schema.makeFilter(
        ({ id, openUrl }) => {
          const url = URL.parse(openUrl);
          return (
            url?.protocol === "https:" &&
            /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])$/.test(url.host) &&
            openUrl === `${url.origin}/ticket?id=${id}`
          );
        },
        { description: "a canonical HTTPS Halo ticket URL for the returned ID" },
      ),
    ),
  }),
]);
export type HaloWatchNativeResult = typeof HaloWatchNativeResult.Type;
const timestampPattern =
  /^(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))[Tt](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

const Timestamp = Schema.String.check(
  Schema.makeFilter(
    (text) => {
      const date = timestampPattern.exec(text)?.[1];
      if (date === undefined || !Number.isFinite(Date.parse(text))) return false;
      const midnight = DateTime.make(`${date}T00:00:00Z`);
      return Option.isSome(midnight) && DateTime.formatIso(midnight.value).startsWith(date);
    },
    { description: "an RFC 3339 timestamp with a timezone offset" },
  ),
);

function isLaterTimestamp(later: string, earlier: string) {
  const fraction = /\.(\d+)/;
  const seconds =
    Date.parse(later.replace(fraction, "")) - Date.parse(earlier.replace(fraction, ""));
  if (seconds !== 0) return seconds > 0;
  const digits = (text: string) => (fraction.exec(text)?.[1] ?? "").replace(/0+$/, "");
  return digits(later) > digits(earlier);
}

export const HaloWatchOpenUrl = Schema.String.check(
  Schema.isMaxLength(200),
  Schema.makeFilter(
    (text) => {
      if (
        !/^https:\/\/(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d+)?\/(?:watch|queue|tickets)?$/.test(
          text,
        )
      ) {
        return false;
      }
      try {
        return new URL(text).port !== "0";
      } catch {
        return false;
      }
    },
    { description: "an HTTPS landing URL without credentials" },
  ),
);

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const WatchState = Schema.Literals(["no-list", "check-failed", "old", "nothing-urgent", "urgent"]);
const watchFields = {
  state: WatchState,
  checked_at: Schema.NullOr(Timestamp),
  good_until: Schema.NullOr(Timestamp),
  urgent_count: Schema.NullOr(Count),
  failures: Count,
};

const validWatchState = Schema.makeFilter(
  (watch: Schema.Struct.Type<typeof watchFields>) => {
    const { state, checked_at, good_until, urgent_count, failures } = watch;
    if (state === "no-list")
      return checked_at === null && good_until === null && urgent_count === null;
    if (
      checked_at === null ||
      good_until === null ||
      urgent_count === null ||
      !isLaterTimestamp(good_until, checked_at)
    ) {
      return false;
    }
    if (state === "check-failed") return failures >= 1;
    if (state === "urgent" && urgent_count === 0) return false;
    if (state === "nothing-urgent" && urgent_count !== 0) return false;
    return failures === 0;
  },
  { description: "consistent Watch state, timestamps, count, and failures" },
);

const Reason = Schema.Literals([
  "outage",
  "security",
  "fix-deadline",
  "client-chase",
  "client-reply",
  "unassigned",
  "fix-due-today",
  "our-work-idle",
  "on-hold",
  "vendor",
  "client-it",
  "client-silent",
  "appointment-passed",
]);

const durationText = "[1-9]\\d{0,5}\\+? (?:work )?(?:min|hours?|days?)";
const waitTextPattern = new RegExp(
  `^(?:(?:Open|No owner|Waiting|Idle) ${durationText}|(?:Missed|Ended) ${durationText} ago)$`,
);

const WatchTicket = strictStruct({
  ticket: Schema.Int.check(Schema.isGreaterThan(0)),
  group: Schema.Literals(["urgent", "long", "other"]),
  yours: Schema.Boolean,
  mine: Schema.Boolean,
  reason: Reason,
  also: Schema.Array(Reason).check(Schema.isMaxLength(5), Schema.isUnique()),
  wait_text: Schema.String.check(Schema.isMaxLength(40), Schema.isPattern(waitTextPattern)),
}).check(
  Schema.makeFilter(({ also, reason }) => !also.includes(reason), {
    description: "additional Watch reasons",
  }),
);

export const HaloWatchSummary = strictStruct({
  schema: Schema.Literal("uit.halo.watch-summary.v1"),
  ...watchFields,
  open_url: HaloWatchOpenUrl,
}).check(validWatchState);

export const HaloWatchRows = strictStruct({
  schema: Schema.Literal("uit.halo.watch-g3-rows.v1"),
  ...watchFields,
  tickets_total: Schema.NullOr(Count),
  truncated: Schema.Boolean,
  tickets: Schema.NullOr(Schema.Array(WatchTicket).check(Schema.isMaxLength(200))),
}).check(
  validWatchState,
  Schema.makeFilter(
    ({ state, urgent_count, tickets_total, truncated, tickets }) => {
      if (state === "no-list") return tickets_total === null && tickets === null && !truncated;
      if (tickets_total === null || tickets === null || urgent_count === null) return false;
      const omitted = tickets_total - tickets.length;
      if (omitted < 0 || truncated !== omitted > 0) return false;
      const identifiers = new Set<number>();
      let visibleUrgent = 0;
      for (const { ticket, group } of tickets) {
        if (identifiers.has(ticket)) return false;
        identifiers.add(ticket);
        if (group !== "other") visibleUrgent++;
      }
      return urgent_count >= visibleUrgent && urgent_count <= visibleUrgent + omitted;
    },
    { description: "consistent Watch rows, totals, and truncation" },
  ),
);

const WatchStatus = Schema.Union([
  strictStruct({ state: Schema.Literal("disabled") }),
  strictStruct({
    state: Schema.Literal("unavailable"),
    message: Schema.Literal("Watch unavailable"),
  }),
]);

export const HaloWatchInput = strictStruct({});
export const HaloWatchSummaryResult = Schema.Union([HaloWatchSummary, WatchStatus]);
export const HaloWatchRowsResult = Schema.Union([HaloWatchRows, WatchStatus]);
