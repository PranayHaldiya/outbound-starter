import { and, eq, inArray, sql } from "drizzle-orm";
import {
  type PersonRow,
  type SenderRow,
  type SendWindow,
  usageTable,
} from "#engine/outbound/db.js";
import {
  lastLocalDays,
  localParts,
  weeksSince,
} from "#engine/outbound/time.js";
import { DEFAULT_LEAD_TIMEZONE } from "#engine/outbound/timezone.js";
import type { AgentDb } from "#lib/grants/config.js";

/**
 * Caps per LinkedIn account, lower than Unipile suggests because Unipile enforces nothing itself.
 * Weeks 1 / 2 / 3+ of the sender's ramp.
 */
const RAMP = {
  dms: [15, 25, 30],
  invites: [5, 10, 15],
};
const INVITES_PER_7_DAYS = 80;
/** Paid InMails per rolling seven days: Classic Premium gets about 15 credits a month. */
const INMAILS_PER_7_DAYS = 5;
const PROFILE_READS_PER_DAY = 60;
/** Leads added to an Instantly campaign per day; Instantly paces the sends. */
const EMAIL_ADDS_PER_DAY = 50;
/**
 * X, per account a day (the team, 11-25): 15 DMs from a personal account, and a few public
 * replies so the account doesn't read as a bot. No ramp: X has no invite step to warm up.
 */
const X_DMS_PER_DAY = 15;
const X_POSTS_PER_DAY = 5;

export type UsageKind =
  | "invites"
  | "dms"
  | "reads"
  | "emailAdds"
  | "inmails"
  | "posts";

export interface Caps {
  readonly dms: number;
  readonly emailAdds: number;
  /** Paid InMails have no daily cap of their own, only the seven-day one. */
  readonly inmails: number;
  readonly inmails7d: number;
  readonly invites: number;
  readonly invites7d: number;
  /** Public posts (X replies). */
  readonly posts: number;
  readonly reads: number;
}

/**
 * Today's caps for a sender. Ramp weeks turn over at the sender's own local midnight.
 *
 * @param sender - The sender.
 * @param at - The current time.
 * @returns The caps, with the sender's overrides applied.
 */
export const capsFor = (sender: SenderRow, at: Date): Caps => {
  const week = Math.min(
    weeksSince(sender.rampStart, localParts(at, sender.timezone).day),
    2
  );
  const overrides = sender.config.caps ?? {};
  const x = sender.channel === "x";
  return {
    dms: overrides.dms ?? (x ? X_DMS_PER_DAY : (RAMP.dms[week] ?? 0)),
    emailAdds: overrides.emailAdds ?? EMAIL_ADDS_PER_DAY,
    inmails: Number.POSITIVE_INFINITY,
    inmails7d: overrides.inmails7d ?? INMAILS_PER_7_DAYS,
    invites: overrides.invites ?? RAMP.invites[week] ?? 0,
    invites7d: overrides.invites7d ?? INVITES_PER_7_DAYS,
    posts: overrides.posts ?? (x ? X_POSTS_PER_DAY : 0),
    reads: overrides.reads ?? PROFILE_READS_PER_DAY,
  };
};

/** How many of `kind` the sender used on its own local day. */
export const usageToday = async (
  db: AgentDb,
  sender: SenderRow,
  kind: UsageKind,
  at: Date
): Promise<number> => {
  const { day } = localParts(at, sender.timezone);
  const [row] = await db
    .select({ count: usageTable.count })
    .from(usageTable)
    .where(
      and(
        eq(usageTable.senderId, sender.id),
        eq(usageTable.day, day),
        eq(usageTable.kind, kind)
      )
    );
  return row?.count ?? 0;
};

/** How many of `kind` the sender used over its last seven local days. */
export const usageLast7Days = async (
  db: AgentDb,
  sender: SenderRow,
  kind: UsageKind,
  at: Date
): Promise<number> => {
  const days = lastLocalDays(at, sender.timezone, 7);
  const [row] = await db
    .select({ total: sql<number>`coalesce(sum(${usageTable.count}), 0)::int` })
    .from(usageTable)
    .where(
      and(
        eq(usageTable.senderId, sender.id),
        eq(usageTable.kind, kind),
        inArray(usageTable.day, days)
      )
    );
  return Number(row?.total ?? 0);
};

