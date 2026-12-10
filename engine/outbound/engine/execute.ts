import { and, asc, eq, gte, inArray, lt, lte, sql } from "drizzle-orm";
import {
  ANYTIME_KINDS,
  addUsage,
  leadInWindow,
  remaining,
  senderWindowOpen,
  type UsageKind,
} from "#engine/outbound/caps.js";
import {
  type CorsairCall,
  instantlyCalls,
  unipileCalls,
  X_CENTS,
  xCalls,
} from "#engine/outbound/channels/calls.js";
import {
  classifyError,
  NotAttempted,
  providerStatus,
} from "#engine/outbound/channels/errors.js";
import type {
  ChatMessage,
  EmailLead,
  WriteResult,
} from "#engine/outbound/channels/types.js";
import {
  type CompanyRow,
  type EnrollmentRow,
  enrollmentTable,
  eventTable,
  getCompany,
  getEnrollment,
  getPerson,
  kvGet,
  kvSet,
  type PersonRow,
  personTable,
  recordEvent,
  type SenderRow,
  senderTable,
  setEnrollment,
  suppressionTable,
  type TouchKind,
  type TouchRow,
  type TouchState,
  touchTable,
} from "#engine/outbound/db.js";
import { answerAgain } from "#engine/outbound/engine/answers.js";
import {
  authorizeSend,
  mayPick,
  requeueLapsedGrants,
} from "#engine/outbound/engine/approval.js";
import {
  endForHand,
  readChatMessages,
  WRITTEN_BY_HAND,
  writtenByHand,
} from "#engine/outbound/engine/conversation.js";
import type { Deps } from "#engine/outbound/engine/deps.js";
import {
  ANSWERED_IN_CHAT,
  webhooksCover,
} from "#engine/outbound/engine/inbound.js";
import { stillFree } from "#engine/outbound/engine/meetings.js";
import {
  INVITE_EXPIRY_DAYS,
  invitedStepDue,
  premiumOf,
} from "#engine/outbound/engine/plan.js";
import {
  readXChat,
  recordXReplies,
  type XConversation,
} from "#engine/outbound/engine/xinbox.js";
import { hasUnhandledReply } from "#engine/outbound/replies.js";
import {
  addDays,
  addHours,
  addMinutes,
  inSeries,
  randomBetween,
} from "#engine/outbound/time.js";
import type { Grant } from "#lib/policy/config.js";

/**
 * One write per sender per tick: pick the next touch the sender has budget for, whose lead is inside
 * the send window and which holds an approval (one by one, or a standing approval that covers it),
 * claim it, check again that it is still wanted, then send it (or list it in a dry run). A write is
 * never resent: a timeout leaves it `unknown` for sync to reconcile, and it still counts against the
 * caps.
 */

/** Answers and conversations first, then first messages and invites, then the reads that feed them. */
const LINKEDIN_WRITES: TouchKind[] = [
  "reply",
  "dm2",
  "dm1",
  "inmail",
  "inmail_paid",
  "invite",
  "withdraw",
];
const LINKEDIN_READS: TouchKind[] = ["resolve"];
// x_reply is not sent through the API any more: public comments are written by hand from the
// suggestions in each person's Slack channel (the team, 11-26; review/slack.ts postCommentCards).
const X_WRITES: TouchKind[] = ["x_dm2", "x_dm1"];

/**
 * What an X sender writes through the API: follow-ups, then first DMs. Answers come first, and only
 * where the sender's answers are set to go through the API; otherwise a person sends them in X.
 */
const xWrites = (sender: SenderRow): TouchKind[] =>
  sender.config.x_answers === "api" ? ["x_answer", ...X_WRITES] : X_WRITES;

const BUDGET: Partial<Record<TouchKind, UsageKind>> = {
  dm1: "dms",
  dm2: "dms",
  inmail: "dms",
  inmail_paid: "inmails",
  invite: "invites",
  reply: "dms",
  resolve: "reads",
  x_answer: "dms",
  x_dm1: "dms",
  x_dm2: "dms",
  x_reply: "posts",
};

/** Someone with no post on X in this long has left it: they aren't worked (the team, 11-25). */
export const X_INACTIVE_DAYS = 60;
/** A public reply only goes on a post at most this old; an older one reads as digging. */
export const X_REPLY_POST_DAYS = 21;

/** One billed X call, for the cost log on the touch. */
interface XApiCall {
  readonly cents: number;
  readonly op: string;
}

const costOf = (api: readonly XApiCall[]) => ({
  x_api: api.map((a) => a.op),
  x_cents: Math.round(api.reduce((sum, a) => sum + a.cents, 0) * 10) / 10,
});

/** A chat message older than this before enrollment is a conversation the sender already had. */
const HISTORY_GRACE_MINUTES = 10;

/** The touch must not go out, and nothing about the enrollment changes: it simply moves on. */
class SkipTouch extends Error {}
/** The answer was closed, and their message is answered again with what holds now. */
class AnswerAgain extends Error {}
/** An answer that nothing will send: a person sends it in the X app. The lead stays as they were. */
class ForAPerson extends Error {}

/** A claim older than this belongs to a process that stopped mid-send. */
const STALE_CLAIM_MINUTES = 10;
/** When a stop can't reach Instantly, try again after this long. */
const STOP_RETRY_MINUTES = 15;
/** When nothing was sent (a lookup failed, no approval yet), try again after this long. */
const HOLD_MINUTES = 15;
const DRY_RUN_LIST_MAX = 50;
const CANDIDATE_LIMIT = 500;

export interface ExecReport {
  dryRun: string[];
  failed: number;
  held: string[];
  paused: string[];
  /** Profile reads (resolve); not sends. */
  reads: number;
  sent: number;
  skipped: number;
  unknown: number;
  /** Touches that may go but whose lead is outside the send window right now. */
  waiting: number;
}

export const emptyExecReport = (): ExecReport => ({
  dryRun: [],
  failed: 0,
  held: [],
  paused: [],
  reads: 0,
  sent: 0,
  skipped: 0,
  unknown: 0,
  waiting: 0,
});

/** What one execute pass shares across senders. */
interface Run {
  readonly allowWrites: boolean;
  readonly deps: Deps;
  readonly grants: readonly Grant[];
  readonly report: ExecReport;
  /** Senders whose sync failed this tick. */
  readonly unread: readonly string[];
}

interface Ctx {
  readonly company: CompanyRow | undefined;
  readonly deps: Deps;
  readonly enrollment: EnrollmentRow;
  readonly grants: readonly Grant[];
  readonly person: PersonRow;
  readonly sender: SenderRow;
  readonly touch: TouchRow;
}

interface Candidate {
  readonly enrollment: EnrollmentRow;
  readonly person: PersonRow;
  readonly touch: TouchRow;
}

const need = <T>(value: T | null | undefined, what: string): T => {
  if (value === null || value === undefined) {
    throw new NotAttempted(what);
  }
  return value;
};

/**
 * Sends what is due, or lists it in a dry run.
 *
 * @param deps - Engine dependencies.
 * @param opts - `unread`: senders whose sync failed this tick. A reply to one may be sitting unread, so
 *   they send nothing, and nobody they are watching (or at such a lead's company) hears from another.
 * @returns What was sent, read, skipped, held and paused.
 */
export const executeDue = async (
  deps: Deps,
  opts: { unread?: readonly string[] } = {}
): Promise<ExecReport> => {
  const report = emptyExecReport();
  if (!deps.config.enabled) {
    deps.log("OUTBOUND_ENABLED=0: no sends this tick");
    return report;
  }
  await recoverStaleClaims(deps);

  const unread = opts.unread ?? [];
  if (unread.length) {
    report.held.push(`sync failed this tick for ${unread.join(", ")}`);
  }

  const grants = await activeGrants(deps, report);
  if (grants) {
    await requeueLapsedGrants(deps, grants);
  }
  const run: Run = {
    allowWrites: true,
    deps,
    grants: grants ?? [],
    report,
    unread,
  };
  const senders = await deps.db
    .select()
    .from(senderTable)
    .where(eq(senderTable.enabled, true))
    .orderBy(asc(senderTable.id));
  await inSeries(senders, (sender) =>
    runSender({ ...run, allowWrites: !unread.includes(sender.id) }, sender)
  );
  return report;
};

const activeGrants = async (
  deps: Deps,
  report: ExecReport
): Promise<Grant[] | undefined> => {
  try {
    return await deps.approvals.active(deps.now());
  } catch (error) {
    const message = `standing approvals unreadable (${(error as Error).message}); only touches approved one by one go out`;
    report.held.push(message);
    deps.log(message);
  }
};

