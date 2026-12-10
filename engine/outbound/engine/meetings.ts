import {
  and,
  eq,
  gte,
  inArray,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { CalBooking } from "#engine/outbound/channels/types.js";
import { COMPANY } from "#engine/outbound/company.js";
import type { CallFact, FreeTimes } from "#engine/outbound/copy/draft.js";
import {
  companyTable,
  enrollmentTable,
  type InboundRow,
  inboundTable,
  kvGet,
  kvSet,
  type MatchedBy,
  type MeetingRow,
  type MeetingStatus,
  meetingTable,
  messageTable,
  type PersonRow,
  personTable,
  recordEvent,
  type SenderCal,
  type SenderRow,
  senderTable,
  touchTable,
} from "#engine/outbound/db.js";
import { answersAfterBooking } from "#engine/outbound/engine/answers.js";
import type { Deps } from "#engine/outbound/engine/deps.js";
import { stopPerson } from "#engine/outbound/engine/stop.js";
import {
  addDays,
  addHours,
  addMinutes,
  inSeries,
  localParts,
} from "#engine/outbound/time.js";

/**
 * Calls leads book on a sender's Cal.com calendar.
 *
 * @remarks
 * A booking is matched to a lead by email, then the company's domain, then full name, then first name
 * for someone who was just sent the link. One that is nobody's is dropped without storing anything: most
 * of a person's calendar has nothing to do with outbound. A lead's booking stops their sequences, and
 * what is drafted for them afterwards knows about the call. Cal's webhook only says which booking
 * changed; the booking itself is always read, so the order events come in doesn't matter, and a regular
 * read catches what the webhook missed.
 */

/** How often the calendar is read, and how often once Cal's webhook brings changes itself. */
const POLL_MINUTES = 15;
const POLL_COVERED_MINUTES = 60;
/** Each read starts this long before the last one did. */
const OVERLAP_MINUTES = 60;
/** The first read goes back this far. */
const FIRST_LOOK_DAYS = 30;
/** A booking is a lead's by name only when our side wrote to them this recently before it. */
const REACHED_DAYS = 90;
/** The booking link counts as what led to a booking for this long. */
const LINK_DAYS = 14;

/** When Cal's webhook last brought a change. */
const CAL_HOOK_AT = "inbound:cal:last";

/** Mail anyone can have, which says nothing about where they work. */
const SHARED_MAIL = new Set([
  "aol.com",
  "duck.com",
  "fastmail.com",
  "gmail.com",
  "gmx.com",
  "gmx.de",
  "googlemail.com",
  "hey.com",
  "hotmail.com",
  "icloud.com",
  "live.com",
  "mac.com",
  "mail.com",
  "me.com",
  "msn.com",
  "outlook.com",
  "pm.me",
  "proton.me",
  "protonmail.com",
  "qq.com",
  "yahoo.co.in",
  "yahoo.com",
  "ymail.com",
  "zoho.com",
  "163.com",
]);
/** A university's domain is shared by thousands, so there a name has to match too. */
const ACADEMIC = /\.(?:edu|ac)(?:\.[a-z]{2})?$/;
const OURS = new Set([COMPANY.website.replace(/^www\./, "")]);

/** Touch kinds that never reach the person. */
const SILENT_KINDS = ["email_stop", "resolve", "withdraw", "x_reply"] as const;

const MARKS = /\p{M}/gu;
const NOT_LETTERS = /[^\p{L}]+/u;

const nameParts = (name: string | null | undefined): string[] =>
  (name ?? "")
    .normalize("NFKD")
    .replace(MARKS, "")
    .toLowerCase()
    .split(NOT_LETTERS)
    .filter(Boolean);

/** The same first name, and at least one more whole name in common with nothing that differs. */
const sameFullName = (a: string, b: string): boolean => {
  const [shorter = [], longer = []] = [nameParts(a), nameParts(b)].sort(
    (x, y) => x.length - y.length
  );
  return (
    shorter.length >= 2 &&
    shorter[0] === longer[0] &&
    shorter.every((p) => p.length > 1 && longer.includes(p))
  );
};

/** The same first name, where nothing else says it's someone else: "Vir" and "Vir S.", not "Vir Rao". */
const couldBe = (a: string, b: string): boolean => {
  const [first, ...rest] = nameParts(a);
  const [otherFirst, ...otherRest] = nameParts(b);
  if (!first || first !== otherFirst) {
    return false;
  }
  const last = rest.at(-1);
  const otherLast = otherRest.at(-1);
  if (!(last && otherLast)) {
    return true;
  }
  return last.length > 1 && otherLast.length > 1
    ? last === otherLast
    : last[0] === otherLast[0];
};

const domainOf = (email: string | undefined): string =>
  email?.split("@").at(-1)?.toLowerCase() ?? "";

const only = <T>(items: readonly T[]): T | undefined =>
  items.length === 1 ? items[0] : undefined;

type Guest = CalBooking["attendees"][number];

/** A lead our side wrote to before a booking. */
interface Reached {
  readonly at: Date;
  readonly linkAt: Date | undefined;
  readonly linkSender: string | undefined;
  readonly person: Pick<PersonRow, "fullName" | "id">;
  readonly senderId: string;
}

interface Match {
  readonly by: MatchedBy;
  readonly guest?: string;
  readonly personId: number;
}

const bookingLink = (cal: Pick<SenderCal, "username">): string =>
  `cal.com/${cal.username}`;

/** Everyone our side wrote to before a booking, and who sent them the host's link when. */
const reachedBefore = async (
  deps: Deps,
  cal: SenderCal,
  bookedAt: Date
): Promise<Map<number, Reached>> => {
  const since = addDays(bookedAt, -REACHED_DAYS);
  const linkSince = addDays(bookedAt, -LINK_DAYS).toISOString();
  const link = `%${bookingLink(cal)}%`;
  const who = { fullName: personTable.fullName, id: personTable.id };
  // Grouped in the database: a few thousand messages make a few hundred rows.
  const newest = (at: AnyPgColumn) => sql<string>`max(${at})`;
  const newestLink = (at: AnyPgColumn, text: AnyPgColumn) =>
    sql<
      string | null
    >`max(${at}) FILTER (WHERE ${text} ILIKE ${link} AND ${at} >= ${linkSince}::timestamptz)`;
  const touches = await deps.db
    .select({
      at: newest(touchTable.doneAt),
      linkAt: newestLink(touchTable.doneAt, touchTable.body),
      person: who,
      senderId: touchTable.senderId,
    })
    .from(touchTable)
    .innerJoin(enrollmentTable, eq(enrollmentTable.id, touchTable.enrollmentId))
    .innerJoin(personTable, eq(personTable.id, enrollmentTable.personId))
    .where(
      and(
        eq(touchTable.state, "sent"),
        notInArray(touchTable.kind, [...SILENT_KINDS]),
        gte(touchTable.doneAt, since),
        lt(touchTable.doneAt, bookedAt)
      )
    )
    .groupBy(personTable.id, personTable.fullName, touchTable.senderId);
  const messages = await deps.db
    .select({
      at: newest(messageTable.sentAt),
      linkAt: newestLink(messageTable.sentAt, messageTable.text),
      person: who,
      senderId: messageTable.senderId,
    })
    .from(messageTable)
    .innerJoin(personTable, eq(personTable.id, messageTable.personId))
    .where(
      and(
        eq(messageTable.fromThem, false),
        gte(messageTable.sentAt, since),
        lt(messageTable.sentAt, bookedAt)
      )
    )
    .groupBy(personTable.id, personTable.fullName, messageTable.senderId);
  const out = new Map<number, Reached>();
  for (const row of [...touches, ...messages]) {
    const { person, senderId } = row;
    const at = new Date(row.at);
    const linkAt = row.linkAt ? new Date(row.linkAt) : undefined;
    const before = out.get(person.id);
    const last = before && before.at >= at ? before : { at, senderId };
    const linked =
      linkAt && !(before?.linkAt && before.linkAt >= linkAt)
        ? { linkAt, linkSender: senderId }
        : { linkAt: before?.linkAt, linkSender: before?.linkSender };
    out.set(person.id, {
      at: last.at,
      person,
      senderId: last.senderId,
      ...linked,
    });
  }
  return out;
};

const byEmail = async (
  deps: Deps,
  guests: readonly Guest[],
  reached: ReadonlyMap<number, Reached>
): Promise<Match | undefined> => {
  const emails = guests.map((g) => g.email).filter((e) => e !== undefined);
  if (!emails.length) {
    return;
  }
  const found = await deps.db
    .select({ email: personTable.email, id: personTable.id })
    .from(personTable)
    .where(inArray(sql`lower(${personTable.email})`, emails))
    .orderBy(personTable.id);
  const person = found.find((p) => reached.has(p.id)) ?? found[0];
  const guest = guests.find((g) => g.email === person?.email?.toLowerCase());
  return person && { by: "email", guest: guest?.name, personId: person.id };
};

const byDomain = async (
  deps: Deps,
  guests: readonly Guest[],
  reached: ReadonlyMap<number, Reached>
): Promise<Match | undefined> => {
  const work = guests.filter(
    (g) => g.email && !SHARED_MAIL.has(domainOf(g.email))
  );
  if (!work.length) {
    return;
  }
  const people = await deps.db
    .select({
      domain: companyTable.domain,
      fullName: personTable.fullName,
      id: personTable.id,
      repliedAt: personTable.repliedAt,
    })
    .from(personTable)
    .innerJoin(companyTable, eq(companyTable.id, personTable.companyId))
    .where(
      inArray(
        companyTable.domain,
        work.map((g) => domainOf(g.email))
      )
    );
  for (const guest of work) {
    const domain = domainOf(guest.email);
    const there = people.filter((p) => p.domain === domain);
    const written = there.filter((p) => reached.has(p.id));
    const person =
      only(there.filter((p) => couldBe(p.fullName, guest.name ?? ""))) ??
      (ACADEMIC.test(domain)
        ? undefined
        : (only(written) ?? only(written.filter((p) => p.repliedAt))));
    if (person) {
      return { by: "company domain", guest: guest.name, personId: person.id };
    }
  }
};

const byFullName = (
  guests: readonly Guest[],
  reached: ReadonlyMap<number, Reached>
): Match | undefined => {
  for (const { name } of guests) {
    const lead = only(
      [...reached.values()].filter(
        (r) => name && sameFullName(r.person.fullName, name)
      )
    );
    if (lead) {
      return { by: "full name", guest: name, personId: lead.person.id };
    }
  }
};

/** Only the person who booked, and only when one lead by that name was just sent the link. */
const byFirstName = (
  guests: readonly Guest[],
  reached: ReadonlyMap<number, Reached>
): Match | undefined => {
  const name = guests[0]?.name;
  const lead = only(
    [...reached.values()].filter(
      (r) => r.linkAt && name && couldBe(r.person.fullName, name)
    )
  );
  return lead && { by: "first name", guest: name, personId: lead.person.id };
};

/**
 * The lead a booking is with, if it is one's.
 *
 * @param deps - Database.
 * @param cal - The host's calendar.
 * @param booking - The booking.
 * @returns Who it is, how they were found, and which of the host's side wrote to them.
 */
const matchBooking = async (
  deps: Deps,
  cal: SenderCal,
  booking: CalBooking
): Promise<Match | undefined> => {
  const guests = booking.attendees.filter(
    (g) =>
      !(
        g.email &&
        (OURS.has(domainOf(g.email)) || booking.hostEmails.includes(g.email))
      )
  );
  if (!guests.length) {
    return;
  }
  const reached = await reachedBefore(deps, cal, new Date(booking.bookedAt));
  return (
    (await byEmail(deps, guests, reached)) ??
    (await byDomain(deps, guests, reached)) ??
    byFullName(guests, reached) ??
    byFirstName(guests, reached)
  );
};

/** A booking found to be a lead's, before anything is done about it. */
export interface BookedLead {
  readonly booking: CalBooking;
  readonly by: MatchedBy;
  readonly personId: number;
}

/**
 * Which of the bookings changed since a moment are leads', storing nothing.
 *
 * @param deps - Engine dependencies.
 * @param host - The sender whose calendar it is.
 * @param since - The moment.
 * @returns The leads' bookings, and how many there were in all.
 */
export const leadsBooked = async (
  deps: Deps,
  host: SenderRow,
  since: Date
): Promise<{ leads: BookedLead[]; total: number }> => {
  const { cal } = host.config;
  const bookings =
    (cal &&
      (await deps.cal?.changedBookings(since.toISOString(), cal.connection))) ??
    [];
  const leads: BookedLead[] = [];
  await inSeries(bookings, async (booking) => {
    const match = cal && (await matchBooking(deps, cal, booking));
    if (match) {
      leads.push({ booking, by: match.by, personId: match.personId });
    }
  });
  return { leads, total: bookings.length };
};

/** A lead's new call: their sequences stop, and it is stored and told in Slack. */
const newMeeting = async (
  deps: Deps,
  host: SenderRow,
  cal: SenderCal,
  booking: CalBooking,
  match: Match
): Promise<void> => {
  const at = deps.now();
  const bookedAt = new Date(booking.bookedAt);
  const reached = (await reachedBefore(deps, cal, bookedAt)).get(
    match.personId
  );
  const senderId = reached?.linkSender ?? reached?.senderId ?? null;
  await stopPerson(deps, match.personId, "meeting_booked");
  const answers = await answersAfterBooking(deps, match.personId);
  const past = booking.start <= at.toISOString();
  await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(meetingTable)
      .values({
        bookedAt,
        createdAt: at,
        endAt: new Date(booking.end),
        eventType: booking.eventType ?? null,
        guestName: match.guest ?? null,
        hostId: host.id,
        matchedBy: match.by,
        personId: match.personId,
        senderId,
        startAt: new Date(booking.start),
        status: "booked",
        uid: booking.uid,
        updatedAt: at,
      })
      .onConflictDoNothing({ target: meetingTable.uid })
      .returning({ id: meetingTable.id });
    if (!row) {
      return;
    }
    await recordEvent(tx, {
      at,
      dedupeKey: `cal:${booking.uid}:${match.personId}`,
      payload: {
        ...answers,
        booked_at: booking.bookedAt,
        link_at: reached?.linkAt?.toISOString() ?? null,
        meeting: row.id,
        start: booking.start,
        // A call from before the calendar was first read is stored without a note.
        ...(past ? { noted: true } : {}),
      },
      personId: match.personId,
      source: "cal",
      type: "meeting.booked",
    });
  });
  deps.log(
    `person ${match.personId} booked a call with ${host.id} for ${booking.start} (matched by ${match.by})`
  );
};

