import { and, asc, desc, eq, inArray, lte, sql } from "drizzle-orm";
import {
  capsFor,
  leadInWindow,
  openIn,
  type ResolvedWindow,
  usageLast7Days,
  usageToday,
  windowOf,
} from "#engine/outbound/caps.js";
import {
  enrollmentTable,
  ensureOutboundSchema,
  eventTable,
  kvGet,
  personTable,
  type SenderRow,
  senderTable,
  touchTable,
} from "#engine/outbound/db.js";
import type { OutboundConfig } from "#engine/outbound/engine/deps.js";
import { inSeries } from "#engine/outbound/time.js";
import type { AgentDb } from "#lib/grants/config.js";

/** One count against its cap. */
export interface Used {
  readonly cap: number;
  readonly used: number;
}

/** One sender, as plain data. */
export interface SenderStatus {
  /** The LinkedIn account id, or the X connection name ("Account 3"). */
  readonly accountId: string | null;
  readonly campaignId: string | null;
  readonly channel: "linkedin" | "email" | "x";
  readonly dms: Used;
  readonly emailAdds: Used;
  readonly enabled: boolean;
  readonly id: string;
  readonly invites: Used;
  readonly invites7d: Used;
  readonly owner: string;
  readonly paused: {
    readonly reason: string | null;
    readonly until: string;
  } | null;
  /** Public posts today (X replies). */
  readonly posts: Used;
  readonly premium: boolean;
  readonly reads: Used;
  /** Approved touches that are due but whose lead is outside the send window right now. */
  readonly waitingForWindow: number;
  readonly window: ResolvedWindow & {
    /** In `sender` mode, whether the sender's hours are on now. */
    readonly senderHoursOpen: boolean;
    readonly senderTimezone: string;
  };
}

/** Everything `status` shows, as plain data for a CLI, a tool or a Slack digest. */
export interface OutboundStatus {
  readonly at: string;
  readonly enabled: boolean;
  readonly enrollments: readonly {
    channel: string;
    n: number;
    state: string;
  }[];
  readonly events: readonly {
    at: string;
    person: string | null;
    type: string;
  }[];
  readonly instantly: {
    readonly budget: number;
    readonly remainingInPlan: number | null;
    readonly uploaded: number;
  };
  readonly leadTimezones: readonly { n: number; timezone: string | null }[];
  readonly live: boolean;
  readonly people: number;
  readonly senders: readonly SenderStatus[];
  readonly touches: readonly { kind: string; n: number; state: string }[];
  readonly unknown: readonly {
    error: string | null;
    id: number;
    kind: string;
    person: string;
  }[];
}

const waitingForWindow = async (
  db: AgentDb,
  sender: SenderRow,
  at: Date
): Promise<number> => {
  const due = await db
    .select({ timezone: personTable.timezone })
    .from(touchTable)
    .innerJoin(enrollmentTable, eq(enrollmentTable.id, touchTable.enrollmentId))
    .innerJoin(personTable, eq(personTable.id, enrollmentTable.personId))
    .where(
      and(
        eq(touchTable.senderId, sender.id),
        eq(touchTable.state, "approved"),
        inArray(touchTable.kind, [
          "invite",
          "dm1",
          "dm2",
          "withdraw",
          "resolve",
        ]),
        lte(touchTable.dueAt, at)
      )
    );
  return due.filter((p) => !leadInWindow(sender, p, at)).length;
};