const runSender = async (run: Run, sender: SenderRow): Promise<void> => {
  if (sender.channel === "email") {
    await runEmailStops(run, sender);
  }
  const at = run.deps.now();
  if (sender.pausedUntil && sender.pausedUntil > at) {
    return;
  }
  if (!senderWindowOpen(sender, at)) {
    return;
  }
  if (sender.nextActionAt && sender.nextActionAt > at) {
    return;
  }
  if (sender.channel === "email") {
    if (run.allowWrites) {
      await runEmailAdds(run, sender);
    }
    return;
  }
  if (sender.channel === "x") {
    await runXSender(run, sender);
    return;
  }
  await runLinkedInSender(run, sender);
};

/** A claimed touch nobody finished may have been sent: mark it unknown. Reads go back to the queue. */
const recoverStaleClaims = async (deps: Deps): Promise<void> => {
  const cutoff = addMinutes(deps.now(), -STALE_CLAIM_MINUTES);
  const stale = await deps.db
    .select()
    .from(touchTable)
    .where(
      and(eq(touchTable.state, "claimed"), lt(touchTable.claimedAt, cutoff))
    );
  await inSeries(stale, async (t) => {
    const isRead = LINKEDIN_READS.includes(t.kind);
    await deps.db
      .update(touchTable)
      .set({
        claimedAt: isRead ? null : t.claimedAt,
        error: "claim abandoned: the process stopped mid-send",
        state: isRead ? "approved" : "unknown",
      })
      .where(eq(touchTable.id, t.id));
    deps.log(
      `recovered abandoned claim #${t.id} (${t.kind}) as ${isRead ? "approved" : "unknown"}`
    );
  });
};

/** Touches of these kinds that are due, oldest first, with their lead and enrollment. */
/**
 * Leaves out people another, unread sender is also talking to, and their colleagues: an unread reply to
 * that sender would stop them.
 */
const notWithUnread = (run: Run, sender: SenderRow) => {
  const others = run.unread.filter((id) => id !== sender.id);
  if (!others.length) {
    return;
  }
  const ids = sql.join(
    others.map((id) => sql`${id}`),
    sql`, `
  );
  return sql`NOT EXISTS (
    SELECT 1 FROM outbound_enrollment e2 JOIN outbound_person p2 ON p2.id = e2.person_id
    WHERE e2.sender_id IN (${ids})
      AND e2.state IN ('invited', 'connected', 'dm1_sent', 'dm2_sent', 'post_replied', 'enrolled', 'done')
      AND (p2.id = ${personTable.id} OR p2.company_id = ${personTable.companyId})
  )`;
};

const dueCandidates = async (
  run: Run,
  sender: SenderRow,
  kinds: readonly TouchKind[]
): Promise<Candidate[]> => {
  const states: TouchState[] = run.grants.length
    ? ["approved", "planned"]
    : ["approved"];
  return await run.deps.db
    .select({
      enrollment: enrollmentTable,
      person: personTable,
      touch: touchTable,
    })
    .from(touchTable)
    .innerJoin(enrollmentTable, eq(enrollmentTable.id, touchTable.enrollmentId))
    .innerJoin(personTable, eq(personTable.id, enrollmentTable.personId))
    .where(
      and(
        eq(touchTable.senderId, sender.id),
        inArray(touchTable.kind, [...kinds]),
        inArray(touchTable.state, states),
        lte(touchTable.dueAt, run.deps.now()),
        notWithUnread(run, sender)
      )
    )
    .orderBy(asc(touchTable.dueAt), asc(touchTable.id))
    .limit(CANDIDATE_LIMIT);
};

/** The Corsair calls a LinkedIn touch could make, for checking a standing approval before claiming it. */
const likelyCalls = (sender: SenderRow, c: Candidate): CorsairCall[] => {
  const account = sender.accountId ?? "";
  const providerId = c.person.providerId ?? "";
  const body = c.touch.body ?? "";
  const chatId = c.enrollment.chatId ?? "";
  switch (c.touch.kind) {
    case "invite":
      return [
        unipileCalls.invite(account, providerId, c.touch.body ?? undefined),
      ];
    case "dm1":
      return [
        unipileCalls.startChat(
          account,
          sender.config.inbox_id ?? "CLASSIC_PRIMARY",
          providerId,
          body
        ),
        unipileCalls.sendMessage(account, chatId, body),
      ];
    case "dm2":
    case "reply":
      return [unipileCalls.sendMessage(account, chatId, body)];
    case "inmail":
    case "inmail_paid":
      return [
        unipileCalls.startInmail(
          account,
          sender.config.inbox_id ?? "CLASSIC_PRIMARY",
          providerId,
          body
        ),
        unipileCalls.sendMessage(account, chatId, body),
      ];
    default:
      return [];
  }
};

/** Template text waits until the templates are reviewed; drafts and edits are reviewed one by one. */
const textCleared = (deps: Deps, touch: TouchRow): boolean =>
  touch.bodySource !== "template" || !touch.body || deps.templates.reviewed;

/** Candidates that hold an approval, or that a standing approval covers. */
const approvedOrCovered = (
  run: Run,
  candidates: readonly Candidate[],
  callsOf: (c: Candidate) => CorsairCall[]
): Candidate[] => {
  const at = run.deps.now();
  return candidates.filter((c) => mayPick(c.touch, callsOf(c), run.grants, at));
};

/** Candidates that may go now: approved or covered, and inside the lead's window (answers any time). Counts the rest that wait. */
const pickable = (
  run: Run,
  sender: SenderRow,
  candidates: readonly Candidate[],
  callsOf: (c: Candidate) => CorsairCall[]
): Candidate[] => {
  const at = run.deps.now();
  const allowed = approvedOrCovered(run, candidates, callsOf);
  const cleared = allowed.filter((c) => textCleared(run.deps, c.touch));
  if (cleared.length < allowed.length) {
    const note =
      "template text waits until templates/messages.json is reviewed";
    if (!run.report.held.includes(note)) {
      run.report.held.push(note);
    }
  }
  const open = cleared.filter(
    (c) => ANYTIME_KINDS.has(c.touch.kind) || leadInWindow(sender, c.person, at)
  );
  run.report.waiting += cleared.length - open.length;
  return open;
};

const budgetLeft = async (
  deps: Deps,
  sender: SenderRow,
  kind: TouchKind
): Promise<number> => {
  const budget = BUDGET[kind];
  return budget
    ? await remaining(deps.db, sender, budget, deps.now())
    : Number.POSITIVE_INFINITY;
};

const pickTouch = async (
  deps: Deps,
  sender: SenderRow,
  candidates: readonly Candidate[],
  kinds: readonly TouchKind[]
): Promise<Candidate | undefined> => {
  const [kind, ...rest] = kinds;
  if (!kind) {
    return;
  }
  const first = candidates.find((c) => c.touch.kind === kind);
  if (first && (await budgetLeft(deps, sender, kind)) > 0) {
    return first;
  }
  return pickTouch(deps, sender, candidates, rest);
};

const claim = async (
  deps: Deps,
  touch: TouchRow
): Promise<TouchRow | undefined> => {
  const [row] = await deps.db
    .update(touchTable)
    .set({ claimedAt: deps.now(), state: "claimed" })
    .where(
      and(
        eq(touchTable.id, touch.id),
        inArray(touchTable.state, ["approved", "planned"])
      )
    )
    .returning();
  return row;
};

/** Puts a claimed touch back: approved if it holds an approval, otherwise planned. */
const release = async (
  deps: Deps,
  touch: TouchRow,
  fields: { error?: string; retryInMinutes?: number } = {}
): Promise<void> => {
  const due = fields.retryInMinutes
    ? addMinutes(deps.now(), fields.retryInMinutes)
    : touch.dueAt;
  await deps.db
    .update(touchTable)
    .set({
      claimedAt: null,
      dueAt: due,
      error: fields.error ?? null,
      state: sql`CASE WHEN ${touchTable.approvedBy} IS NULL THEN 'planned' ELSE 'approved' END`,
    })
    .where(eq(touchTable.id, touch.id));
};

const load = async (
  deps: Deps,
  sender: SenderRow,
  touch: TouchRow,
  grants: readonly Grant[]
): Promise<Ctx> => {
  const enrollment = need(
    await getEnrollment(deps.db, touch.enrollmentId),
    `enrollment ${touch.enrollmentId} is missing`
  );
  const person = need(
    await getPerson(deps.db, enrollment.personId),
    `person ${enrollment.personId} is missing`
  );
  const company = await getCompany(deps.db, person.companyId);
  return { company, deps, enrollment, grants, person, sender, touch };
};

const EXPECTED_STATE: Partial<Record<TouchKind, string[]>> = {
  dm1: ["connected"],
  dm2: ["dm1_sent"],
  email_add: ["queued"],
  inmail: ["resolved"],
  inmail_paid: ["invited"],
  // `dm1_sent` only for the invite that follows an unanswered InMail; `blocker` checks that.
  invite: ["resolved", "dm1_sent"],
  reply: ["replied"],
  resolve: ["queued"],
  withdraw: ["invited"],
  x_answer: ["replied"],
  x_dm1: ["resolved"],
  x_dm2: ["dm1_sent"],
  x_reply: ["resolved"],
};