const changeMeeting = (
  deps: Deps,
  row: MeetingRow,
  change: {
    readonly booking: CalBooking;
    readonly fields: Partial<typeof meetingTable.$inferInsert>;
    readonly key: string;
    readonly type: "meeting.cancelled" | "meeting.moved";
  }
): Promise<void> =>
  deps.db.transaction(async (tx) => {
    const at = deps.now();
    await tx
      .update(meetingTable)
      .set({ ...change.fields, updatedAt: at })
      .where(eq(meetingTable.id, row.id));
    if (row.status === "wrong") {
      return;
    }
    await recordEvent(tx, {
      at,
      dedupeKey: change.key,
      payload: {
        by: change.booking.changedBy ?? null,
        meeting: row.id,
        was: row.startAt.toISOString(),
        ...(row.startAt <= at && row.status === "booked"
          ? { noted: true }
          : {}),
      },
      personId: row.personId,
      source: "cal",
      type: change.type,
    });
    deps.log(`call #${row.id} with person ${row.personId}: ${change.type}`);
  });

/** Brings a stored call up to date with its booking. */
const updateMeeting = async (
  deps: Deps,
  row: MeetingRow,
  booking: CalBooking
): Promise<void> => {
  if (booking.status === "accepted") {
    const status: MeetingStatus = row.status === "wrong" ? "wrong" : "booked";
    const moved = row.startAt.toISOString() !== booking.start;
    const fields = {
      cancelledAt: null,
      endAt: new Date(booking.end),
      startAt: new Date(booking.start),
      status,
      uid: booking.uid,
    };
    if (moved) {
      await changeMeeting(deps, row, {
        booking,
        fields: { ...fields, movedAt: deps.now() },
        key: `cal:moved:${booking.uid}:${booking.start}`,
        type: "meeting.moved",
      });
    } else if (row.uid !== booking.uid || row.status === "cancelled") {
      await deps.db
        .update(meetingTable)
        .set({ ...fields, updatedAt: deps.now() })
        .where(eq(meetingTable.id, row.id));
    }
    return;
  }
  const off = booking.status === "cancelled" || booking.status === "rejected";
  if (off && row.status === "booked") {
    await changeMeeting(deps, row, {
      booking,
      fields: {
        cancelledAt: deps.now(),
        status: "cancelled",
        uid: booking.uid,
      },
      key: `cal:cancelled:${booking.uid}`,
      type: "meeting.cancelled",
    });
  }
};

