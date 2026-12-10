import {
  and,
  asc,
  inArray,
  isNotNull,
  isNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { capsFor, usageLast7Days } from "#engine/outbound/caps.js";
import {
  companyTable,
  enrollmentTable,
  ensureOutboundSchema,
  personTable,
  type SenderRow,
} from "#engine/outbound/db.js";
import { LINKEDIN_FINAL, X_FINAL } from "#engine/outbound/engine/deps.js";
import { routeLeads, type Segment } from "#engine/outbound/route.js";
import { screenPeople } from "#engine/outbound/screen.js";
import { inSeries } from "#engine/outbound/time.js";
import type { AgentDb } from "#lib/grants/config.js";

export interface EnrollOptions {
  /**
   * Enroll people who are also in an active LinkedIn or X sequence on the other channel. Off by
   * default, so nobody hears from us on LinkedIn and X at once.
   */
  readonly crossChannel?: boolean;
  /** Keep rows the list builder flagged (`review_note`), e.g. possible competitors. */
  readonly includeFlagged?: boolean;
  readonly limit: number;
  readonly personIds?: readonly number[];
  /** Saved on each enrolled lead as `data.segment`, so drafts take that segment's angle (route.ts). */
  readonly segment?: Segment;
  readonly sender: SenderRow;
  readonly source?: string;
  readonly tiers?: readonly string[];
  /** Only leads whose derived or hand-set zone is one of these, e.g. one Instantly campaign's region. */
  readonly zones?: readonly string[];
}

const TIER_ORDER = sql`CASE ${personTable.tier} WHEN 'A' THEN 0 WHEN 'D' THEN 1 WHEN 'B' THEN 2 WHEN 'C' THEN 3 ELSE 4 END`;

const filters = (opts: EnrollOptions): SQL[] => {
  const { channel } = opts.sender;
  const where: (SQL | undefined)[] = [
    isNull(personTable.stoppedAt),
    isNull(personTable.repliedAt),
    sql`NOT EXISTS (SELECT 1 FROM outbound_enrollment e WHERE e.person_id = ${personTable.id} AND e.channel = ${channel})`,
    sql`NOT EXISTS (SELECT 1 FROM outbound_enrollment e JOIN outbound_person q ON q.id = e.person_id
        WHERE q.company_id = ${personTable.companyId} AND q.id <> ${personTable.id})`,
    or(isNull(companyTable.id), isNull(companyTable.stoppedAt)),
    sql`NOT EXISTS (SELECT 1 FROM outbound_suppression s WHERE
        (s.kind = 'email' AND s.value = ${personTable.email}) OR
        (s.kind = 'linkedin' AND s.value = ${personTable.linkedinSlug}) OR
        (s.kind = 'domain' AND s.value = ${companyTable.domain}))`,
    {
      email: isNotNull(personTable.email),
      linkedin: isNotNull(personTable.linkedinSlug),
      x: isNotNull(personTable.xHandle),
    }[channel],
  ];
  if (channel === "x") {
    where.push(sql`NOT EXISTS (SELECT 1 FROM outbound_suppression s WHERE
        s.kind = 'x' AND s.value = ${personTable.xHandle})`);
  }
  if (!opts.crossChannel && channel !== "email") {
    // One social channel at a time: someone in a running LinkedIn sequence isn't started on X, and
    // the other way round. Finished sequences don't count.
    const other = channel === "x" ? "linkedin" : "x";
    where.push(sql`NOT EXISTS (SELECT 1 FROM outbound_enrollment e WHERE e.person_id = ${personTable.id}
        AND e.channel = ${other} AND e.state NOT IN (${sql.join(
          [...ACTIVE_END].map((st) => sql`${st}`),
          sql`, `
        )}))`);
  }
  if (!opts.includeFlagged) {
    where.push(sql`coalesce(${personTable.data} ->> 'review_note', '') = ''`);
  }
  if (opts.tiers?.length) {
    where.push(
      inArray(
        personTable.tier,
        opts.tiers.map((t) => t.toUpperCase())
      )
    );
  }
  if (opts.source) {
    where.push(sql`${personTable.source} = ${opts.source}`);
  }
  if (opts.zones?.length) {
    where.push(inArray(personTable.timezone, [...opts.zones]));
  }
  if (opts.personIds?.length) {
    where.push(inArray(personTable.id, [...opts.personIds]));
  }
  return where.filter((w): w is SQL => w !== undefined);
};

/** States in which a LinkedIn or X sequence has ended. */
const ACTIVE_END = new Set([...LINKEDIN_FINAL, ...X_FINAL]);

/** LinkedIn states that still need an invite or a first message from the sender. */
const WAITING_TO_START = ["queued", "resolved"];

/**
 * How many more people a LinkedIn sender can start without a queue piling up: invites left under the
 * seven-day cap, less the people already enrolled and waiting for their first touch.
 *
 * @remarks
 * Enrolling more than a sender can work only ages the queue, and a lead resolved today and invited in
 * three weeks gets a stale message. An email sender's room is its daily add cap.
 *
 * @param db - The database.
 * @param sender - The sender.
 * @param at - The current time.
 * @returns The number to enroll now, zero or more.
 */
export const enrollCapacity = async (
  db: AgentDb,
  sender: SenderRow,
  at: Date
): Promise<number> => {
  await ensureOutboundSchema(db);
  const caps = capsFor(sender, at);
  if (sender.channel === "email") {
    return caps.emailAdds;
  }
  if (sender.channel === "x") {
    // A week of first DMs and public replies, less the people still waiting for their first touch.
    const [waiting] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(enrollmentTable)
      .where(
        and(
          sql`${enrollmentTable.senderId} = ${sender.id}`,
          inArray(enrollmentTable.state, WAITING_TO_START)
        )
      );
    return Math.max(0, (caps.dms + caps.posts) * 5 - Number(waiting?.n ?? 0));
  }
  const weekLeft =
    caps.invites7d - (await usageLast7Days(db, sender, "invites", at));
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(enrollmentTable)
    .where(
      and(
        sql`${enrollmentTable.senderId} = ${sender.id}`,
        inArray(enrollmentTable.state, WAITING_TO_START)
      )
    );
  return Math.max(
    0,
    Math.min(weekLeft, caps.invites * 7) - Number(row?.n ?? 0)
  );
};

/** People who may be enrolled, best tiers first, at most one per company. */
const candidatesFor = async (
  db: AgentDb,
  opts: EnrollOptions
): Promise<
  { companyId: number | null; id: number; title: string | null }[]
> => {
  const candidates = await db
    .select({
      companyId: personTable.companyId,
      id: personTable.id,
      title: personTable.title,
    })
    .from(personTable)
    .leftJoin(companyTable, sql`${companyTable.id} = ${personTable.companyId}`)
    .where(and(...filters(opts)))
    .orderBy(TIER_ORDER, asc(personTable.id))
    .limit(opts.limit);
  const seenCompanies = new Set<number>();
  return candidates.filter((c) => {
    if (c.companyId === null) {
      return true;
    }
    if (seenCompanies.has(c.companyId)) {
      return false;
    }
    seenCompanies.add(c.companyId);
    return true;
  });
};

/**
 * Picks people to work on one channel.
 *
 * @remarks
 * Not enrolled on that channel yet, not stopped or suppressed, at most one person per company across
 * all channels, best tiers first. The screen runs first, so shared mailboxes and leads whose research
 * says weak fit or acquired carry a `review_note` and stay out unless `includeFlagged` is set.
 *
 * @param db - The database.
 * @param opts - Sender, filters and limit.
 * @param at - The current time.
 * @returns The new enrollment ids.
 */
export const enroll = async (
  db: AgentDb,
  opts: EnrollOptions,
  at: Date
): Promise<number[]> => {
  await ensureOutboundSchema(db);
  await screenPeople(db);
  const picked = await candidatesFor(db, opts);
  if (!picked.length) {
    return [];
  }
  const rows = await db
    .insert(enrollmentTable)
    .values(
      picked.map((c) => ({
        channel: opts.sender.channel,
        createdAt: at,
        personId: c.id,
        senderId: opts.sender.id,
        state: "queued",
        stepDueAt: at,
        updatedAt: at,
      }))
    )
    .returning({ id: enrollmentTable.id });
  if (opts.segment) {
    await db
      .update(personTable)
      .set({
        data: sql`${personTable.data} || ${JSON.stringify({ segment: opts.segment })}::jsonb`,
      })
      .where(
        inArray(
          personTable.id,
          picked.map((c) => c.id)
        )
      );
  }
  return rows.map((r) => r.id);
};

/** Options for splitting leads across LinkedIn senders. */
export interface SplitOptions extends Omit<EnrollOptions, "limit" | "sender"> {
  /** At most this many in total; unset, what the senders have room for this week. */
  readonly limit?: number;
  /** The senders to split across: enabled LinkedIn senders that aren't paused. */
  readonly senders: readonly SenderRow[];
}

/**
 * Enrolls leads across several LinkedIn senders at once: each lead goes to a sender that prefers its
 * persona and has room this week (`routeLeads`), else to the sender with the most room.
 *
 * @param db - The database.
 * @param opts - Senders, filters and an optional total limit.
 * @param at - The current time.
 * @returns How many were enrolled with each sender.
 */
export const enrollAcrossSenders = async (
  db: AgentDb,
  opts: SplitOptions,
  at: Date
): Promise<Map<string, number>> => {
  await ensureOutboundSchema(db);
  await screenPeople(db);
  const senders = opts.senders.filter((s) => s.channel === "linkedin");
  const [first] = senders;
  const done = new Map<string, number>();
  if (!first) {
    return done;
  }
  const room = new Map<string, number>();
  await Promise.all(
    senders.map(async (s) => {
      room.set(s.id, await enrollCapacity(db, s, at));
    })
  );
  const total = Math.min(
    opts.limit ?? Number.POSITIVE_INFINITY,
    [...room.values()].reduce((a, b) => a + b, 0)
  );
  if (total <= 0) {
    return done;
  }
  const leads = await candidatesFor(db, {
    ...opts,
    limit: total * 3,
    sender: first,
  });
  const split = routeLeads(leads.slice(0, total), senders, room);
  await inSeries(senders, async (s) => {
    const ids = split.get(s.id) ?? [];
    const enrolled = ids.length
      ? await enroll(
          db,
          { ...opts, limit: ids.length, personIds: ids, sender: s },
          at
        )
      : [];
    done.set(s.id, enrolled.length);
  });
  return done;
};