/** Why this touch must not go out now, or undefined when it may. Reads fresh rows. */
const blocker = async (ctx: Ctx): Promise<string | undefined> => {
  const fresh = await load(ctx.deps, ctx.sender, ctx.touch, ctx.grants);
  const { deps, touch, enrollment, person, company } = fresh;
  const expected = EXPECTED_STATE[touch.kind];
  if (expected && !expected.includes(enrollment.state)) {
    return `enrollment is ${enrollment.state}`;
  }
  if (
    touch.kind === "invite" &&
    enrollment.state === "dm1_sent" &&
    !(enrollment.inmailAt && !enrollment.connectedAt)
  ) {
    return "enrollment is dm1_sent";
  }
  if (touch.kind !== "reply" && touch.kind !== "x_answer") {
    if (person.repliedAt) {
      return "person already replied";
    }
    if (person.stoppedAt) {
      return `person stopped (${person.stopReason})`;
    }
    if (company?.stoppedAt) {
      return `company stopped (${company.stopReason})`;
    }
  }
  const [suppressed] = await deps.db
    .select({ reason: suppressionTable.reason })
    .from(suppressionTable)
    .where(
      sql`(${suppressionTable.kind} = 'email' AND ${suppressionTable.value} = ${person.email})
        OR (${suppressionTable.kind} = 'linkedin' AND ${suppressionTable.value} = ${person.linkedinSlug})
        OR (${suppressionTable.kind} = 'x' AND ${suppressionTable.value} = ${person.xHandle})
        OR (${suppressionTable.kind} = 'domain' AND ${suppressionTable.value} = ${company?.domain ?? null})`
    )
    .limit(1);
  if (suppressed) {
    return `suppressed (${suppressed.reason ?? "no reason"})`;
  }
  if (touch.kind === "invite" && !person.providerId) {
    return "no LinkedIn member id";
  }
};

/** A reply that is stored but not yet handled holds every send to that person. */
const holdForReply = async (ctx: Ctx): Promise<void> => {
  if (
    ctx.touch.kind !== "resolve" &&
    (await hasUnhandledReply(ctx.deps, ctx.person.id))
  ) {
    throw new NotAttempted("a reply from them is waiting to be handled");
  }
};

const finishTouch = async (
  deps: Deps,
  touch: TouchRow,
  state: TouchState,
  fields: { error?: string; result?: unknown } = {}
): Promise<void> => {
  await deps.db
    .update(touchTable)
    .set({
      doneAt: deps.now(),
      error: fields.error ?? null,
      result: fields.result === undefined ? null : fields.result,
      state,
    })
    .where(eq(touchTable.id, touch.id));
};

/** Skips a touch that must not go out, and ends the enrollment unless it simply moved on. */
const skip = async (
  ctx: Ctx,
  reason: string,
  report: ExecReport
): Promise<void> => {
  await finishTouch(ctx.deps, ctx.touch, "skipped", { error: reason });
  if (!reason.startsWith("enrollment is")) {
    await setEnrollment(
      ctx.deps.db,
      ctx.enrollment.id,
      { state: "stopped", stopReason: reason },
      ctx.deps.now()
    );
  }
  report.skipped += 1;
  ctx.deps.log(`skipped ${describe(ctx)} (${reason})`);
};

const pace = async (
  deps: Deps,
  sender: SenderRow,
  isRead: boolean
): Promise<void> => {
  const minutes = isRead
    ? randomBetween(1, 3, deps.random)
    : randomBetween(2, 12, deps.random);
  await deps.db
    .update(senderTable)
    .set({ nextActionAt: addMinutes(deps.now(), minutes) })
    .where(eq(senderTable.id, sender.id));
};

/** A limit error pauses the sender for a day, or a week if it keeps happening. */
const pauseForLimit = async (
  deps: Deps,
  sender: SenderRow,
  message: string,
  report: ExecReport
): Promise<void> => {
  const at = deps.now();
  await recordEvent(deps.db, {
    at,
    payload: { message, sender: sender.id },
    source: "engine",
    type: "sender.limit",
  });
  const [recent] = await deps.db
    .select({ n: sql<number>`count(*)::int` })
    .from(eventTable)
    .where(
      and(
        eq(eventTable.type, "sender.limit"),
        sql`${eventTable.payload}->>'sender' = ${sender.id}`,
        gte(eventTable.receivedAt, addDays(at, -7))
      )
    );
  const until = Number(recent?.n ?? 0) >= 2 ? addDays(at, 7) : addHours(at, 24);
  await deps.db
    .update(senderTable)
    .set({ pausedUntil: until, pauseReason: `limit: ${message.slice(0, 200)}` })
    .where(eq(senderTable.id, sender.id));
  report.paused.push(`${sender.id} until ${until.toISOString()}`);
  deps.log(`paused ${sender.id} until ${until.toISOString()}: ${message}`);
};

/** How long a sender is held when Corsair asks a person to approve its calls. */
export const APPROVAL_HOLD_MINUTES = 60;

/**
 * Corsair refused a call because the link wants a person's approval (its mode is stricter than open).
 *
 * @remarks
 * LinkedIn never saw the call, so this is not a limit: no day-long pause and nothing counted toward
 * the week-long one. The sender is held for an hour, so the engine doesn't raise a new approval
 * request on Hub every tick, and the review channel is told what to do (see `approvalAlerts`).
 */
const holdForApproval = async (
  deps: Deps,
  sender: SenderRow,
  message: string,
  report: ExecReport
): Promise<void> => {
  const at = deps.now();
  await recordEvent(deps.db, {
    at,
    payload: { message, sender: sender.id },
    source: "engine",
    type: "sender.approval",
  });
  const until = addMinutes(at, APPROVAL_HOLD_MINUTES);
  await deps.db
    .update(senderTable)
    .set({
      pausedUntil: until,
      pauseReason: "approval: Corsair asked for a person's approval",
    })
    .where(eq(senderTable.id, sender.id));
  report.paused.push(`${sender.id} until ${until.toISOString()}`);
  deps.log(
    `held ${sender.id} until ${until.toISOString()}: Corsair asked for approval`
  );
};

const describe = (
  ctx: Pick<Ctx, "company" | "person" | "sender" | "touch">
): string => {
  const who = `${ctx.person.fullName}${ctx.company ? ` (${ctx.company.name})` : ""}`;
  const text = ctx.touch.body ? `: "${ctx.touch.body}"` : "";
  return `[${ctx.sender.id}] ${ctx.touch.kind} #${ctx.touch.id} → ${who}${text}`;
};

const approvalNote = (touch: TouchRow): string =>
  touch.approvedBy
    ? `approved: ${touch.approvedBy}`
    : "covered by a standing approval";

/** Dry run: list every write due now, inside the caps and the lead's window, without claiming anything. */
const listDryRun = async (
  run: Run,
  sender: SenderRow,
  candidates: readonly Candidate[],
  writes: readonly TouchKind[] = LINKEDIN_WRITES
): Promise<void> => {
  const { deps, report } = run;
  await inSeries(writes, async (kind) => {
    const room = Math.min(
      await budgetLeft(deps, sender, kind),
      DRY_RUN_LIST_MAX
    );
    const due = candidates.filter((c) => c.touch.kind === kind).slice(0, room);
    await inSeries(due, async (c) => {
      const ctx = await load(deps, sender, c.touch, run.grants);
      const block = await blocker(ctx);
      const line = `${describe(ctx)}${block ? ` [would skip: ${block}]` : ""} [${approvalNote(c.touch)}]`;
      report.dryRun.push(line);
      deps.log(`DRY RUN would send ${line}`);
    });
  });
};

const runLinkedInSender = async (
  run: Run,
  sender: SenderRow
): Promise<void> => {
  const { deps, report, allowWrites } = run;
  const live = allowWrites && deps.config.live;
  const kinds = live ? [...LINKEDIN_WRITES, ...LINKEDIN_READS] : LINKEDIN_READS;
  const candidates = pickable(
    run,
    sender,
    await dueCandidates(run, sender, [...LINKEDIN_WRITES, ...LINKEDIN_READS]),
    (c) => likelyCalls(sender, c)
  );
  if (allowWrites && !deps.config.live) {
    await listDryRun(run, sender, candidates);
  }
  const picked = await pickTouch(deps, sender, candidates, kinds);
  const touch = picked ? await claim(deps, picked.touch) : undefined;
  if (!touch) {
    return;
  }
  const ctx = await load(deps, sender, touch, run.grants);
  const block = await blocker(ctx);
  if (block) {
    await skip(ctx, block, report);
    return;
  }
  const isRead = LINKEDIN_READS.includes(touch.kind);
  try {
    await holdForReply(ctx);
    await linkedInAction(ctx);
    if (isRead) {
      report.reads += 1;
    } else {
      report.sent += 1;
    }
    await pace(deps, sender, isRead);
  } catch (error) {
    await linkedInFailure(ctx, error, isRead, report);
  }
};