/** Nobody moves a call more often than this between two looks. */
const MOVES_MAX = 10;

/** The booking a moved one ended up as, or undefined when that can't be found. */
const latestOf = async (
  deps: Deps,
  cal: SenderCal,
  booking: CalBooking,
  moves = 0
): Promise<CalBooking | undefined> => {
  if (!booking.movedTo) {
    return booking;
  }
  const next =
    moves < MOVES_MAX
      ? await deps.cal?.booking(booking.movedTo, cal.connection)
      : undefined;
  return next && latestOf(deps, cal, next, moves + 1);
};

/**
 * Takes in a booking as it is now: a lead's new call, a change to a stored one, or nothing.
 *
 * @param deps - Engine dependencies.
 * @param host - The sender whose calendar it is on.
 * @param booking - The booking.
 * @param known - Who it is with, when a person said so.
 */
export const applyBooking = async (
  deps: Deps,
  host: SenderRow,
  booking: CalBooking,
  known?: number
): Promise<void> => {
  const { cal } = host.config;
  if (!cal) {
    return;
  }
  const uids = [booking.uid, booking.movedFrom].filter((u) => u !== undefined);
  const [row] = await deps.db
    .select()
    .from(meetingTable)
    .where(inArray(meetingTable.uid, uids))
    .limit(1);
  if (row && known && row.personId !== known) {
    await deps.db.delete(meetingTable).where(eq(meetingTable.id, row.id));
  } else if (row) {
    const latest = await latestOf(deps, cal, booking);
    if (latest) {
      await updateMeeting(deps, row, latest);
    }
    return;
  }
  // A moved booking that is nobody's yet is judged by the booking that replaced it.
  if (booking.status !== "accepted" || booking.movedTo) {
    return;
  }
  const match: Match | undefined = known
    ? { by: "hand", guest: booking.attendees[0]?.name, personId: known }
    : await matchBooking(deps, cal, booking);
  if (match) {
    await newMeeting(deps, host, cal, booking, match);
  }
};