const senderStatus = async (
  db: AgentDb,
  s: SenderRow,
  at: Date
): Promise<SenderStatus> => {
  const caps = capsFor(s, at);
  const window = windowOf(s);
  const used = async (
    kind: "invites" | "dms" | "reads" | "emailAdds" | "posts"
  ) => await usageToday(db, s, kind, at);
  return {
    accountId: s.accountId,
    campaignId: s.campaignId,
    channel: s.channel,
    dms: { cap: caps.dms, used: await used("dms") },
    emailAdds: { cap: caps.emailAdds, used: await used("emailAdds") },
    enabled: s.enabled,
    id: s.id,
    invites: { cap: caps.invites, used: await used("invites") },
    invites7d: {
      cap: caps.invites7d,
      used: await usageLast7Days(db, s, "invites", at),
    },
    owner: s.owner,
    paused:
      s.pausedUntil && s.pausedUntil > at
        ? { reason: s.pauseReason, until: s.pausedUntil.toISOString() }
        : null,
    posts: { cap: caps.posts, used: await used("posts") },
    premium: s.premium,
    reads: { cap: caps.reads, used: await used("reads") },
    waitingForWindow:
      s.channel === "email" ? 0 : await waitingForWindow(db, s, at),
    window: {
      ...window,
      senderHoursOpen: openIn(window, s.timezone, at),
      senderTimezone: s.timezone,
    },
  };
};

/**
 * What the engine is doing: senders and their caps, queues, unknown outcomes, recent events.
 *
 * @param db - The database.
 * @param opts - The current time and the engine's switches.
 * @returns Plain data.
 */
export const outboundStatus = async (
  db: AgentDb,
  opts: { at: Date; config: OutboundConfig }
): Promise<OutboundStatus> => {
  await ensureOutboundSchema(db);
  const { at, config } = opts;
  const senders = await db
    .select()
    .from(senderTable)
    .orderBy(asc(senderTable.channel), asc(senderTable.id));
  const senderRows: SenderStatus[] = [];
  await inSeries(senders, async (s) => {
    senderRows.push(await senderStatus(db, s, at));
  });
  const n = sql<number>`count(*)::int`;
  const enrollments = await db
    .select({
      channel: enrollmentTable.channel,
      n,
      state: enrollmentTable.state,
    })
    .from(enrollmentTable)
    .groupBy(enrollmentTable.channel, enrollmentTable.state)
    .orderBy(asc(enrollmentTable.channel), asc(enrollmentTable.state));
  const touches = await db
    .select({ kind: touchTable.kind, n, state: touchTable.state })
    .from(touchTable)
    .groupBy(touchTable.kind, touchTable.state)
    .orderBy(asc(touchTable.kind), asc(touchTable.state));
  const unknown = await db
    .select({
      error: touchTable.error,
      id: touchTable.id,
      kind: touchTable.kind,
      person: personTable.fullName,
    })
    .from(touchTable)
    .innerJoin(enrollmentTable, eq(enrollmentTable.id, touchTable.enrollmentId))
    .innerJoin(personTable, eq(personTable.id, enrollmentTable.personId))
    .where(eq(touchTable.state, "unknown"))
    .orderBy(asc(touchTable.id));
  const events = await db
    .select({
      at: eventTable.receivedAt,
      person: personTable.fullName,
      type: eventTable.type,
    })
    .from(eventTable)
    .leftJoin(personTable, eq(personTable.id, eventTable.personId))
    .where(
      inArray(eventTable.type, [
        "relation.accepted",
        "message.reply",
        "email.reply",
        "email.bounced",
        "sender.limit",
      ])
    )
    .orderBy(desc(eventTable.id))
    .limit(10);
  const leadTimezones = await db
    .select({ n, timezone: personTable.timezone })
    .from(personTable)
    .groupBy(personTable.timezone)
    .orderBy(desc(n));
  const [people] = await db.select({ n }).from(personTable);
  const remainingInPlan = await kvGet(db, "instantly:remaining_in_plan");
  return {
    at: at.toISOString(),
    enabled: config.enabled,
    enrollments: enrollments.map((r) => ({ ...r, n: Number(r.n) })),
    events: events.map((e) => ({ ...e, at: e.at.toISOString() })),
    instantly: {
      budget: config.instantlyUploadBudget,
      remainingInPlan: remainingInPlan ? Number(remainingInPlan) : null,
      uploaded: Number((await kvGet(db, "instantly:uploaded")) ?? 0),
    },
    leadTimezones: leadTimezones.map((r) => ({ ...r, n: Number(r.n) })),
    live: config.live,
    people: Number(people?.n ?? 0),
    senders: senderRows,
    touches: touches.map((r) => ({ ...r, n: Number(r.n) })),
    unknown,
  };
};