const linkedInFailure = async (
  ctx: Ctx,
  error: unknown,
  isRead: boolean,
  report: ExecReport
): Promise<void> => {
  const { deps, sender, touch } = ctx;
  if (error instanceof SkipTouch) {
    await finishTouch(deps, touch, "skipped", { error: error.message });
    report.skipped += 1;
    deps.log(`skipped ${describe(ctx)} (${error.message})`);
    return;
  }
  if (error instanceof AnswerAgain) {
    await answerAgain(deps, touch, error.message);
    report.skipped += 1;
    deps.log(`closed ${describe(ctx)} to write it again (${error.message})`);
    return;
  }
  if (error instanceof NotAttempted) {
    await release(deps, touch, {
      error: error.message,
      retryInMinutes: HOLD_MINUTES,
    });
    deps.log(`held ${describe(ctx)}: ${error.message}`);
    return;
  }
  if (error instanceof ForAPerson) {
    await finishTouch(deps, touch, "failed", { error: error.message });
    report.failed += 1;
    deps.log(`NOT SENT ${describe(ctx)}: ${error.message}`);
    return;
  }
  const c = classifyError(error);
  if (c.kind === "approval") {
    await release(deps, touch, {
      error: "Corsair asked for a person's approval",
      retryInMinutes: APPROVAL_HOLD_MINUTES,
    });
    await holdForApproval(deps, sender, c.message, report);
    return;
  }
  if (c.kind === "limit") {
    await release(deps, touch, { error: c.message });
    await pauseForLimit(deps, sender, c.message, report);
    return;
  }
  if (c.kind === "unknown" && isRead) {
    await release(deps, touch, { error: c.message, retryInMinutes: 60 });
    report.failed += 1;
    return;
  }
  if (c.kind === "unknown") {
    await finishTouch(deps, touch, "unknown", { error: c.message });
    const budget = BUDGET[touch.kind];
    if (budget) {
      await addUsage(deps.db, sender, budget, deps.now());
    }
    report.unknown += 1;
    deps.log(
      `UNKNOWN ${describe(ctx)}: ${c.message} (not resent; sync checks it)`
    );
    await pace(deps, sender, false);
    return;
  }
  await finishTouch(deps, touch, "failed", { error: c.message });
  await setEnrollment(
    deps.db,
    ctx.enrollment.id,
    {
      state: "failed",
      stopReason: `${touch.kind}: ${c.message}`.slice(0, 300),
    },
    deps.now()
  );
  report.failed += 1;
  deps.log(`FAILED ${describe(ctx)}: ${c.message}`);
};

/** Reads that must succeed before a write; a failure here means nothing was sent. */
const beforeWrite = async <T>(ctx: Ctx, read: () => Promise<T>): Promise<T> => {
  let value: T;
  try {
    value = await read();
  } catch (error) {
    throw new NotAttempted(
      `pre-send lookup failed: ${(error as Error).message}`,
      { cause: error }
    );
  }
  const block = await blocker(ctx);
  if (block) {
    throw new NotAttempted(`stopped while looking up: ${block}`);
  }
  return value;
};

/** Takes the approval for the exact call about to be sent, or holds the touch. */
const authorize = async (ctx: Ctx, call: CorsairCall): Promise<void> => {
  const auth = await authorizeSend(ctx.deps, [ctx.touch], call, ctx.grants);
  if (!auth.allowed.length) {
    throw new NotAttempted(`waiting for approval: ${auth.reason}`);
  }
};

const sent = async (
  ctx: Ctx,
  result: WriteResult,
  extra: Record<string, unknown> = {}
): Promise<void> => {
  await finishTouch(ctx.deps, ctx.touch, "sent", {
    result: { ...result, ...extra },
  });
  if (result.parseWarning) {
    ctx.deps.log(
      `note: ${ctx.touch.kind} #${ctx.touch.id} sent, response unparsed: ${result.parseWarning}`
    );
  }
  ctx.deps.log(`SENT ${describe(ctx)}`);
};

const resolveAction = async (ctx: Ctx, account: string): Promise<void> => {
  const { deps, sender, touch, enrollment, person } = ctx;
  const at = deps.now();
  const user = need(
    person.providerId ?? person.linkedinSlug,
    "no LinkedIn profile to read"
  );
  const profile = await deps.linkedin.getProfile(account, user);
  await addUsage(deps.db, sender, "reads", at);
  await deps.db
    .update(personTable)
    .set({ providerId: profile.providerId })
    .where(eq(personTable.id, person.id));
  const facts = {
    canInmail: profile.canSendInmail,
    headline: profile.headline,
    invite: profile.inviteStatus,
    network: profile.networkDistance,
    openProfile: profile.isOpenProfile,
  };
  await setEnrollment(deps.db, enrollment.id, { profile: facts }, at);
  await finishTouch(deps, touch, "sent", {
    result: {
      invite: profile.inviteStatus,
      network: profile.networkDistance,
      open_profile: profile.isOpenProfile ?? null,
    },
  });
  const history = await priorConversation(ctx, account, profile.providerId);
  if (history) {
    await recordEvent(deps.db, {
      at,
      dedupeKey: `history:${enrollment.id}`,
      payload: { chat_id: history.chatId, last: history.at, sender: sender.id },
      personId: person.id,
      source: "engine",
      type: "linkedin.history",
    });
    await setEnrollment(
      deps.db,
      enrollment.id,
      {
        chatId: history.chatId,
        state: "stopped",
        stopReason: "already in a conversation with the sender on LinkedIn",
      },
      at
    );
    deps.log(
      `left ${person.fullName} to ${sender.owner}: they already have a conversation (last message ${history.at})`
    );
    return;
  }
  if (profile.networkDistance === "FIRST_DEGREE") {
    await setEnrollment(
      deps.db,
      enrollment.id,
      { connectedAt: at, state: "connected", stepDueAt: at },
      at
    );
  } else if (profile.inviteStatus === "PENDING") {
    await setEnrollment(
      deps.db,
      enrollment.id,
      {
        invitedAt: at,
        state: "invited",
        stepDueAt: invitedStepDue(
          { inmailAt: null, invitedAt: at, profile: facts },
          sender,
          person.tier,
          at
        ),
      },
      at
    );
  } else {
    await setEnrollment(
      deps.db,
      enrollment.id,
      { state: "resolved", stepDueAt: at },
      at
    );
  }
  deps.log(
    `resolved ${person.fullName}: ${profile.networkDistance ?? "?"}${profile.inviteStatus ? `, invite ${profile.inviteStatus}` : ""}`
  );
};

const inviteAction = async (ctx: Ctx, account: string): Promise<void> => {
  const { deps, sender, touch, enrollment, person } = ctx;
  const at = deps.now();
  const providerId = need(person.providerId, "no LinkedIn member id");
  if (touch.body && !sender.premium) {
    await deps.db
      .update(touchTable)
      .set({ body: null })
      .where(eq(touchTable.id, touch.id));
    deps.log(
      `invite #${touch.id} goes without its note: ${sender.owner}'s LinkedIn has no Premium`
    );
  }
  const note = sender.premium ? (touch.body ?? undefined) : undefined;
  await authorize(ctx, unipileCalls.invite(account, providerId, note));
  const result = await deps.linkedin.invite(account, providerId, note);
  await addUsage(deps.db, sender, "invites", at);
  await sent(ctx, result);
  await setEnrollment(
    deps.db,
    enrollment.id,
    {
      invitedAt: at,
      state: "invited",
      stepDueAt: invitedStepDue(enrollment, sender, person.tier, at),
    },
    at
  );
};

const dm1Action = async (ctx: Ctx, account: string): Promise<void> => {
  const { deps, sender, touch, enrollment, person } = ctx;
  const at = deps.now();
  const providerId = need(person.providerId, "no LinkedIn member id");
  const body = need(touch.body, "no message text");
  const inbox = sender.config.inbox_id ?? "CLASSIC_PRIMARY";
  const [chatId] = await beforeWrite(ctx, () =>
    deps.linkedin.findChats(account, providerId)
  );
  if (chatId) {
    await checkFreshReply(ctx, chatId);
    await authorize(ctx, unipileCalls.sendMessage(account, chatId, body));
  } else {
    await authorize(
      ctx,
      unipileCalls.startChat(account, inbox, providerId, body)
    );
  }
  const result = chatId
    ? {
        ...(await deps.linkedin.sendMessage(account, chatId, body)),
        id: chatId,
      }
    : await deps.linkedin.startChat(account, inbox, providerId, body);
  await addUsage(deps.db, sender, "dms", at);
  await sent(ctx, result);
  await setEnrollment(
    deps.db,
    enrollment.id,
    { chatId: result.id ?? null, state: "dm1_sent", stepDueAt: addDays(at, 4) },
    at
  );
};