/**
 * The senders whose calendar leads book on.
 *
 * @param deps - Database.
 * @returns The senders with `config.cal`, whether or not they are sending.
 */
export const calHosts = async (
  deps: Pick<Deps, "db">
): Promise<(SenderRow & { config: { cal: SenderCal } })[]> => {
  const rows = await deps.db
    .select()
    .from(senderTable)
    .where(sql`${senderTable.config} -> 'cal' IS NOT NULL`)
    .orderBy(senderTable.id);
  return rows as (SenderRow & { config: { cal: SenderCal } })[];
};

/**
 * Handles a webhook event: reads the booking it names. The row is only its id, and goes once it is read
 * when no lead's call has that id.
 *
 * @param deps - Engine dependencies.
 * @param host - The sender whose calendar it is on.
 * @param row - The stored event.
 */
export const bookingChanged = async (
  deps: Deps,
  host: SenderRow,
  row: InboundRow
): Promise<void> => {
  await kvSet(deps.db, CAL_HOOK_AT, deps.now().toISOString());
  const { uid } = row.payload;
  if (typeof uid !== "string" || !host.config.cal) {
    return;
  }
  if (!deps.cal) {
    throw new Error("Cal is not set up here");
  }
  const booking = await deps.cal.booking(uid, host.config.cal.connection);
  if (booking) {
    await applyBooking(deps, host, booking);
  }
  const [kept] = await deps.db
    .select({ id: meetingTable.id })
    .from(meetingTable)
    .where(eq(meetingTable.uid, uid))
    .limit(1);
  if (!kept) {
    await deps.db.delete(inboundTable).where(eq(inboundTable.id, row.id));
  }
};

