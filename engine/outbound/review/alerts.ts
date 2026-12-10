import { createHash } from "node:crypto";
import { and, asc, eq, gte, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { ProfileViews } from "#engine/outbound/channels/types.js";
import {
  enrollmentTable,
  eventTable,
  kvGet,
  kvSet,
  personTable,
  reviewTable,
  type SenderRow,
  senderTable,
  type TouchKind,
  touchTable,
} from "#engine/outbound/db.js";
import type { Deps } from "#engine/outbound/engine/deps.js";
import { callsLine } from "#engine/outbound/review/calls.js";
import type { ReviewLane } from "#engine/outbound/review/slack.js";
import { addHours, inSeries, localParts } from "#engine/outbound/time.js";

/**
 * Alerts and the daily digest, posted in the review channel.
 *
 * @remarks
 * Alerts cover what stops sends without anyone seeing it: a sender paused after a LinkedIn limit, a
 * LinkedIn account that Unipile reports as disconnected, errored or locked, and an engine error that
 * comes back on a second run. Each alert posts once and again after a day if the problem is still
 * there. The digest goes out once a day after the lane's digest hour and sums up the last 24 hours.
 * A post that fails is retried on the next run; it never stops the engine.
 */

/** What one notify pass did. */
export interface NotifyReport {
  alerts: number;
  digest: boolean;
  errors: string[];
}

export const emptyNotifyReport = (): NotifyReport => ({
  alerts: 0,
  digest: false,
  errors: [],
});

/** Errors one engine step reported, to alert on if they come back. */
export interface StepErrors {
  readonly messages: readonly string[];
  readonly where: string;
}

const ACCOUNT_CHECK_MINUTES = 30;
const REPEAT_HOURS = 24;
/** An error alerts when it shows up again within this long. */
const RECUR_HOURS = 1;
const HOUR = 3_600_000;
const DIGITS = /\d+/g;
const DIGEST_KEY = "digest:last";

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const firstName = (owner: string): string => owner.split(" ")[0] || owner;

/**
 * A moment as the people in the channel read it: "Nov 3, 09:12 GMT+5:30".
 *
 * @param at - The moment.
 * @param lane - The lane; its digest zone, else UTC.
 */
const when = (at: Date, lane: ReviewLane): string =>
  at.toLocaleString("en-US", {
    day: "numeric",
    hour: "2-digit",
    hour12: false,
    minute: "2-digit",
    month: "short",
    timeZone: lane.digest?.timeZone ?? "UTC",
    timeZoneName: "short",
  });

/** Posts one top-level message; false when Slack refused it, so the caller tries again next run. */
const post = async (
  deps: Deps,
  lane: ReviewLane,
  text: string,
  report: NotifyReport
): Promise<boolean> => {
  try {
    await lane.slack.post(lane.channel, text);
    return true;
  } catch (error) {
    report.errors.push(`post: ${errorMessage(error)}`);
    deps.log(`alert not posted (${errorMessage(error)}): ${text}`);
    return false;
  }
};

const parse = <T>(value: string | undefined): T | undefined => {
  if (!value) {
    return;
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
};

/** One alert for each time a sender was paused after a LinkedIn limit. */
const limitAlerts = async (
  deps: Deps,
  lane: ReviewLane,
  report: NotifyReport
): Promise<void> => {
  const events = await deps.db
    .select()
    .from(eventTable)
    .where(
      and(
        eq(eventTable.type, "sender.limit"),
        sql`NOT (${eventTable.payload} ? 'noted')`
      )
    )
    .orderBy(asc(eventTable.id))
    .limit(20);
  await inSeries(events, async (e) => {
    const id = String(e.payload.sender ?? "");
    const [s] = await deps.db
      .select()
      .from(senderTable)
      .where(eq(senderTable.id, id));
    const until = s?.pausedUntil ? when(s.pausedUntil, lane) : "later";
    const said = String(e.payload.message ?? "").slice(0, 200);
    const text = `*${s?.owner ?? id}'s LinkedIn is paused until ${until}.* LinkedIn pushed back on a send ("${said}"), so nothing goes out from this account until then. To resume sooner, ask the review bot in a thread here.`;
    if (await post(deps, lane, text, report)) {
      report.alerts += 1;
      await deps.db
        .update(eventTable)
        .set({
          payload: sql`${eventTable.payload} || '{"noted": true}'::jsonb`,
        })
        .where(eq(eventTable.id, e.id));
    }
  });
};

/** While approval stays needed the hold repeats every hour; the alert doesn't. */
const APPROVAL_ALERT_HOURS = 6;

/**
 * One alert when Corsair asks for a person's approval before the engine's LinkedIn calls.
 *
 * @remarks
 * This is the link's mode, not LinkedIn: nothing reached LinkedIn and no limit was hit. Every sender
 * is held at once, so they share one post, and it isn't repeated for six hours.
 */
const approvalAlerts = async (
  deps: Deps,
  lane: ReviewLane,
  report: NotifyReport
): Promise<void> => {
  const events = await deps.db
    .select()
    .from(eventTable)
    .where(
      and(
        eq(eventTable.type, "sender.approval"),
        sql`NOT (${eventTable.payload} ? 'noted')`
      )
    )
    .orderBy(asc(eventTable.id))
    .limit(50);
  if (events.length === 0) {
    return;
  }
  const note = () =>
    deps.db
      .update(eventTable)
      .set({ payload: sql`${eventTable.payload} || '{"noted": true}'::jsonb` })
      .where(
        inArray(
          eventTable.id,
          events.map((e) => e.id)
        )
      );
  const [recent] = await deps.db
    .select({ id: eventTable.id })
    .from(eventTable)
    .where(
      and(
        eq(eventTable.type, "sender.approval"),
        sql`${eventTable.payload} ? 'alerted'`,
        gte(eventTable.receivedAt, addHours(deps.now(), -APPROVAL_ALERT_HOURS))
      )
    )
    .limit(1);
  if (recent) {
    await note();
    return;
  }
  const ids = [...new Set(events.map((e) => String(e.payload.sender ?? "")))];
  const senders = await deps.db.select().from(senderTable);
  const names = ids
    .map((id) => senders.find((s) => s.id === id)?.owner ?? id)
    .join(", ");
  const text = `*Corsair is asking for approval before LinkedIn sends go out* (${names}). The link the engine uses is on a mode stricter than open, so every invite and message waits for a person. Set the link back to open on hub.corsair.dev/me (the lock on the link), and the engine tries again within the hour. Nothing reached LinkedIn and no limit was hit.`;
  if (await post(deps, lane, text, report)) {
    report.alerts += 1;
    await deps.db
      .update(eventTable)
      .set({
        payload: sql`${eventTable.payload} || '{"noted": true, "alerted": true}'::jsonb`,
      })
      .where(
        inArray(
          eventTable.id,
          events.map((e) => e.id)
        )
      );
  }
};

interface AccountMemo {
  readonly alertedAt?: string;
  readonly checkedAt: string;
  readonly status: string;
}

const accountText = (s: SenderRow, status: string): string => {
  const { owner } = s;
  if (status === "disconnected") {
    return `*${owner}'s LinkedIn needs signing in again* (Unipile says disconnected). Nothing goes out from it until then. Ask the review bot in a thread here for a reconnect link and send it to ${firstName(owner)}.`;
  }
  if (status === "locked") {
    return `*${owner}'s LinkedIn is locked in Unipile*, so nothing goes out from it. Check the account in the Unipile dashboard.`;
  }
  return `*${owner}'s LinkedIn has a connection problem* (Unipile says ${status}). Sends from it fail until it clears, and Unipile usually retries on its own. If it lasts, ask Corsair Ops in a thread here for a reconnect link.`;
};

/**
 * Checks each enabled LinkedIn sender's account in Unipile every half hour; alerts when it stops
 * running and again each day it stays down, and says so when it is back.
 */
const accountAlerts = async (
  deps: Deps,
  lane: ReviewLane,
  report: NotifyReport,
  failures: string[]
): Promise<void> => {
  const senders = await deps.db
    .select()
    .from(senderTable)
    .where(
      and(
        eq(senderTable.enabled, true),
        eq(senderTable.channel, "linkedin"),
        isNotNull(senderTable.accountId)
      )
    )
    .orderBy(asc(senderTable.id));
  await inSeries(senders, async (s) => {
    const key = `alert:account:${s.id}`;
    const memo = parse<AccountMemo>(await kvGet(deps.db, key));
    const at = deps.now();
    if (
      memo &&
      at.getTime() - Date.parse(memo.checkedAt) < ACCOUNT_CHECK_MINUTES * 60_000
    ) {
      return;
    }
    let state: { locked: boolean; status: string };
    try {
      state = await deps.linkedin.accountState(s.accountId ?? "");
    } catch (error) {
      failures.push(`${s.id}: ${errorMessage(error)}`);
      return;
    }
    const status = state.locked ? "locked" : state.status.toLowerCase();
    const ok = status === "running";
    const wasOk = !memo || memo.status === "running";
    let alertedAt = memo?.alertedAt;
    if (ok && !wasOk) {
      if (
        await post(
          deps,
          lane,
          `${s.owner}'s LinkedIn is connected again (Unipile says running). Sends pick up on the next run.`,
          report
        )
      ) {
        report.alerts += 1;
      }
      alertedAt = undefined;
    } else if (
      !ok &&
      (wasOk ||
        !alertedAt ||
        at.getTime() - Date.parse(alertedAt) >= REPEAT_HOURS * HOUR) &&
      (await post(deps, lane, accountText(s, status), report))
    ) {
      report.alerts += 1;
      alertedAt = at.toISOString();
    }
    const next: AccountMemo = {
      alertedAt,
      checkedAt: at.toISOString(),
      status,
    };
    await kvSet(deps.db, key, JSON.stringify(next));
  });
};

/** How often each LinkedIn sender's own profile is read to see whether it still has Premium. */
const PREMIUM_CHECK_HOURS = 24;
/** After a failed read, try again sooner. */
const PREMIUM_RETRY_HOURS = 6;

const premiumText = (owner: string, premium: boolean): string =>
  premium
    ? `*${owner}'s LinkedIn now has Premium.* A-tier invites carry a note again, Open Profiles get a free InMail, and A-tier invites nobody accepts get a paid InMail after 10 days.`
    : `*${owner}'s LinkedIn no longer has Premium.* From now on its invites go without a note, Open Profiles get an invite instead of an InMail, and no paid InMails go out. Invites already planned are sent without their note.`;

/**
 * Reads each enabled LinkedIn sender's own profile once a day and keeps `premium` in step with
 * LinkedIn, posting a note when it changes, so notes and InMails follow what the account can do.
 *
 * @remarks
 * Unipile's account record doesn't carry Premium, so this is one profile read (`me`) per sender a
 * day. A failed read is tried again after six hours and never changes the flag.
 */
const premiumRefresh = async (
  deps: Deps,
  lane: ReviewLane,
  report: NotifyReport
): Promise<void> => {
  const senders = await deps.db
    .select()
    .from(senderTable)
    .where(
      and(
        eq(senderTable.enabled, true),
        eq(senderTable.channel, "linkedin"),
        isNotNull(senderTable.accountId)
      )
    )
    .orderBy(asc(senderTable.id));
  await inSeries(senders, async (s) => {
    const key = `premium:${s.id}`;
    const at = deps.now();
    const next = await kvGet(deps.db, key);
    if (next && Date.parse(next) > at.getTime()) {
      return;
    }
    let premium: boolean | undefined;
    try {
      premium = (await deps.linkedin.getProfile(s.accountId ?? "", "me"))
        .isPremium;
    } catch (error) {
      deps.log(`could not read ${s.id}'s own profile: ${errorMessage(error)}`);
      await kvSet(
        deps.db,
        key,
        addHours(at, PREMIUM_RETRY_HOURS).toISOString()
      );
      return;
    }
    await kvSet(deps.db, key, addHours(at, PREMIUM_CHECK_HOURS).toISOString());
    if (premium === undefined || premium === s.premium) {
      return;
    }
    await deps.db
      .update(senderTable)
      .set({ premium })
      .where(eq(senderTable.id, s.id));
    deps.log(`${s.id}: Premium is now ${premium ? "on" : "off"}`);
    if (await post(deps, lane, premiumText(s.owner, premium), report)) {
      report.alerts += 1;
    }
  });
};

/** How often each LinkedIn sender's InMail credits and profile views are read. */
const STATS_CHECK_HOURS = 6;
/** The profile-view period asked for (LinkedIn offers 14, 28, 90 or 365 days). */
const PROFILE_VIEW_DAYS = 28;

/**
 * What the console shows about a LinkedIn account, kept under `stats:<sender id>`. Each part keeps its
 * last good value and the time it was read, so one failed read never blanks it.
 */
export interface AccountStats {
  readonly checkedAt: string;
  readonly inmail?: { readonly at: string; readonly credits: number };
  readonly views?: {
    readonly at: string;
    readonly days: number;
    /** Our leads among the viewers. Other viewers aren't kept. */
    readonly leads: readonly {
      readonly personId: number;
      readonly seenAt: string | null;
    }[];
    readonly total: number | null;
  };
}

/** Matches profile viewers to our leads by LinkedIn id or profile slug. */
const viewersAmongLeads = async (
  deps: Deps,
  views: ProfileViews
): Promise<{ personId: number; seenAt: string | null }[]> => {
  const ids = views.viewers.flatMap((v) =>
    v.providerId ? [v.providerId] : []
  );
  const slugs = views.viewers.flatMap((v) => (v.publicId ? [v.publicId] : []));
  if (ids.length === 0 && slugs.length === 0) {
    return [];
  }
  const people = await deps.db
    .select({
      id: personTable.id,
      providerId: personTable.providerId,
      slug: personTable.linkedinSlug,
    })
    .from(personTable)
    .where(
      or(
        ids.length ? inArray(personTable.providerId, ids) : undefined,
        slugs.length ? inArray(personTable.linkedinSlug, slugs) : undefined
      )
    );
  return people.map((p) => {
    const seen = views.viewers.find(
      (v) =>
        (v.providerId && v.providerId === p.providerId) ||
        (v.publicId && v.publicId === p.slug)
    );
    return { personId: p.id, seenAt: seen?.seenAt?.toISOString() ?? null };
  });
};

/**
 * Reads each enabled LinkedIn sender's InMail credits (Premium only) and who viewed its profile, every
 * six hours, for the outbound console. Two reads per sender; nothing is sent and nothing is posted.
 */
const accountStatsRefresh = async (deps: Deps): Promise<void> => {
  const senders = await deps.db
    .select()
    .from(senderTable)
    .where(
      and(
        eq(senderTable.enabled, true),
        eq(senderTable.channel, "linkedin"),
        isNotNull(senderTable.accountId)
      )
    )
    .orderBy(asc(senderTable.id));
  await inSeries(senders, async (s) => {
    const key = `stats:${s.id}`;
    const at = deps.now();
    const memo = parse<AccountStats>(await kvGet(deps.db, key));
    if (
      memo &&
      at.getTime() - Date.parse(memo.checkedAt) < STATS_CHECK_HOURS * 3_600_000
    ) {
      return;
    }
    const account = s.accountId ?? "";
    let { inmail, views } = memo ?? {};
    if (s.premium) {
      try {
        inmail = {
          at: at.toISOString(),
          credits: await deps.linkedin.inmailCredits(account),
        };
      } catch (error) {
        deps.log(
          `could not read ${s.id}'s InMail credits: ${errorMessage(error)}`
        );
      }
    }
    try {
      const read = await deps.linkedin.profileViews(
        account,
        PROFILE_VIEW_DAYS,
        at
      );
      views = {
        at: at.toISOString(),
        days: PROFILE_VIEW_DAYS,
        leads: await viewersAmongLeads(deps, read),
        total: read.total,
      };
    } catch (error) {
      deps.log(
        `could not read ${s.id}'s profile views: ${errorMessage(error)}`
      );
    }
    const next: AccountStats = {
      checkedAt: at.toISOString(),
      ...(inmail ? { inmail } : {}),
      ...(views ? { views } : {}),
    };
    await kvSet(deps.db, key, JSON.stringify(next));
  });
};

interface ErrorMemo {
  readonly lastSeen: string;
  readonly postedAt?: string;
  readonly seen: number;
}

/** Same error, same key: numbers are blanked so ids and counts don't make every error new. */
const errorKey = (where: string, message: string): string =>
  `alert:error:${createHash("sha256")
    .update(`${where}:${message.replace(DIGITS, "#").slice(0, 300)}`)
    .digest("hex")
    .slice(0, 16)}`;

/**
 * Alerts on engine errors that come back: a one-off network blip stays in the log, an error seen on
 * two runs within the hour is posted, and posted again after a day if it is still happening.
 *
 * @param deps - Engine dependencies; does nothing without `review`.
 * @param steps - The errors each step reported on this run.
 * @param report - Where to count posts and record failures.
 */
export const errorAlerts = async (
  deps: Deps,
  steps: readonly StepErrors[],
  report: NotifyReport
): Promise<void> => {
  const lane = deps.review;
  if (!lane) {
    return;
  }
  const items = steps.flatMap((s) =>
    s.messages.map((message) => ({ message, where: s.where }))
  );
  await inSeries(items, async ({ message, where }) => {
    const key = errorKey(where, message);
    const memo = parse<ErrorMemo>(await kvGet(deps.db, key));
    const at = deps.now();
    const recent =
      memo && at.getTime() - Date.parse(memo.lastSeen) <= RECUR_HOURS * HOUR;
    const seen = recent ? memo.seen + 1 : 1;
    let postedAt = memo?.postedAt;
    const due =
      !postedAt || at.getTime() - Date.parse(postedAt) >= REPEAT_HOURS * HOUR;
    if (
      seen >= 2 &&
      due &&
      (await post(
        deps,
        lane,
        `*Outbound engine error* (${where}, seen on ${seen} runs): ${message.slice(0, 500)}\nThe engine keeps running. This posts again in a day if it doesn't clear.`,
        report
      ))
    ) {
      report.alerts += 1;
      postedAt = at.toISOString();
    }
    const next: ErrorMemo = { lastSeen: at.toISOString(), postedAt, seen };
    await kvSet(deps.db, key, JSON.stringify(next));
  });
};

/**
 * Alerts on a run that threw before it could finish, under the same rule as step errors.
 *
 * @param deps - Engine dependencies.
 * @param error - What the run threw.
 */
export const alertRunFailure = async (
  deps: Deps,
  error: unknown
): Promise<void> => {
  const report = emptyNotifyReport();
  try {
    await errorAlerts(
      deps,
      [{ messages: [errorMessage(error)], where: "run" }],
      report
    );
  } catch (inner) {
    deps.log(`alert on a failed run not posted: ${errorMessage(inner)}`);
  }
};

const SENT_LABELS: Record<string, [string, string]> = {
  dm1: ["first message", "first messages"],
  dm2: ["follow-up", "follow-ups"],
  email_add: ["lead added to email", "leads added to email"],
  inmail: ["free InMail", "free InMails"],
  inmail_paid: ["paid InMail", "paid InMails"],
  invite: ["invite", "invites"],
  reply: ["answer", "answers"],
};

const counted = (count: number, [one, many]: [string, string]): string =>
  `${count} ${count === 1 ? one : many}`;

const ago = (from: Date, to: Date): string => {
  const hours = Math.floor((to.getTime() - from.getTime()) / HOUR);
  if (hours < 1) {
    return "under an hour ago";
  }
  return hours < 48 ? `${hours} h ago` : `${Math.floor(hours / 24)} days ago`;
};

const n = sql<number>`count(*)::int`;

/** "Sent: the founder 12 invites, 3 first messages" for the last 24 hours. */
const sentLine = async (deps: Deps, since: Date): Promise<string> => {
  const rows = await deps.db
    .select({ kind: touchTable.kind, n, owner: senderTable.owner })
    .from(touchTable)
    .innerJoin(senderTable, eq(senderTable.id, touchTable.senderId))
    .where(
      and(
        eq(touchTable.state, "sent"),
        gte(touchTable.doneAt, since),
        inArray(touchTable.kind, Object.keys(SENT_LABELS) as TouchKind[])
      )
    )
    .groupBy(senderTable.owner, touchTable.kind)
    .orderBy(asc(senderTable.owner), asc(touchTable.kind));
  if (!rows.length) {
    return "Sent: nothing";
  }
  const byOwner = new Map<string, string[]>();
  for (const r of rows) {
    const label = SENT_LABELS[r.kind] ?? [r.kind, r.kind];
    byOwner.set(r.owner, [
      ...(byOwner.get(r.owner) ?? []),
      counted(Number(r.n), label),
    ]);
  }
  return `Sent: ${[...byOwner].map(([owner, parts]) => `${owner} ${parts.join(", ")}`).join(" · ")}`;
};

const answersLine = async (deps: Deps, since: Date): Promise<string> => {
  const [row] = await deps.db
    .select({
      accepted: sql<number>`count(*) FILTER (WHERE ${eventTable.type} = 'relation.accepted')::int`,
      interested: sql<number>`count(*) FILTER (WHERE ${eventTable.type} IN ('message.reply', 'email.reply', 'x.reply') AND ${eventTable.payload} -> 'sort' ->> 'type' = 'interested')::int`,
      replies: sql<number>`count(*) FILTER (WHERE ${eventTable.type} IN ('message.reply', 'email.reply', 'x.reply'))::int`,
    })
    .from(eventTable)
    .where(gte(eventTable.receivedAt, since));
  const accepted = Number(row?.accepted ?? 0);
  const replies = Number(row?.replies ?? 0);
  const interested = Number(row?.interested ?? 0);
  return `Accepted: ${accepted} · replies: ${replies}${interested ? ` (${interested} interested)` : ""}`;
};

const waitingLine = async (
  deps: Deps,
  channel: string,
  at: Date
): Promise<string | undefined> => {
  const [open] = await deps.db
    .select({ n, oldest: sql<Date | null>`min(${reviewTable.createdAt})` })
    .from(reviewTable)
    .where(
      and(
        eq(reviewTable.state, "open"),
        eq(reviewTable.channel, channel),
        isNotNull(reviewTable.ts)
      )
    );
  const [approved] = await deps.db
    .select({ n })
    .from(touchTable)
    .where(eq(touchTable.state, "approved"));
  const parts: string[] = [];
  const posts = Number(open?.n ?? 0);
  if (posts) {
    const oldest = open?.oldest ? new Date(open.oldest) : at;
    parts.push(
      `${posts} draft post${posts === 1 ? "" : "s"} here, oldest ${ago(oldest, at)}`
    );
  }
  const ready = Number(approved?.n ?? 0);
  if (ready) {
    parts.push(`${ready} approved, going out in the leads' working hours`);
  }
  return parts.length ? `Waiting on you: ${parts.join(" · ")}` : undefined;
};

const sendersLine = async (
  deps: Deps,
  lane: ReviewLane,
  at: Date
): Promise<string | undefined> => {
  const senders = await deps.db
    .select()
    .from(senderTable)
    .orderBy(asc(senderTable.id));
  const parts = senders.flatMap((s) => {
    if (!s.enabled) {
      return [`${s.id} is disabled`];
    }
    if (s.pausedUntil && s.pausedUntil > at) {
      const network = { email: "email", linkedin: "LinkedIn", x: "X" }[
        s.channel
      ];
      // A pause with no end date is a hand pause: say so instead of "until Dec 31, 9999".
      const open = s.pausedUntil.getUTCFullYear() >= 9000;
      return [
        `${s.owner}'s ${network} paused${open ? "" : ` until ${when(s.pausedUntil, lane)}`}${s.pauseReason ? ` (${s.pauseReason.slice(0, 80)})` : ""}`,
      ];
    }
    return [];
  });
  return parts.length ? `Senders: ${parts.join(" · ")}` : undefined;
};

const problemsLine = async (
  deps: Deps,
  since: Date
): Promise<string | undefined> => {
  const [row] = await deps.db
    .select({
      failed: sql<number>`count(*) FILTER (WHERE ${touchTable.state} = 'failed' AND ${touchTable.doneAt} >= ${since.toISOString()}::timestamptz)::int`,
    })
    .from(touchTable);
  // Named in the post itself: the people reading it are in Slack, not at a terminal.
  const unknown = await deps.db
    .select({
      error: touchTable.error,
      id: touchTable.id,
      kind: touchTable.kind,
      name: personTable.fullName,
    })
    .from(touchTable)
    .innerJoin(enrollmentTable, eq(enrollmentTable.id, touchTable.enrollmentId))
    .innerJoin(personTable, eq(personTable.id, enrollmentTable.personId))
    .where(eq(touchTable.state, "unknown"))
    .orderBy(asc(touchTable.id))
    .limit(5);
  const parts: string[] = [];
  const failed = Number(row?.failed ?? 0);
  if (unknown.length) {
    const list = unknown
      .map(
        (u) =>
          `#${u.id} ${u.kind} to ${u.name}${u.error ? ` (${u.error.slice(0, 60)})` : ""}`
      )
      .join("; ");
    parts.push(
      `${unknown.length} send${unknown.length === 1 ? "" : "s"} with an unknown outcome, not resent: ${list}`
    );
  }
  if (failed) {
    parts.push(`${failed} failed in the last day`);
  }
  return parts.length
    ? `Needs a look: ${parts.join(" · ")}. Ask the review bot in a thread here to check one.`
    : undefined;
};

const pipelineLine = async (deps: Deps): Promise<string | undefined> => {
  const rows = await deps.db
    .select({
      channel: enrollmentTable.channel,
      n,
      state: enrollmentTable.state,
    })
    .from(enrollmentTable)
    .groupBy(enrollmentTable.channel, enrollmentTable.state)
    .orderBy(asc(enrollmentTable.channel), asc(enrollmentTable.state));
  if (!rows.length) {
    return;
  }
  const byChannel = new Map<string, string[]>();
  for (const r of rows) {
    byChannel.set(r.channel, [
      ...(byChannel.get(r.channel) ?? []),
      `${Number(r.n)} ${r.state.replaceAll("_", " ")}`,
    ]);
  }
  const names: Record<string, string> = {
    email: "Email",
    linkedin: "LinkedIn",
  };
  return `Pipeline: ${[...byChannel].map(([c, parts]) => `${names[c] ?? c} ${parts.join(", ")}`).join(" · ")}`;
};

const leadsLine = async (deps: Deps): Promise<string> => {
  const [row] = await deps.db
    .select({
      researched: sql<number>`count(${personTable.research})::int`,
      total: n,
    })
    .from(personTable);
  return `Leads: ${Number(row?.total ?? 0)} imported, ${Number(row?.researched ?? 0)} with research notes`;
};

/**
 * The daily digest's text: the last 24 hours of sends and answers, what waits on a person, paused
 * senders, problems, the pipeline and the lead count.
 *
 * @param deps - Engine dependencies.
 * @param lane - The review lane, for its channel and time zone.
 * @returns Slack mrkdwn.
 */
export const buildDigest = async (
  deps: Deps,
  lane: ReviewLane
): Promise<string> => {
  const at = deps.now();
  const since = addHours(at, -24);
  const zone = lane.digest?.timeZone ?? "UTC";
  const mode = deps.config.live ? "live" : "dry run, nothing really goes out";
  const header = `*Outbound, the last 24 hours* · ${localParts(at, zone).day} · ${mode}${deps.config.enabled ? "" : " · kill switch on"}`;
  const lines = [
    header,
    await sentLine(deps, since),
    await answersLine(deps, since),
    await callsLine(deps, since),
    await waitingLine(deps, lane.channel, at),
    await sendersLine(deps, lane, at),
    await problemsLine(deps, since),
    await pipelineLine(deps),
    await leadsLine(deps),
  ];
  return lines.filter((l): l is string => Boolean(l)).join("\n");
};

/** Posts the digest on the first run at or after the digest hour, once per local day. */
const digestStep = async (
  deps: Deps,
  lane: ReviewLane,
  report: NotifyReport
): Promise<void> => {
  const { digest } = lane;
  if (!digest) {
    return;
  }
  const local = localParts(deps.now(), digest.timeZone);
  if (local.hour < digest.hour) {
    return;
  }
  if ((await kvGet(deps.db, DIGEST_KEY)) === local.day) {
    return;
  }
  if (await post(deps, lane, await buildDigest(deps, lane), report)) {
    report.digest = true;
    await kvSet(deps.db, DIGEST_KEY, local.day);
  }
};

/**
 * One pass of alerts and the digest, after the run's other steps.
 *
 * @remarks
 * Each part catches its own errors, so a failed alert never holds a send.
 *
 * @param deps - Engine dependencies; does nothing without `review`.
 * @param steps - The errors this run's steps reported.
 * @returns What was posted.
 */
export const notifyStep = async (
  deps: Deps,
  steps: readonly StepErrors[]
): Promise<NotifyReport> => {
  const report = emptyNotifyReport();
  const lane = deps.review;
  if (!lane) {
    return report;
  }
  const checks: string[] = [];
  const parts: [string, () => Promise<void>][] = [
    ["limits", () => limitAlerts(deps, lane, report)],
    ["approval", () => approvalAlerts(deps, lane, report)],
    ["accounts", () => accountAlerts(deps, lane, report, checks)],
    ["premium", () => premiumRefresh(deps, lane, report)],
    ["stats", () => accountStatsRefresh(deps)],
    [
      "errors",
      () =>
        errorAlerts(
          deps,
          [...steps, { messages: checks, where: "account check" }],
          report
        ),
    ],
    ["digest", () => digestStep(deps, lane, report)],
  ];
  await inSeries(parts, async ([name, part]) => {
    try {
      await part();
    } catch (error) {
      report.errors.push(`${name}: ${errorMessage(error)}`);
      deps.log(`notify ${name}: ${errorMessage(error)}`);
    }
  });
  return report;
};