const dm2Action = async (ctx: Ctx, account: string): Promise<void> => {
  const { deps, sender, touch, enrollment, person } = ctx;
  const at = deps.now();
  const body = need(touch.body, "no message text");
  const chatId =
    enrollment.chatId ??
    (
      await beforeWrite(ctx, () =>
        deps.linkedin.findChats(
          account,
          need(person.providerId, "no LinkedIn member id")
        )
      )
    )[0];
  if (!chatId) {
    throw new NotAttempted("no chat with this person to follow up in");
  }
  await checkFreshReply(ctx, chatId);
  // LinkedIn takes no second message in an InMail thread until the person answers. Sending anyway
  // comes back 422, so ask first: a connection takes the follow-up in a new chat, and for anyone else
  // the touch is skipped and the planner sends a connection request instead.
  const restricted = await beforeWrite(ctx, () =>
    deps.linkedin.chatRestricted(account, chatId)
  );
  if (restricted && !enrollment.connectedAt) {
    throw new SkipTouch(
      "LinkedIn takes no second message in an InMail thread until they reply; a connection request goes instead"
    );
  }
  if (restricted) {
    const inbox = sender.config.inbox_id ?? "CLASSIC_PRIMARY";
    const providerId = need(person.providerId, "no LinkedIn member id");
    await authorize(
      ctx,
      unipileCalls.startChat(account, inbox, providerId, body)
    );
    const started = await deps.linkedin.startChat(
      account,
      inbox,
      providerId,
      body
    );
    await addUsage(deps.db, sender, "dms", at);
    await sent(ctx, started);
    await setEnrollment(
      deps.db,
      enrollment.id,
      {
        chatId: started.id ?? chatId,
        state: "dm2_sent",
        stepDueAt: addDays(at, 7),
      },
      at
    );
    return;
  }
  await authorize(ctx, unipileCalls.sendMessage(account, chatId, body));
  const result = await deps.linkedin.sendMessage(account, chatId, body);
  await addUsage(deps.db, sender, "dms", at);
  await sent(ctx, result);
  await setEnrollment(
    deps.db,
    enrollment.id,
    { chatId, state: "dm2_sent", stepDueAt: addDays(at, 7) },
    at
  );
};

/**
 * DM 1 as an InMail. Free to an Open Profile; the paid fallback first checks the account keeps its
 * reserve of credits. A free InMail stands in for DM 1, so the follow-up comes four days later. After
 * a paid one the invite stays pending: an accept moves straight to the follow-up, and no accept still
 * ends in a withdrawal at day 21.
 */
const inmailAction = async (ctx: Ctx, account: string): Promise<void> => {
  const { deps, sender, touch, enrollment, person } = ctx;
  const at = deps.now();
  const paid = touch.kind === "inmail_paid";
  const providerId = need(person.providerId, "no LinkedIn member id");
  const body = need(touch.body, "no message text");
  const inbox = sender.config.inbox_id ?? "CLASSIC_PRIMARY";
  if (!sender.premium) {
    throw new SkipTouch(
      `${sender.owner}'s LinkedIn has no Premium, so no InMail; an invite goes instead when one is due`
    );
  }
  const [chatId] = await beforeWrite(ctx, () =>
    deps.linkedin.findChats(account, providerId)
  );
  if (chatId) {
    await checkFreshReply(ctx, chatId);
  }
  if (paid) {
    const credits = await beforeWrite(ctx, () =>
      deps.linkedin.inmailCredits(account)
    );
    const reserve = premiumOf(sender).inmailReserve;
    if (credits <= reserve) {
      if (enrollment.invitedAt) {
        await setEnrollment(
          deps.db,
          enrollment.id,
          { stepDueAt: addDays(enrollment.invitedAt, INVITE_EXPIRY_DAYS) },
          at
        );
      }
      throw new SkipTouch(
        `${credits} InMail credit(s) left; ${reserve} are kept in reserve`
      );
    }
  }
  const call = chatId
    ? unipileCalls.sendMessage(account, chatId, body)
    : unipileCalls.startInmail(account, inbox, providerId, body);
  await authorize(ctx, call);
  const result = chatId
    ? {
        ...(await deps.linkedin.sendMessage(account, chatId, body)),
        id: chatId,
      }
    : await deps.linkedin.startInmail(account, inbox, providerId, body);
  await addUsage(deps.db, sender, paid ? "inmails" : "dms", at);
  await sent(ctx, result);
  await setEnrollment(
    deps.db,
    enrollment.id,
    paid
      ? {
          chatId: result.id ?? null,
          inmailAt: at,
          stepDueAt: addDays(enrollment.invitedAt ?? at, INVITE_EXPIRY_DAYS),
        }
      : {
          chatId: result.id ?? null,
          inmailAt: at,
          state: "dm1_sent",
          stepDueAt: addDays(at, 4),
        },
    at
  );
};

/** A person-approved answer to their reply, in the same chat. */
const replyAction = async (ctx: Ctx, account: string): Promise<void> => {
  const { deps, sender, touch, enrollment } = ctx;
  const body = need(touch.body, "no message text");
  const chatId = need(enrollment.chatId, "no chat to answer in");
  await checkTimes(ctx);
  await checkAnswerStillFits(ctx, chatId);
  await authorize(ctx, unipileCalls.sendMessage(account, chatId, body));
  const result = await deps.linkedin.sendMessage(account, chatId, body);
  await addUsage(deps.db, sender, "dms", deps.now());
  await sent(ctx, result);
};

/**
 * A conversation the sender had with this person before they were enrolled, which means the sender
 * should write to them personally instead of the sequence.
 *
 * @returns The chat and its oldest message's time, or undefined. A failed lookup counts as none.
 */
const priorConversation = async (
  ctx: Ctx,
  account: string,
  providerId: string
): Promise<{ at: string; chatId: string } | undefined> => {
  const { deps, enrollment } = ctx;
  try {
    const [chatId] = await deps.linkedin.findChats(account, providerId);
    if (!chatId) {
      return;
    }
    const before = addMinutes(
      enrollment.createdAt,
      -HISTORY_GRACE_MINUTES
    ).toISOString();
    const earlier = (await deps.linkedin.listMessages(account, chatId))
      .filter((m) => m.at && m.at < before)
      .sort((a, b) => b.at.localeCompare(a.at));
    const [last] = earlier;
    return last ? { at: last.at, chatId } : undefined;
  } catch (error) {
    deps.log(
      `history check failed for ${ctx.person.fullName}, continuing: ${(error as Error).message}`
    );
  }
};

/**
 * The chat's messages since a moment, read right before a message goes out.
 *
 * @remarks
 * When LinkedIn refuses the read (429) and webhooks cover this account, what they wrote has already
 * come in as an event: anything not yet handled holds the send, and nothing else is missing.
 */
const chatSince = (
  ctx: Ctx,
  chatId: string,
  since: string
): Promise<ChatMessage[]> =>
  beforeWrite(ctx, async () => {
    try {
      return await readChatMessages(ctx.deps, ctx.sender, ctx.enrollment, {
        after: since,
        id: chatId,
      });
    } catch (error) {
      if (
        providerStatus((error as Error).message) !== 429 ||
        !(await webhooksCover(ctx.deps, ctx.sender))
      ) {
        throw error;
      }
      await holdForReply(ctx);
      return [];
    }
  });

/**
 * Reads the chat right before a message goes out. A message from them since the sequence started is
 * stored as a reply and the send waits, so it is handled before anything else goes to them. When someone
 * on our side wrote to them by hand, the sequence ends instead.
 */
const checkFreshReply = async (ctx: Ctx, chatId: string): Promise<void> => {
  const { deps, enrollment } = ctx;
  const since = (enrollment.invitedAt ?? enrollment.createdAt).toISOString();
  const messages = await chatSince(ctx, chatId, since);
  await holdForNewer(
    ctx,
    chatId,
    messages.filter((m) => m.fromThem && m.at > since),
    "they wrote back; their reply is handled first"
  );
  if ((await writtenByHand(deps, enrollment, messages, ctx.touch.id)).length) {
    await endForHand(deps, enrollment);
    throw new SkipTouch(WRITTEN_BY_HAND);
  }
};

/** A drafted answer that names a time goes out only while that time is free. A person's own text does. */
const checkTimes = async (ctx: Ctx): Promise<void> => {
  const { deps, sender, touch } = ctx;
  if (
    touch.bodySource === "ai" &&
    touch.times?.length &&
    !(await stillFree(deps, touch.times, sender.id))
  ) {
    throw new AnswerAgain("a time it names is taken");
  }
};