const pollKey = (host: Pick<SenderRow, "id">) => `sync:cal:${host.id}`;

/**
 * Reads what changed on the hosts' calendars since the last read.
 *
 * @remarks
 * A calendar that can't be read is an error to report, never a reason to hold sends: the only risk is an
 * answer that offers a call to someone who just booked one.
 *
 * @param deps - Engine dependencies.
 * @param errors - Where to report what failed.
 * @param force - Read now, however recent the last read.
 */
export const syncMeetings = async (
  deps: Deps,
  errors: string[],
  force = false
): Promise<void> => {
  const channel = deps.cal;
  if (!channel) {
    return;
  }
  await inSeries(await calHosts(deps), async (host) => {
    const at = deps.now();
    const last = await kvGet(deps.db, pollKey(host));
    const every = (await kvGet(deps.db, CAL_HOOK_AT))
      ? POLL_COVERED_MINUTES
      : POLL_MINUTES;
    if (last && !force && addMinutes(new Date(last), every) > at) {
      return;
    }
    const since = last
      ? addMinutes(new Date(last), -OVERLAP_MINUTES)
      : addDays(at, -FIRST_LOOK_DAYS);
    try {
      const bookings = await channel.changedBookings(
        since.toISOString(),
        host.config.cal.connection
      );
      await inSeries(bookings, (b) => applyBooking(deps, host, b));
      await kvSet(deps.db, pollKey(host), at.toISOString());
    } catch (error) {
      const message = `calendar of ${host.id}: ${(error as Error).message}`;
      errors.push(message);
      deps.log(message);
    }
  });
};