const used = (u: Used) => `${u.used}/${u.cap}`;

const windowText = (s: SenderStatus): string => {
  const { days, hours, mode, senderHoursOpen, senderTimezone } = s.window;
  const span = `${hours[0]}-${hours[1]} on days ${days.join(",")}`;
  if (mode === "lead" && s.channel === "email") {
    return "adds leads any time; the Instantly campaign's schedule sets when each email goes";
  }
  if (mode === "lead") {
    const waiting = s.waitingForWindow
      ? ` · ${s.waitingForWindow} approved waiting for their lead's hours`
      : "";
    return `window ${span} in each lead's time zone${waiting}`;
  }
  return `window ${span} in ${senderTimezone} (${senderHoursOpen ? "open" : "closed"} now)`;
};

const senderLine = (s: SenderStatus): string => {
  const flags = [
    s.enabled ? "" : "DISABLED",
    s.paused ? `paused until ${s.paused.until} (${s.paused.reason})` : "",
    windowText(s),
  ].filter(Boolean);
  if (s.channel === "linkedin") {
    return (
      `  ${s.id} (LinkedIn, ${s.owner}${s.premium ? ", Premium" : ""}): invites ${used(s.invites)} today, ` +
      `${used(s.invites7d)} in 7 days; DMs ${used(s.dms)}; profile reads ${used(s.reads)} · ${flags.join(" · ")}`
    );
  }
  if (s.channel === "x") {
    return (
      `  ${s.id} (X, ${s.owner}, connection ${s.accountId ?? "not set"}): DMs ${used(s.dms)}; ` +
      `public replies ${used(s.posts)}; profile reads ${used(s.reads)} · ${flags.join(" · ")}`
    );
  }
  return `  ${s.id} (Instantly campaign ${s.campaignId ?? "not set"}, ${s.owner}): leads added ${used(s.emailAdds)} today · ${flags.join(" · ")}`;
};

/**
 * The status as text for a terminal.
 *
 * @param s - The status.
 * @returns Lines of text.
 */
export const formatStatus = (s: OutboundStatus): string => {
  const lines = [
    `Mode: ${s.live ? "LIVE" : "dry run"}${s.enabled ? "" : " · KILL SWITCH ON"}`,
    "",
    "Senders",
  ];
  if (!s.senders.length) {
    lines.push("  none yet");
  }
  lines.push(...s.senders.map(senderLine));
  lines.push(
    `  Instantly uploads so far: ${s.instantly.uploaded} of our budget ${s.instantly.budget}${s.instantly.remainingInPlan === null ? "" : ` (Instantly says ${s.instantly.remainingInPlan} left on the plan)`}`,
    "",
    "Enrollments"
  );
  if (!s.enrollments.length) {
    lines.push("  none yet");
  }
  for (const r of s.enrollments) {
    lines.push(`  ${r.channel.padEnd(8)} ${r.state.padEnd(14)} ${r.n}`);
  }
  lines.push("", "Touches");
  if (!s.touches.length) {
    lines.push("  none yet");
  }
  for (const t of s.touches) {
    lines.push(`  ${t.kind.padEnd(10)} ${t.state.padEnd(9)} ${t.n}`);
  }
  if (s.unknown.length) {
    lines.push(
      "",
      "Unknown outcome (not resent; check by hand if sync can't tell)"
    );
    for (const u of s.unknown) {
      lines.push(`  #${u.id} ${u.kind} → ${u.person}: ${u.error}`);
    }
  }
  if (s.events.length) {
    lines.push("", "Latest events");
    for (const e of s.events) {
      lines.push(`  ${e.at.slice(0, 16)} ${e.type} ${e.person ?? ""}`);
    }
  }
  lines.push("", `People imported: ${s.people}`);
  if (s.leadTimezones.length) {
    lines.push("Lead time zones");
    for (const z of s.leadTimezones) {
      lines.push(`  ${(z.timezone ?? "(sender default)").padEnd(32)} ${z.n}`);
    }
  }
  return lines.join("\n");
};
