import { and, asc, eq, gt, gte, ne, sql } from "drizzle-orm";
import { leadZone } from "#engine/outbound/caps.js";
import {
  eventTable,
  getPerson,
  getSender,
  type MeetingRow,
  meetingTable,
  personTable,
  type SenderRow,
  senderTable,
} from "#engine/outbound/db.js";
import type { Deps } from "#engine/outbound/engine/deps.js";
import { callTime } from "#engine/outbound/engine/meetings.js";

/** What Slack is told about leads' calls: a note when one is booked, moved or cancelled, and a digest line. */

/** The events a call is told by. */
export const CALL_EVENTS = [
  "meeting.booked",
  "meeting.cancelled",
  "meeting.moved",
] as const;

const SLACK_SPECIAL = /[<>&*_~`]/g;

/** What a guest typed, with nothing Slack would act on. */
const plain = (text: string): string =>
  text.replace(SLACK_SPECIAL, "").trim().slice(0, 80);

const firstName = (sender: Pick<SenderRow, "owner">): string =>
  sender.owner.split(" ")[0] ?? sender.owner;

/** A moment each reader sees in their own zone. */
const slackTime = (at: Date): string =>
  `<!date^${Math.floor(at.getTime() / 1000)}^{date_short_pretty} at {time}|${at.toISOString()}>`;

const slackDay = (at: Date): string =>
  `<!date^${Math.floor(at.getTime() / 1000)}^{date_short_pretty}|${at.toISOString().slice(0, 10)}>`;

/** How a booking was found to be theirs, when that could be wrong. */
const matchedText = (
  meeting: MeetingRow,
  owner: SenderRow | undefined,
  linkAt: string | undefined
): string => {
  const as = meeting.guestName ? ` as "${plain(meeting.guestName)}"` : "";
  const how = {
    "company domain": `Booked${as} with an email at their company.`,
    email: "",
    "first name": `Matched by first name: booked${as}, and ${owner ? firstName(owner) : "we"} sent them the link${linkAt ? ` ${slackDay(new Date(linkAt))}` : ""}.`,
    "full name": "Matched by full name.",
    hand: "",
  }[meeting.matchedBy];
  return how
    ? ` ${how} Not them? Run: outbound meetings drop ${meeting.id}.`
    : "";
};

/** What became of answers that were waiting when they booked. */
const answersText = (p: Record<string, unknown>): string => {
  const ids = (list: unknown) =>
    Array.isArray(list) ? list.map((id) => `#${id}`).join(", ") : "";
  const again = ids(p.again);
  const closed = ids(p.closed);
  return [
    again &&
      ` The waiting answer (${again}) is written again, knowing of the call.`,
    closed && ` Closed the waiting answer with a booking link (${closed}).`,
  ]
    .filter(Boolean)
    .join("");
};

/**
 * The note for a call that was booked, moved or cancelled.
 *
 * @param deps - Database.
 * @param e - The event.
 * @param who - The lead, as notes name them.
 * @returns The note and the sender whose channel it goes to, or undefined when there is nothing to say.
 */
export const callNote = async (
  deps: Deps,
  e: { readonly payload: Record<string, unknown>; readonly type: string },
  who: string
): Promise<{ owner?: SenderRow; text: string } | undefined> => {
  const p = e.payload;
  const [meeting] = await deps.db
    .select()
    .from(meetingTable)
    .where(eq(meetingTable.id, Number(p.meeting ?? 0)));
  const host = meeting ? await getSender(deps.db, meeting.hostId) : undefined;
  const person = meeting
    ? await getPerson(deps.db, meeting.personId)
    : undefined;
  if (!(meeting && host && person) || meeting.status === "wrong") {
    return;
  }
  const owner = meeting.senderId
    ? await getSender(deps.db, meeting.senderId)
    : undefined;
  const theirs = callTime(meeting.startAt, leadZone(person, owner ?? host));
  const when = `${slackTime(meeting.startAt)} (${theirs})`;
  const withHost = `with ${firstName(host)}`;
  const was = slackTime(new Date(String(p.was ?? meeting.startAt)));
  let text: string;
  if (e.type === "meeting.booked") {
    const link = typeof p.link_at === "string" ? p.link_at : undefined;
    text = `${who} booked a call ${withHost}: ${when}. Their sequence is stopped.${answersText(p)}${matchedText(meeting, owner, link)}`;
  } else if (e.type === "meeting.moved") {
    const actor = {
      guest: `${who} moved their call ${withHost}`,
      host: `${firstName(host)} moved the call with ${who}`,
    }[String(p.by)];
    text = `${actor ?? `The call ${withHost} and ${who} was moved`} to ${when}. It was ${was}.`;
  } else {
    const actor = {
      guest: `${who} cancelled their call ${withHost}`,
      host: `${firstName(host)} cancelled the call with ${who}`,
    }[String(p.by)];
    text = `${actor ?? `The call ${withHost} and ${who} was cancelled`} (${was}). Nothing goes out on its own; write to them if you want a new time.`;
  }
  return { text, ...(owner ? { owner } : {}) };
};

/** Upcoming calls a digest names. */
const NEXT_MAX = 5;

/**
 * The digest's line on calls.
 *
 * @param deps - Database and clock.
 * @param since - Where the digest's day begins.
 * @returns The line, or undefined when there were none and none are coming.
 */
export const callsLine = async (
  deps: Deps,
  since: Date
): Promise<string | undefined> => {
  const at = deps.now();
  const [counts] = await deps.db
    .select({
      booked: sql<number>`count(*) FILTER (WHERE ${eventTable.type} = 'meeting.booked')::int`,
      cancelled: sql<number>`count(*) FILTER (WHERE ${eventTable.type} = 'meeting.cancelled')::int`,
    })
    .from(eventTable)
    .innerJoin(
      meetingTable,
      sql`${meetingTable.id} = (${eventTable.payload} ->> 'meeting')::int`
    )
    .where(
      and(
        gte(eventTable.receivedAt, since),
        eq(eventTable.source, "cal"),
        ne(meetingTable.status, "wrong")
      )
    );
  const next = await deps.db
    .select({
      at: meetingTable.startAt,
      fullName: personTable.fullName,
      host: senderTable.owner,
    })
    .from(meetingTable)
    .innerJoin(personTable, eq(personTable.id, meetingTable.personId))
    .innerJoin(senderTable, eq(senderTable.id, meetingTable.hostId))
    .where(and(eq(meetingTable.status, "booked"), gt(meetingTable.endAt, at)))
    .orderBy(asc(meetingTable.startAt))
    .limit(NEXT_MAX);
  const booked = Number(counts?.booked ?? 0);
  const cancelled = Number(counts?.cancelled ?? 0);
  if (!(booked || cancelled || next.length)) {
    return;
  }
  const parts = [`${booked} booked`];
  if (cancelled) {
    parts.push(`${cancelled} cancelled`);
  }
  if (next.length) {
    const named = next.map(
      (m) =>
        `${m.fullName} with ${firstName({ owner: m.host })} ${slackTime(m.at)}`
    );
    parts.push(`next: ${named.join("; ")}`);
  }
  return `Calls: ${parts.join(" · ")}`;
};
