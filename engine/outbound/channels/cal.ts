import { CAL_PAGE, calCalls } from "#engine/outbound/channels/calls.js";
import { providerStatus } from "#engine/outbound/channels/errors.js";
import type { CorsairMcp } from "#engine/outbound/channels/mcp.js";
import type {
  CalBooking,
  CalChannel,
} from "#engine/outbound/channels/types.js";

/**
 * Cal.com through Corsair's Cal plugin (api v2), read only. Field names were checked live on 12-03:
 * `bookings.list` takes `take` and `skip`, returns every status, and a moved booking has a new `uid`
 * with `rescheduledFromUid`; `slots.list` returns `{ "2026-12-07": [{ start }] }`.
 */

type Json = Record<string, unknown>;

const record = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : {};

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const list = (value: unknown): Json[] =>
  Array.isArray(value) ? (value as unknown[]).map(record) : [];

/** An ISO time in UTC, or undefined when it isn't a time. */
const iso = (value: unknown): string | undefined => {
  const at = new Date(str(value) ?? "");
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
};

const PAGES_MAX = 10;

const changedBy = (
  b: Json,
  hostEmails: readonly string[]
): CalBooking["changedBy"] => {
  const email = str(
    b.status === "cancelled" ? b.cancelledByEmail : b.rescheduledByEmail
  )?.toLowerCase();
  if (!email) {
    return;
  }
  return hostEmails.includes(email) ? "host" : "guest";
};

const optional = <T extends object>(fields: T): Partial<T> =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined)
  ) as Partial<T>;

/**
 * A booking as the engine uses it. What the guest wrote, where the call is and everything else stays out.
 *
 * @param value - One booking as Cal returns it.
 * @returns The booking, or undefined when a field it needs is missing.
 */
export const calBooking = (value: unknown): CalBooking | undefined => {
  const b = record(value);
  const uid = str(b.uid);
  const start = iso(b.start);
  const end = iso(b.end);
  const bookedAt = iso(b.createdAt);
  const status = str(b.status)?.toLowerCase();
  if (!(uid && start && end && bookedAt && status)) {
    return;
  }
  const hosts = list(b.hosts);
  const hostEmails = hosts
    .flatMap((h) => [str(h.email), str(h.displayEmail)])
    .filter((e): e is string => e !== undefined)
    .map((e) => e.toLowerCase());
  return {
    attendees: list(b.attendees).map((a) =>
      optional({ email: str(a.email)?.toLowerCase(), name: str(a.name) })
    ),
    bookedAt,
    end,
    hostEmails,
    start,
    status,
    uid,
    ...optional({
      changedBy: changedBy(b, hostEmails),
      eventType: str(record(b.eventType).slug),
      hostUsername: hosts.map((h) => str(h.username)).find(Boolean),
      movedFrom: str(b.rescheduledFromUid),
      movedTo: str(b.rescheduledToUid),
    }),
  };
};

/**
 * The Cal channel on Corsair MCP.
 *
 * @param mcp - The Corsair MCP client.
 * @returns The channel.
 */
export const calChannel = (mcp: CorsairMcp): CalChannel => ({
  async booking(uid, connection) {
    try {
      const { data } = record(
        await mcp.read(calCalls.booking(uid, connection))
      );
      const found = Array.isArray(data)
        ? list(data).find((b) => b.uid === uid)
        : data;
      return calBooking(found);
    } catch (error) {
      if (providerStatus((error as Error).message) === 404) {
        return;
      }
      throw error;
    }
  },

  async changedBookings(since, connection) {
    const found = new Map<string, CalBooking>();
    const read = async (
      by: "afterCreatedAt" | "afterUpdatedAt",
      page = 0
    ): Promise<void> => {
      const r = record(
        await mcp.read(
          calCalls.bookings(by, since, page * CAL_PAGE, connection)
        )
      );
      if (!Array.isArray(r.data)) {
        throw new Error("Cal sent no list of bookings");
      }
      for (const value of r.data) {
        const b = calBooking(value);
        if (b) {
          found.set(b.uid, b);
        }
      }
      if (record(r.pagination).hasNextPage === true && page + 1 < PAGES_MAX) {
        await read(by, page + 1);
      }
    };
    // A booking nobody has changed yet may have no update time, so both are asked.
    await read("afterCreatedAt");
    await read("afterUpdatedAt");
    return [...found.values()].sort((a, b) =>
      a.bookedAt.localeCompare(b.bookedAt)
    );
  },

  async freeTimes(link, from, to, connection) {
    const { data } = record(
      await mcp.read(
        calCalls.freeTimes(
          link,
          from.toISOString(),
          to.toISOString(),
          connection
        )
      )
    );
    if (!data || typeof data !== "object") {
      throw new Error("Cal sent no free times");
    }
    return Object.values(data as Json)
      .flatMap(list)
      .map((s) => iso(s.start))
      .filter((s): s is string => s !== undefined)
      .sort();
  },
});