const cityOf = (zone: string): string =>
  zone.split("/").at(-1)?.replaceAll("_", " ") ?? zone;

const dayFormat = (zone: string) =>
  new Intl.DateTimeFormat("en-US", {
    day: "numeric",
    month: "short",
    timeZone: zone,
    weekday: "short",
  });

const timeFormat = (zone: string) =>
  new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: zone,
  });

const NARROW_SPACE = / /g;

const dayAndTime = (at: Date, zone: string): { day: string; time: string } => ({
  day: dayFormat(zone).format(at),
  time: timeFormat(zone).format(at).replace(NARROW_SPACE, " "),
});

/**
 * A moment as someone there would say it, e.g. "Fri, Dec 4 at 3:00 PM New York time".
 *
 * @param at - The moment.
 * @param zone - An IANA zone.
 * @returns The text.
 */
export const callTime = (at: Date, zone: string): string => {
  const { day, time } = dayAndTime(at, zone);
  return `${day} at ${time} ${cityOf(zone)} time`;
};

/** How long after a call, or after one was cancelled, drafts still need to know of it. */
const REMEMBER_DAYS = 60;

/**
 * The call to keep in mind when writing to someone: the next one, else the latest they had, else one
 * that was cancelled.
 *
 * @param deps - Database and clock.
 * @param person - The lead.
 * @param zone - The zone to say its time in.
 * @returns The call, or undefined when there is none.
 */
export const callWith = async (
  deps: Pick<Deps, "db" | "now">,
  person: Pick<PersonRow, "fullName" | "id">,
  zone: string
): Promise<CallFact | undefined> => {
  const at = deps.now();
  const rows = await deps.db
    .select({ host: senderTable.owner, meeting: meetingTable })
    .from(meetingTable)
    .innerJoin(senderTable, eq(senderTable.id, meetingTable.hostId))
    .where(
      and(
        eq(meetingTable.personId, person.id),
        ne(meetingTable.status, "wrong"),
        or(
          gte(meetingTable.endAt, addDays(at, -REMEMBER_DAYS)),
          gte(meetingTable.cancelledAt, addDays(at, -REMEMBER_DAYS))
        )
      )
    )
    .orderBy(meetingTable.startAt);
  const booked = rows.filter((r) => r.meeting.status === "booked");
  const next = booked.find((r) => r.meeting.endAt > at);
  const found = next ?? booked.at(-1) ?? rows.at(-1);
  if (!found) {
    return;
  }
  const { host, meeting } = found;
  let state: CallFact["state"] = next ? "booked" : "past";
  if (meeting.status === "cancelled") {
    state = "cancelled";
  }
  return {
    host,
    state,
    when: callTime(meeting.startAt, zone),
    ...(meeting.matchedBy === "company domain" &&
    meeting.guestName &&
    !couldBe(person.fullName, meeting.guestName)
      ? { colleague: true }
      : {}),
  };
};