/**
 * Reads the chat right before an answer to their reply goes out. When someone on our side wrote
 * after the answer was drafted, they answered by hand and the draft is dropped. When they wrote
 * again, that is stored as a reply and the answer waits, so the next draft answers what they said last.
 */
const checkAnswerStillFits = async (
  ctx: Ctx,
  chatId: string
): Promise<void> => {
  const since = ctx.touch.createdAt.toISOString();
  const later = (await chatSince(ctx, chatId, since)).filter(
    (m) => m.at > since
  );
  if (later.some((m) => !m.fromThem)) {
    throw new SkipTouch(ANSWERED_IN_CHAT);
  }
  await holdForNewer(
    ctx,
    chatId,
    later.filter((m) => m.fromThem),
    "they wrote again; the answer is redrafted first"
  );
};

/** Stores their newer LinkedIn messages as replies and holds the send, or returns when there are none. */
const holdForNewer = async (
  ctx: Ctx,
  chatId: string,
  theirs: readonly ChatMessage[],
  why: string
): Promise<void> => {
  const { deps, sender, person } = ctx;
  if (!theirs.length) {
    return;
  }
  const at = deps.now();
  await inSeries(theirs, (m) =>
    recordEvent(deps.db, {
      at,
      dedupeKey: `li-msg:${m.id}`,
      payload: {
        at: m.at,
        chat_id: chatId,
        message_id: m.id,
        sender: sender.id,
        ...(m.text ? { text: m.text } : {}),
      },
      personId: person.id,
      source: "unipile",
      type: "message.reply",
    })
  );
  throw new NotAttempted(why);
};

const withdrawAction = async (ctx: Ctx, account: string): Promise<void> => {
  const { deps, touch, enrollment, person } = ctx;
  const invites = await beforeWrite(ctx, () =>
    deps.linkedin.listSentInvites(account)
  );
  const invite = invites.find((i) => i.providerId === person.providerId);
  if (invite) {
    await authorize(ctx, unipileCalls.cancelInvite(account, invite.requestId));
    await deps.linkedin.cancelInvite(account, invite.requestId);
  }
  await finishTouch(deps, touch, "sent", {
    result: { requestId: invite?.requestId ?? null },
  });
  await setEnrollment(
    deps.db,
    enrollment.id,
    { state: "withdrawn", stopReason: "no accept in 21 days" },
    deps.now()
  );
};

const linkedInAction = (ctx: Ctx): Promise<void> => {
  const account = need(
    ctx.sender.accountId,
    "the sender has no LinkedIn account id"
  );
  switch (ctx.touch.kind) {
    case "resolve":
      return resolveAction(ctx, account);
    case "invite":
      return inviteAction(ctx, account);
    case "dm1":
      return dm1Action(ctx, account);
    case "dm2":
      return dm2Action(ctx, account);
    case "inmail":
    case "inmail_paid":
      return inmailAction(ctx, account);
    case "reply":
      return replyAction(ctx, account);
    case "withdraw":
      return withdrawAction(ctx, account);
    default:
      throw new NotAttempted(`not a LinkedIn touch: ${ctx.touch.kind}`);
  }
};

/** The Corsair calls an X touch could make, for checking a standing approval before claiming it. */
const xLikelyCalls = (sender: SenderRow, c: Candidate): CorsairCall[] => {
  const account = sender.accountId ?? "";
  const userId = c.person.xUserId ?? "";
  const body = c.touch.body ?? "";
  switch (c.touch.kind) {
    case "x_dm1":
    case "x_dm2":
    case "x_answer":
      return [xCalls.sendDm(account, userId, body)];
    case "x_reply":
      return [
        xCalls.replyToPost(
          account,
          c.enrollment.profile?.xPost?.id ?? "",
          body
        ),
      ];
    default:
      return [];
  }
};

/** One X action per tick, the way the LinkedIn lane works: pick, claim, check again, then act. */
const runXSender = async (run: Run, sender: SenderRow): Promise<void> => {
  const { deps, report, allowWrites } = run;
  const live = allowWrites && deps.config.live;
  const writes = xWrites(sender);
  const kinds = live ? [...writes, ...LINKEDIN_READS] : LINKEDIN_READS;
  const candidates = pickable(
    run,
    sender,
    await dueCandidates(run, sender, [...writes, ...LINKEDIN_READS]),
    (c) => xLikelyCalls(sender, c)
  );
  if (allowWrites && !deps.config.live) {
    await listDryRun(run, sender, candidates, writes);
  }
  const picked = await pickTouch(deps, sender, candidates, kinds);
  const touch = picked ? await claim(deps, picked.touch) : undefined;
  if (!touch) {
    return;
  }
  const ctx = await load(deps, sender, touch, run.grants);
  const block = await blocker(ctx);
  if (block) {
    await skip(ctx, block, report);
    return;
  }
  const isRead = touch.kind === "resolve";
  try {
    await holdForReply(ctx);
    await xAction(ctx);
    if (isRead) {
      report.reads += 1;
    } else {
      report.sent += 1;
    }
    await pace(deps, sender, isRead);
  } catch (error) {
    await linkedInFailure(ctx, error, isRead, report);
  }
};

/** Ends an X enrollment at its profile read: no account, private, gone quiet, or nothing to answer. */
const xLeaveOut = async (
  ctx: Ctx,
  reason: string,
  result: Record<string, unknown>
): Promise<void> => {
  const { deps, touch, enrollment, person } = ctx;
  await finishTouch(deps, touch, "sent", { result });
  await setEnrollment(
    deps.db,
    enrollment.id,
    { state: "skipped", stopReason: reason },
    deps.now()
  );
  deps.log(`X: left ${person.fullName} out (${reason})`);
};

/**
 * Reads their X profile and newest posts, and picks the route: a DM when their DMs are open to the
 * sender, else a public reply on a post from the last three weeks, else nothing.
 *
 * @remarks
 * Someone with no post in 60 days, a private account, or a DM conversation with the sender from
 * before they were enrolled is left out, the last for the sender to write to personally.
 */
const xResolveAction = async (ctx: Ctx, account: string): Promise<void> => {
  const { deps, sender, enrollment, person } = ctx;
  const at = deps.now();
  const handle = need(person.xHandle, "no X handle");
  const api: XApiCall[] = [];
  const user = await deps.x.user(account, handle);
  api.push({ cents: X_CENTS.userRead ?? 0, op: "users.getByUsername" });
  await addUsage(deps.db, sender, "reads", at);
  if (!user) {
    await xLeaveOut(ctx, "no X account under that handle", {
      handle,
      ...costOf(api),
    });
    return;
  }
  await deps.db
    .update(personTable)
    .set({ xUserId: user.id })
    .where(eq(personTable.id, person.id));
  if (user.protected) {
    await xLeaveOut(ctx, "their X account is private", costOf(api));
    return;
  }
  const last = user.lastPostAt;
  if (!last || addDays(new Date(last), X_INACTIVE_DAYS) < at) {
    await xLeaveOut(ctx, `no post on X in ${X_INACTIVE_DAYS} days`, {
      last_post_at: last ?? null,
      ...costOf(api),
    });
    return;
  }
  const history = await xPriorConversation(ctx, user.id, api);
  if (history) {
    await recordEvent(deps.db, {
      at,
      dedupeKey: `x-history:${enrollment.id}`,
      payload: { last: history, sender: sender.id },
      personId: person.id,
      source: "engine",
      type: "x.history",
    });
    await finishTouch(deps, ctx.touch, "sent", { result: costOf(api) });
    await setEnrollment(
      deps.db,
      enrollment.id,
      {
        state: "stopped",
        stopReason: "already in a conversation with the sender on X",
      },
      at
    );
    deps.log(
      `left ${person.fullName} to ${sender.owner}: they already have an X conversation (last ${history})`
    );
    return;
  }
  const posts = await deps.x.recentPosts(account, user.id);
  api.push({
    cents: (X_CENTS.postRead ?? 0) * posts.length,
    op: "users.posts",
  });
  const fresh = posts.find(
    (p) => addDays(new Date(p.at), X_REPLY_POST_DAYS) >= at
  );
  let route: "dm" | "reply" | undefined;
  if (user.dmOpen === true) {
    route = "dm";
  } else if (fresh) {
    route = "reply";
  }
  const facts = {
    ...enrollment.profile,
    headline: user.description,
    xDmOpen: user.dmOpen === true,
    xLastPostAt: last,
    xPost: route === "reply" ? fresh : undefined,
    xPosts: posts.slice(0, 5),
    xRoute: route,
  };
  await setEnrollment(deps.db, enrollment.id, { profile: facts }, at);
  const result = {
    dm_open: user.dmOpen === true,
    last_post_at: last,
    route: route ?? null,
    ...costOf(api),
  };
  if (!route) {
    await xLeaveOut(
      ctx,
      `DMs closed and no post in ${X_REPLY_POST_DAYS} days to reply to`,
      result
    );
    return;
  }
  await finishTouch(deps, ctx.touch, "sent", { result });
  await setEnrollment(
    deps.db,
    enrollment.id,
    { state: "resolved", stepDueAt: at },
    at
  );
  deps.log(
    `resolved ${person.fullName} on X: ${route === "dm" ? "DMs open" : "DMs closed, public reply"}`
  );
};