/** Counts `n` of `kind` against the sender's local day. */
export const addUsage = async (
  db: AgentDb,
  sender: SenderRow,
  /** `chatReads` (a chat's messages read; Unipile allows about 100 a day) is counted, not capped here. */
  kind: UsageKind | "chatReads",
  at: Date,
  n = 1
): Promise<void> => {
  const { day } = localParts(at, sender.timezone);
  await db
    .insert(usageTable)
    .values({ count: n, day, kind, senderId: sender.id })
    .onConflictDoUpdate({
      set: { count: sql.raw("outbound_usage.count + excluded.count") },
      target: [usageTable.senderId, usageTable.day, usageTable.kind],
    });
};

/** The kinds held under a rolling seven-day cap as well as a daily one. */
const WEEKLY_CAP: Partial<Record<UsageKind, (caps: Caps) => number>> = {
  inmails: (caps) => caps.inmails7d,
  invites: (caps) => caps.invites7d,
};

/**
 * How many more of `kind` the sender may do today.
 *
 * @remarks
 * Invites and paid InMails are also held under their rolling seven-day caps.
 */
export const remaining = async (
  db: AgentDb,
  sender: SenderRow,
  kind: UsageKind,
  at: Date
): Promise<number> => {
  const caps = capsFor(sender, at);
  const today = caps[kind] - (await usageToday(db, sender, kind, at));
  const weekly = WEEKLY_CAP[kind]?.(caps);
  if (weekly === undefined) {
    return Math.max(0, today);
  }
  const week = weekly - (await usageLast7Days(db, sender, kind, at));
  return Math.max(0, Math.min(today, week));
};

/** A sender's window with its defaults filled in. */
export interface ResolvedWindow {
  readonly days: readonly number[];
  readonly hours: readonly [number, number];
  readonly mode: "lead" | "sender";
}

/** 09:00 to 17:00, Monday to Friday, in each lead's own time zone. */
export const DEFAULT_WINDOW: ResolvedWindow = {
  days: [1, 2, 3, 4, 5],
  hours: [9, 17],
  mode: "lead",
};

/**
 * The sender's send window with defaults.
 *
 * @param sender - The sender.
 * @returns Mode, hours and days.
 */
export const windowOf = (sender: Pick<SenderRow, "config">): ResolvedWindow => {
  const w: SendWindow = sender.config.window ?? {};
  return {
    days: w.days ?? DEFAULT_WINDOW.days,
    hours: w.hours ?? DEFAULT_WINDOW.hours,
    mode: w.mode ?? DEFAULT_WINDOW.mode,
  };
};

/**
 * Whether a zone's wall clock is inside a window's hours and days right now.
 *
 * @param window - The window.
 * @param timeZone - The zone to read the clock in.
 * @param at - The current time.
 * @returns True inside `[start, end)` on an allowed weekday.
 */
export const openIn = (
  window: ResolvedWindow,
  timeZone: string,
  at: Date
): boolean => {
  const local = localParts(at, timeZone);
  const hour = local.hour + local.minute / 60;
  const [start, end] = window.hours;
  return window.days.includes(local.weekday) && hour >= start && hour < end;
};

/**
 * The zone a lead's window is read in: their own, else the sender's default for leads, else New York.
 *
 * @param person - The lead.
 * @param sender - The sender working them.
 * @returns An IANA zone.
 */
export const leadZone = (
  person: Pick<PersonRow, "timezone">,
  sender: Pick<SenderRow, "config">
): string =>
  person.timezone ??
  sender.config.default_lead_timezone ??
  DEFAULT_LEAD_TIMEZONE;

/**
 * Answers to a lead who wrote to us. They go out whenever they are approved, any hour and any day: the
 * lead is likely still in the chat, and an answer kept for Monday morning finds them gone (the team, 12-06).
 * A `sender`-mode sender's own hours still gate everything it does.
 */
export const ANYTIME_KINDS: ReadonlySet<string> = new Set([
  "reply",
  "x_answer",
]);

/**
 * Whether a touch to this lead may go out now under the sender's window.
 *
 * @param sender - The sender.
 * @param person - The lead.
 * @param at - The current time.
 * @returns In `lead` mode, whether the lead's own working hours are on; in `sender` mode, the sender's.
 */
export const leadInWindow = (
  sender: SenderRow,
  person: Pick<PersonRow, "timezone">,
  at: Date
): boolean => {
  const window = windowOf(sender);
  const zone =
    window.mode === "sender" ? sender.timezone : leadZone(person, sender);
  return openIn(window, zone, at);
};

/**
 * Whether the sender's own hours are on, which gates every action in `sender` mode.
 *
 * @param sender - The sender.
 * @param at - The current time.
 * @returns True in `lead` mode (each lead's window decides), else whether the sender's hours are on.
 */
export const senderWindowOpen = (sender: SenderRow, at: Date): boolean => {
  const window = windowOf(sender);
  return window.mode === "lead" || openIn(window, sender.timezone, at);
};