/** Free times are offered from this long after now, so an answer that waits for a person still fits. */
const FREE_FROM_HOURS = 12;
const FREE_DAYS = 6;
/** The hours of the lead's day a call may start in. */
const FREE_HOURS = [8, 20] as const;

/**
 * When a call can be booked, in the lead's own time.
 *
 * @param deps - Engine dependencies.
 * @param person - The lead; nothing without a known time zone.
 * @param sender - Who is writing: their own calendar, or else the team's.
 * @returns The free half hours of the coming days, or undefined when there are none to offer.
 */
export const freeTimesFor = async (
  deps: Deps,
  person: Pick<PersonRow, "timezone">,
  sender: Pick<SenderRow, "id">
): Promise<FreeTimes | undefined> => {
  const zone = person.timezone;
  const hosts = zone && deps.cal ? await calHosts(deps) : [];
  const host = hosts.find((h) => h.id === sender.id) ?? hosts[0];
  if (!(zone && host && deps.cal)) {
    return;
  }
  const { cal } = host.config;
  const from = addHours(deps.now(), FREE_FROM_HOURS);
  try {
    const free = await deps.cal.freeTimes(
      { event: cal.event, username: cal.username },
      from,
      addDays(from, FREE_DAYS),
      cal.connection
    );
    const times = free
      .map((at) => new Date(at))
      .filter((at) => {
        const local = localParts(at, zone);
        return (
          at >= from &&
          local.minute % 30 === 0 &&
          local.hour >= FREE_HOURS[0] &&
          local.hour < FREE_HOURS[1]
        );
      })
      .map((at) => ({ at: at.toISOString(), ...dayAndTime(at, zone) }));
    return times.length
      ? {
          host: host.owner,
          link: `${bookingLink(cal)}/${cal.event}`,
          times,
          zone: cityOf(zone),
        }
      : undefined;
  } catch (error) {
    deps.log(
      `could not read free times of ${host.id}: ${(error as Error).message}`
    );
  }
};

/**
 * Whether times a message names can still be booked.
 *
 * @param deps - Engine dependencies.
 * @param times - The times (ISO).
 * @param senderId - Who the message is from.
 * @returns False when one is gone. A calendar that can't be read counts as still free: the link in the
 *   message shows what is.
 */
export const stillFree = async (
  deps: Deps,
  times: readonly string[],
  senderId: string
): Promise<boolean> => {
  const hosts = deps.cal ? await calHosts(deps) : [];
  const host = hosts.find((h) => h.id === senderId) ?? hosts[0];
  const [first, last] = [[...times].sort()[0], [...times].sort().at(-1)];
  if (!(deps.cal && host && first && last)) {
    return true;
  }
  if (first <= deps.now().toISOString()) {
    return false;
  }
  const { cal } = host.config;
  try {
    const free = new Set(
      await deps.cal.freeTimes(
        { event: cal.event, username: cal.username },
        addHours(new Date(first), -1),
        addHours(new Date(last), 1),
        cal.connection
      )
    );
    return times.every((t) => free.has(t));
  } catch (error) {
    deps.log(
      `could not check free times of ${host.id}: ${(error as Error).message}`
    );
    return true;
  }
};

/**
 * Says a call isn't this lead's, so it is never counted or written about again.
 *
 * @remarks
 * What the match stopped stays stopped: a sequence isn't started again on its own.
 *
 * @param deps - Database and clock.
 * @param id - The call.
 * @returns False when there is no such call.
 */
export const dropMeeting = async (
  deps: Pick<Deps, "db" | "now">,
  id: number
): Promise<boolean> => {
  const rows = await deps.db
    .update(meetingTable)
    .set({ status: "wrong", updatedAt: deps.now() })
    .where(eq(meetingTable.id, id))
    .returning({ id: meetingTable.id });
  return rows.length === 1;
};