/**
 * Their DM conversation with the sender from before enrollment, as its newest message's time. A
 * failed lookup counts as none.
 */
const xPriorConversation = async (
  ctx: Ctx,
  userId: string,
  api: XApiCall[]
): Promise<string | undefined> => {
  const { deps, enrollment } = ctx;
  try {
    const chat = await readXChat(deps, ctx.sender, userId);
    api.push(...xReadCost(chat));
    const before = addMinutes(
      enrollment.createdAt,
      -HISTORY_GRACE_MINUTES
    ).toISOString();
    return chat.messages.filter((m) => m.at < before).at(-1)?.at;
  } catch (error) {
    deps.log(
      `X history check failed for ${ctx.person.fullName}, continuing: ${(error as Error).message}`
    );
  }
};

/** What reading a conversation cost: each event X returned is billed. */
const xReadCost = ({ read }: XConversation): XApiCall[] => [
  ...(read.chat
    ? [
        {
          cents: (X_CENTS.dmEvent ?? 0) * read.chat,
          op: "chat.conversations.listEvents",
        },
      ]
    : []),
  ...(read.dm
    ? [
        {
          cents: (X_CENTS.dmEvent ?? 0) * read.dm,
          op: "directMessages.events.listWithParticipant",
        },
      ]
    : []),
];

/**
 * Reads their X conversation right before a follow-up goes out. A message from them since the sequence
 * started is stored as a reply and the send waits.
 */
const checkFreshXReply = async (
  ctx: Ctx,
  userId: string,
  api: XApiCall[]
): Promise<void> => {
  const { deps, enrollment, sender } = ctx;
  const chat = await beforeWrite(ctx, () => readXChat(deps, sender, userId));
  api.push(...xReadCost(chat));
  if (
    (
      await recordXReplies(deps, sender, enrollment, userId, chat, {
        notSent: ctx.touch.id,
      })
    ).length
  ) {
    throw new NotAttempted(
      "they wrote back on X; their reply is handled first"
    );
  }
  const now = await getEnrollment(deps.db, enrollment.id);
  if (now?.stopReason === WRITTEN_BY_HAND) {
    throw new SkipTouch(WRITTEN_BY_HAND);
  }
};

/**
 * Reads the X conversation right before an answer to their reply goes out, as `checkAnswerStillFits`
 * does on LinkedIn.
 */
const checkXAnswerStillFits = async (
  ctx: Ctx,
  userId: string,
  api: XApiCall[]
): Promise<XConversation> => {
  const { deps, enrollment, sender } = ctx;
  const since = ctx.touch.createdAt.toISOString();
  const chat = await beforeWrite(ctx, () => readXChat(deps, sender, userId));
  api.push(...xReadCost(chat));
  const later = chat.messages.filter((m) => m.at > since);
  if (later.some((m) => m.mine)) {
    throw new SkipTouch("someone already answered them on X");
  }
  if (later.length) {
    await recordXReplies(deps, sender, enrollment, userId, chat);
    throw new NotAttempted(
      "they wrote again on X; the answer is redrafted first"
    );
  }
  return chat;
};

/**
 * Seals an approved answer and sends it in their encrypted conversation.
 *
 * @remarks
 * Sealed once and sent once: X takes the same sealed message again but would deliver a second sealing
 * as a second message, so a send with an unknown outcome is left to the next read of the conversation.
 */
const sendInXChat = async (
  ctx: Ctx,
  to: { readonly account: string; readonly userId: string },
  body: string,
  encoded: NonNullable<XConversation["encoded"]>
): Promise<WriteResult> => {
  const { deps, sender } = ctx;
  const signer = deps.xchatSigner;
  const me = sender.config.x_user_id;
  if (!(signer && me)) {
    throw new ForAPerson(
      "their chat is encrypted and no sending key is saved; send it in the X app"
    );
  }
  const result = await beforeWrite(ctx, async () =>
    signer.seal({
      account: sender.id,
      events: encoded.events,
      keyEvents: encoded.keyEvents,
      me,
      publicKeys: await deps.x.publicKeys(to.account, [me, to.userId]),
      text: body,
      to: to.userId,
    })
  );
  if ("refused" in result) {
    const { later, reason } = result.refused;
    throw later
      ? new NotAttempted(`X Chat answer not sealed: ${reason}`)
      : new ForAPerson(`${reason}; send it in the X app`);
  }
  await authorize(ctx, xCalls.sendChat(to.account, to.userId, result.sealed));
  return deps.x.sendChat(to.account, to.userId, result.sealed);
};

/** X refused an answer: they are in a conversation already, so a person sends it and their lane goes on. */
const answerRefused = (error: unknown): unknown => {
  if (error instanceof NotAttempted || error instanceof ForAPerson) {
    return error;
  }
  const c = classifyError(error);
  return c.kind === "failed"
    ? new ForAPerson(`X refused it (${c.message}); send it in the X app`)
    : error;
};

/** A DM on X: the first message, the follow-up, or an approved answer to their reply. */
const xDmAction = async (ctx: Ctx, account: string): Promise<void> => {
  const { deps, sender, touch, enrollment, person } = ctx;
  const at = deps.now();
  const userId = need(person.xUserId, "no X user id");
  const body = need(touch.body, "no message text");
  const api: XApiCall[] = [];
  let encoded: XConversation["encoded"];
  if (touch.kind === "x_dm2") {
    await checkFreshXReply(ctx, userId, api);
  } else if (touch.kind === "x_answer") {
    await checkTimes(ctx);
    ({ encoded } = await checkXAnswerStillFits(ctx, userId, api));
  }
  let result: WriteResult;
  try {
    if (encoded) {
      result = await sendInXChat(ctx, { account, userId }, body, encoded);
    } else {
      await authorize(ctx, xCalls.sendDm(account, userId, body));
      result = await deps.x.sendDm(account, userId, body);
    }
  } catch (error) {
    throw touch.kind === "x_answer" ? answerRefused(error) : error;
  }
  api.push({
    cents: X_CENTS.dmSend ?? 0,
    op: encoded ? "chat.messages.send" : "directMessages.sendToParticipant",
  });
  await addUsage(deps.db, sender, "dms", at);
  await sent(ctx, result, costOf(api));
  if (touch.kind === "x_dm1") {
    await setEnrollment(
      deps.db,
      enrollment.id,
      {
        chatId: result.id ?? null,
        state: "dm1_sent",
        stepDueAt: addDays(at, 4),
      },
      at
    );
  } else if (touch.kind === "x_dm2") {
    await setEnrollment(
      deps.db,
      enrollment.id,
      {
        chatId: result.id ?? enrollment.chatId,
        state: "dm2_sent",
        stepDueAt: addDays(at, 7),
      },
      at
    );
  }
};

/** One public reply on their recent post, when their DMs are closed. No follow-up comes after it. */
/** Public replies are written by hand now (the team, 11-26): nothing posts one through the X API. */
const xReplyAction = (_ctx: Ctx, _account: string): Promise<void> =>
  Promise.reject(
    new NotAttempted("public X replies are written by hand from Slack")
  );

const xAction = (ctx: Ctx): Promise<void> => {
  const account = need(
    ctx.sender.accountId,
    "the sender has no X connection (Account N)"
  );
  switch (ctx.touch.kind) {
    case "resolve":
      return xResolveAction(ctx, account);
    case "x_dm1":
    case "x_dm2":
    case "x_answer":
      return xDmAction(ctx, account);
    case "x_reply":
      return xReplyAction(ctx, account);
    default:
      throw new NotAttempted(`not an X touch: ${ctx.touch.kind}`);
  }
};

/** Blocks people who must stop getting Instantly emails. Ignores pauses and windows; retries until it lands. */
const runEmailStops = async (run: Run, sender: SenderRow): Promise<void> => {
  const { deps, report } = run;
  const due = await deps.db
    .select()
    .from(touchTable)
    .where(
      and(
        eq(touchTable.senderId, sender.id),
        eq(touchTable.kind, "email_stop"),
        eq(touchTable.state, "approved"),
        lte(touchTable.dueAt, deps.now())
      )
    )
    .orderBy(asc(touchTable.dueAt), asc(touchTable.id))
    .limit(100);
  await inSeries(due, async (touch) => {
    const ctx = await load(deps, sender, touch, run.grants);
    const { email } = ctx.person;
    if (!email) {
      await finishTouch(deps, touch, "skipped", { error: "no email" });
      return;
    }
    if (!deps.config.live) {
      report.dryRun.push(describe(ctx));
      deps.log(`DRY RUN would block in Instantly ${describe(ctx)}`);
      return;
    }
    const claimed = await claim(deps, touch);
    if (!claimed) {
      return;
    }
    try {
      await authorizeSend(
        deps,
        [claimed],
        instantlyCalls.blockEmail(email),
        run.grants
      );
      const result = await deps.email.blockEmail(email);
      await finishTouch(deps, claimed, "sent", { result });
      report.sent += 1;
      deps.log(`SENT ${describe(ctx)}`);
    } catch (error) {
      const c = classifyError(error);
      await release(deps, claimed, {
        error: `${c.kind}: ${c.message}`,
        retryInMinutes: STOP_RETRY_MINUTES,
      });
      report.failed += 1;
      deps.log(
        `email_stop #${touch.id} ${c.kind}, retrying in ${STOP_RETRY_MINUTES} min: ${c.message}`
      );
    }
  });
};

interface Ready {
  readonly ctx: Ctx;
  readonly lead: EmailLead;
}

const WHITESPACE = /\s+/;

const toLead = (ctx: Ctx): EmailLead => {
  const { person, company } = ctx;
  const [first, ...rest] = person.fullName.split(WHITESPACE);
  const row = person.data;
  return {
    company_name: company?.name,
    custom_variables: {
      city: row.metro || null,
      headcount: company?.employees ?? null,
      signals: row.signals || null,
      tier: person.tier,
    },
    email: need(person.email, "no email"),
    first_name: person.firstName ?? first,
    job_title: person.title ?? undefined,
    last_name: rest.join(" ") || undefined,
    personalization:
      person.research?.email_first_line || row.email_first_line || undefined,
    website: company?.domain ?? undefined,
  };
};

const claimBatch = async (
  run: Run,
  sender: SenderRow,
  batch: readonly Candidate[]
): Promise<Ready[]> => {
  const ready: Ready[] = [];
  await inSeries(batch, async (c) => {
    const touch = await claim(run.deps, c.touch);
    if (!touch) {
      return;
    }
    const ctx = await load(run.deps, sender, touch, run.grants);
    const block =
      (await blocker(ctx)) ?? (ctx.person.email ? undefined : "no email");
    if (block) {
      await skip(ctx, block, run.report);
      return;
    }
    ready.push({ ctx, lead: toLead(ctx) });
  });
  return ready;
};

/** Takes approval for the batch; touches no grant covers go back to the queue. */
const approveBatch = async (
  run: Run,
  campaignId: string,
  ready: readonly Ready[]
): Promise<Ready[]> => {
  const { deps } = run;
  const call = instantlyCalls.addLeads(
    campaignId,
    ready.map((r) => r.lead)
  );
  const auth = await authorizeSend(
    deps,
    ready.map((r) => r.ctx.touch),
    call,
    run.grants
  );
  if (!auth.refused.length) {
    return [...ready];
  }
  const refused = new Set(auth.refused.map((t) => t.id));
  await inSeries(auth.refused, (t) =>
    release(deps, t, {
      error: `waiting for approval: ${auth.reason}`,
      retryInMinutes: HOLD_MINUTES,
    })
  );
  const rest = ready.filter((r) => !refused.has(r.ctx.touch.id));
  if (rest.length) {
    await authorizeSend(
      deps,
      rest.map((r) => r.ctx.touch),
      instantlyCalls.addLeads(
        campaignId,
        rest.map((r) => r.lead)
      ),
      run.grants
    );
  }
  return rest;
};

/** New leads, in one batch, inside today's cap and the plan's lifetime budget. */
const runEmailAdds = async (run: Run, sender: SenderRow): Promise<void> => {
  const { deps, report } = run;
  const at = deps.now();
  const uploaded = Number((await kvGet(deps.db, "instantly:uploaded")) ?? 0);
  const lifetimeLeft = deps.config.instantlyUploadBudget - uploaded;
  const room = Math.min(
    await remaining(deps.db, sender, "emailAdds", at),
    lifetimeLeft,
    100
  );
  const { campaignId } = sender;
  if (room <= 0 || !campaignId) {
    return;
  }
  const batch = approvedOrCovered(
    run,
    await dueCandidates(run, sender, ["email_add"]),
    () => [instantlyCalls.addLeads(campaignId, [])]
  ).slice(0, room);

  if (!deps.config.live) {
    await inSeries(batch, async (c) => {
      const ctx = await load(deps, sender, c.touch, run.grants);
      const block =
        (await blocker(ctx)) ?? (ctx.person.email ? undefined : "no email");
      report.dryRun.push(
        `${describe(ctx)}${block ? ` [would skip: ${block}]` : ""} [${approvalNote(c.touch)}]`
      );
    });
    if (batch.length) {
      deps.log(
        `DRY RUN would add ${batch.length} lead(s) to Instantly campaign ${campaignId}`
      );
    }
    return;
  }

  const claimed = await claimBatch(run, sender, batch);
  const ready = claimed.length
    ? await approveBatch(run, campaignId, claimed)
    : [];
  if (!ready.length) {
    return;
  }
  try {
    await addBatch(run, sender, campaignId, ready, uploaded);
  } catch (error) {
    await addBatchFailed(run, sender, ready, uploaded, error);
  }
};

const addBatch = async (
  run: Run,
  sender: SenderRow,
  campaignId: string,
  ready: readonly Ready[],
  uploaded: number
): Promise<void> => {
  const { deps, report } = run;
  const at = deps.now();
  const result = await deps.email.addLeads(
    campaignId,
    ready.map((r) => r.lead)
  );
  const counted = result.parseWarning ? ready.length : result.uploaded;
  await kvSet(deps.db, "instantly:uploaded", String(uploaded + counted));
  if (result.remainingInPlan !== undefined) {
    await kvSet(
      deps.db,
      "instantly:remaining_in_plan",
      String(result.remainingInPlan)
    );
  }
  await addUsage(deps.db, sender, "emailAdds", at, counted);
  await inSeries(ready, async ({ ctx, lead }) => {
    const leadId = result.createdIds[lead.email.toLowerCase()];
    if (leadId || result.parseWarning) {
      await finishTouch(deps, ctx.touch, "sent", {
        result: { leadId: leadId ?? null },
      });
      await setEnrollment(
        deps.db,
        ctx.enrollment.id,
        { leadId: leadId ?? null, state: "enrolled" },
        at
      );
      report.sent += 1;
      return;
    }
    await finishTouch(deps, ctx.touch, "skipped", {
      error: "Instantly skipped it (already in the workspace or blocklisted)",
    });
    await setEnrollment(
      deps.db,
      ctx.enrollment.id,
      { state: "skipped", stopReason: "skipped by Instantly" },
      at
    );
    report.skipped += 1;
  });
  deps.log(
    `added ${result.uploaded} lead(s) to Instantly (${result.skipped} skipped)`
  );
};

const addBatchFailed = async (
  run: Run,
  sender: SenderRow,
  ready: readonly Ready[],
  uploaded: number,
  error: unknown
): Promise<void> => {
  const { deps, report } = run;
  const at = deps.now();
  if (error instanceof NotAttempted) {
    await inSeries(ready, ({ ctx }) =>
      release(deps, ctx.touch, {
        error: error.message,
        retryInMinutes: HOLD_MINUTES,
      })
    );
    deps.log(`held ${ready.length} Instantly add(s): ${error.message}`);
    return;
  }
  const c = classifyError(error);
  await inSeries(ready, async ({ ctx }) => {
    if (c.kind === "limit" || c.kind === "approval") {
      await release(deps, ctx.touch, {
        error:
          c.kind === "approval"
            ? "Corsair asked for a person's approval"
            : c.message,
      });
    } else if (c.kind === "unknown") {
      await finishTouch(deps, ctx.touch, "unknown", { error: c.message });
      await setEnrollment(
        deps.db,
        ctx.enrollment.id,
        { leadId: null, state: "enrolled" },
        at
      );
    } else {
      await finishTouch(deps, ctx.touch, "failed", { error: c.message });
      await setEnrollment(
        deps.db,
        ctx.enrollment.id,
        {
          state: "failed",
          stopReason: `email_add: ${c.message}`.slice(0, 300),
        },
        at
      );
    }
  });
  if (c.kind === "unknown") {
    await kvSet(deps.db, "instantly:uploaded", String(uploaded + ready.length));
    await addUsage(deps.db, sender, "emailAdds", at, ready.length);
    report.unknown += ready.length;
  } else if (c.kind === "limit") {
    await pauseForLimit(deps, sender, c.message, report);
  } else if (c.kind === "approval") {
    await holdForApproval(deps, sender, c.message, report);
  } else {
    report.failed += ready.length;
  }
  deps.log(`Instantly add ${c.kind}: ${c.message}`);
};
