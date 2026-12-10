import {
  and,
  asc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  or,
} from "drizzle-orm";
import {
  addUsage,
  leadZone,
  openIn,
  remaining,
  windowOf,
} from "#engine/outbound/caps.js";
import { providerStatus } from "#engine/outbound/channels/errors.js";
import {
  type EnrollmentRow,
  enrollmentTable,
  getEnrollment,
  kvGet,
  kvSet,
  type PersonRow,
  personTable,
  recordEvent,
  type SenderRow,
  senderTable,
  setEnrollment,
  suppressionTable,
  type TouchRow,
  touchTable,
} from "#engine/outbound/db.js";
import {
  backOffLinkedIn,
  clearLinkedInBackoff,
  LINKEDIN_BACKING_OFF,
  linkedInBackoff,
} from "#engine/outbound/engine/backoff.js";
import {
  readChatMessages,
  storeMessages,
  writtenByHand,
} from "#engine/outbound/engine/conversation.js";
import type { Deps } from "#engine/outbound/engine/deps.js";
import {
  ownWriting,
  processInbound,
  webhooksCover,
} from "#engine/outbound/engine/inbound.js";
import { syncMeetings } from "#engine/outbound/engine/meetings.js";
import { invitedWithFixedNote } from "#engine/outbound/engine/plan.js";
import {
  readsXChat,
  syncXChats,
  WATCHED_X,
} from "#engine/outbound/engine/xinbox.js";
import { applyReplies, sortReplies } from "#engine/outbound/replies.js";
import {
  addDays,
  addHours,
  addMinutes,
  inSeries,
} from "#engine/outbound/time.js";

/**
 * Webhook events first (`inbound.ts`), then polls. Polls stay for what events don't bring in time
 * (Unipile's accept event can lag hours, Instantly Growth has no webhooks) and as the backup for what
 * they do. Every reply, accept and bounce is stored as an event first; stops are applied from the stored
 * events, so a crash between the two can't lose a stop.
 */

/** Accepts are looked for this often (only while LinkedIn is awake), so DM 1 goes out within minutes. */
const INVITE_SYNC_MINUTES = 4;
const CHAT_SYNC_MINUTES = 20;
/** While webhooks bring every LinkedIn message, the chats are read only as a check. */
const CHAT_SYNC_COVERED_MINUTES = 120;
const REPLY_SYNC_MINUTES = 15;
const LEAD_STATUS_SYNC_HOURS = 6;
/** How long a finished lane is still watched for a late reply. */
const LATE_REPLY_DAYS = 30;

/** X DMs are read this often per lead: each read is billed per message returned. */
const X_DM_SYNC_HOURS = 4;
/** The same read, for an account whose X Chat is read: only a backup there. */
const X_DM_SYNC_BACKUP_HOURS = 12;

const WATCHED_LINKEDIN = [
  "queued",
  "resolved",
  "invited",
  "connected",
  "dm1_sent",
  "dm2_sent",
];

export interface SyncReport {
  accepted: number;
  bounced: number;
  errors: string[];
  /** Senders whose read failed this pass: a reply to them may be unread, so nothing of theirs goes out. */
  failed: string[];
  reconciled: number;
  replies: number;
}

export const emptySyncReport = (): SyncReport => ({
  accepted: 0,
  bounced: 0,
  errors: [],
  failed: [],
  reconciled: 0,
  replies: 0,
});

const isDue = async (
  deps: Deps,
  key: string,
  minutes: number,
  force: boolean
): Promise<boolean> => {
  if (force) {
    return true;
  }
  const last = await kvGet(deps.db, key);
  return !last || addMinutes(new Date(last), minutes) <= deps.now();
};

/**
 * Whether a LinkedIn account should be read now.
 *
 * @remarks
 * LinkedIn is read only while someone could be sent to: the sender's own hours in `sender` mode, and
 * in `lead` mode while the working day is on for at least one lead it is watching. A send happens only
 * inside the same window, so every tick that sends has synced first.
 */
const linkedInAwake = async (
  deps: Deps,
  sender: SenderRow
): Promise<boolean> => {
  const window = windowOf(sender);
  const at = deps.now();
  if (window.mode === "sender") {
    return openIn(window, sender.timezone, at);
  }
  const zones = await deps.db
    .selectDistinct({ timezone: personTable.timezone })
    .from(enrollmentTable)
    .innerJoin(personTable, eq(personTable.id, enrollmentTable.personId))
    .where(
      and(
        eq(enrollmentTable.senderId, sender.id),
        or(
          inArray(
            enrollmentTable.state,
            sender.channel === "x" ? WATCHED_X : WATCHED_LINKEDIN
          ),
          and(
            eq(enrollmentTable.state, "done"),
            gte(enrollmentTable.updatedAt, addDays(at, -LATE_REPLY_DAYS))
          )
        )
      )
    );
  return zones.some((z) => openIn(window, leadZone(z, sender), at));
};

/**
 * Runs a sender's sync steps. A step that fails marks the sender as unread; a 429 on a LinkedIn account
 * also ends its pass and makes the next ones wait.
 */
const runSteps = async (
  deps: Deps,
  sender: SenderRow,
  steps: readonly (() => Promise<void>)[],
  report: SyncReport,
  force: boolean
): Promise<void> => {
  if (!steps.length) {
    return;
  }
  const onLinkedIn = sender.channel === "linkedin";
  const failed = (message: string) => {
    report.errors.push(`${sender.id}: ${message}`);
    if (!report.failed.includes(sender.id)) {
      report.failed.push(sender.id);
    }
    deps.log(`sync error ${sender.id}: ${message}`);
  };
  // With webhooks covering this account, a 429 on its chats hides no reply, so its sends go on.
  const limitedRead = async (message: string) => {
    if (await webhooksCover(deps, sender)) {
      deps.log(`sync ${sender.id}: ${message} (webhooks cover it)`);
    } else {
      failed(message);
    }
  };
  const backoff = onLinkedIn
    ? await linkedInBackoff(deps, sender.id)
    : undefined;
  if (backoff && !force && new Date(backoff.until) > deps.now()) {
    await limitedRead(LINKEDIN_BACKING_OFF);
    return;
  }
  let limited = false;
  await inSeries(steps, async (step) => {
    if (limited) {
      return;
    }
    try {
      await step();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      limited = onLinkedIn && providerStatus(message) === 429;
      if (limited) {
        await limitedRead(message);
      } else {
        failed(message);
      }
    }
  });
  if (limited) {
    await backOffLinkedIn(deps, sender.id, backoff);
  } else if (backoff) {
    await clearLinkedInBackoff(deps, sender.id);
  }
};

/**
 * Reads what happened since the last tick: accepts, replies, bounces, and unknown sends.
 *
 * @param deps - Engine dependencies.
 * @param opts - `force` reads every source now, ignoring the poll intervals and LinkedIn's hours.
 * @returns What was found; `errors` is non-empty when a source could not be read.
 */
export const syncAll = async (
  deps: Deps,
  opts: { force?: boolean } = {}
): Promise<SyncReport> => {
  const report = emptySyncReport();
  const force = Boolean(opts.force);
  await processInbound(deps, {
    reconcileDm: (e, chatId, ours) =>
      reconcileDm(deps, e, chatId, ours, report),
    reconcileXDm: (e, userId, events) =>
      reconcileXDm(deps, e, userId, events, report),
  });
  // Before the replies, so an answer to "booked!" is written knowing of the call.
  await syncMeetings(deps, report.errors, force);
  await sortReplies(deps);
  await applyReplies(deps, report);
  const senders = await deps.db
    .select()
    .from(senderTable)
    .where(eq(senderTable.enabled, true))
    .orderBy(asc(senderTable.id));
  await inSeries(senders, async (sender) => {
    let steps: (() => Promise<void>)[] = [];
    if (sender.channel === "email") {
      steps = [
        () => syncReplies(deps, sender, force),
        () => syncLeadStatuses(deps, sender, report, force),
      ];
    } else if (sender.channel === "x") {
      if (force || (await linkedInAwake(deps, sender))) {
        steps = [
          () =>
            syncXChats(deps, sender, force, (e, userId, chat) =>
              reconcileXDm(
                deps,
                e,
                userId,
                chat.messages.map((m) => ({
                  at: m.at,
                  senderId: m.mine ? undefined : userId,
                })),
                report
              )
            ),
          () => syncXDms(deps, sender, report, force),
        ];
      }
    } else if (force || (await linkedInAwake(deps, sender))) {
      steps = [
        () => syncInvites(deps, sender, report, force),
        () => syncChats(deps, sender, report, force),
        () => closeRefusedFollowUps(deps, sender, report),
      ];
    }
    await runSteps(deps, sender, steps, report, force);
  });
  await sortReplies(deps);
  await applyReplies(deps, report);
  return report;
};

const markTouchSent = async (
  deps: Deps,
  touch: TouchRow,
  note: string
): Promise<void> => {
  await deps.db
    .update(touchTable)
    .set({ doneAt: deps.now(), error: `reconciled: ${note}`, state: "sent" })
    .where(eq(touchTable.id, touch.id));
};

const connected = async (
  deps: Deps,
  sender: SenderRow,
  enrollmentId: number,
  personId: number,
  report: SyncReport
): Promise<void> => {
  const at = deps.now();
  await recordEvent(deps.db, {
    at,
    dedupeKey: `accept:${enrollmentId}`,
    personId,
    source: "unipile",
    type: "relation.accepted",
  });
  const enrollment = await getEnrollment(deps.db, enrollmentId);
  // A note that was the segment's fixed first message already asked what DM 1 would: wait for the
  // follow-up, as after an InMail.
  const asked =
    Boolean(enrollment?.inmailAt) ||
    (await invitedWithFixedNote(deps, enrollmentId));
  await setEnrollment(
    deps.db,
    enrollmentId,
    asked
      ? { connectedAt: at, state: "dm1_sent", stepDueAt: addDays(at, 4) }
      : {
          connectedAt: at,
          state: "connected",
          // DM 1 goes out as soon as the accept is seen (the team, 11-10), inside lead hours.
          stepDueAt: at,
        },
    at
  );
  report.accepted += 1;
  deps.log(`accepted: person ${personId} connected with ${sender.id}`);
};

interface UnknownInvite {
  readonly person: PersonRow;
  readonly touch: TouchRow;
}

/** How long after the attempt an unknown invite waits before sync judges it, so a slow list can catch up. */
const UNKNOWN_INVITE_SETTLE_MINUTES = 10;

/** Why an invite that never reached LinkedIn, even after one retry, is closed. */
export const INVITE_LOST_TWICE =
  "not sent: LinkedIn showed no invite after the attempt and after one retry";

const markInvited = (deps: Deps, touch: TouchRow, at: Date): Promise<unknown> =>
  setEnrollment(
    deps.db,
    touch.enrollmentId,
    {
      invitedAt: touch.claimedAt ?? at,
      state: "invited",
      stepDueAt: addDays(at, 21),
    },
    at
  );

/**
 * An invite whose outcome was unknown, and that LinkedIn shows no trace of: not in the full list of
 * pending invites, no request on the profile, not a connection. It never went out, so it goes back
 * in the queue, approved as it was. A second miss closes it and the enrollment, so it can't loop.
 *
 * @remarks
 * Before 11-12 such a touch stayed unknown and its profile was read again on every invite sync
 * (every 4 minutes), which used up the team's and the team's 60 reads a day and held their invites back.
 */
const retryLostInvite = async (
  deps: Deps,
  touch: TouchRow,
  person: PersonRow,
  at: Date,
  report: SyncReport
): Promise<void> => {
  // Kept in outbound_kv: the executor clears `result` when the retry's outcome is unknown again.
  const key = `invite-retry:${touch.id}`;
  if (await kvGet(deps.db, key)) {
    await deps.db
      .update(touchTable)
      .set({ doneAt: at, error: INVITE_LOST_TWICE, state: "failed" })
      .where(eq(touchTable.id, touch.id));
    await setEnrollment(
      deps.db,
      touch.enrollmentId,
      { state: "failed", stopReason: "invite never reached LinkedIn" },
      at
    );
    deps.log(`invite #${touch.id} to ${person.fullName}: ${INVITE_LOST_TWICE}`);
    report.reconciled += 1;
    return;
  }
  await deps.db
    .update(touchTable)
    .set({
      claimedAt: null,
      doneAt: null,
      dueAt: at,
      error: `retrying: LinkedIn showed no invite after "${touch.error ?? "no answer"}"`,
      state: "approved",
    })
    .where(eq(touchTable.id, touch.id));
  await kvSet(deps.db, key, at.toISOString());
  deps.log(
    `invite #${touch.id} to ${person.fullName} never reached LinkedIn; it goes out once more`
  );
  report.reconciled += 1;
};

/**
 * An invite that timed out: listed as pending means it went out; already a connection means it went
 * out and was accepted; neither, after one profile read, means it never went out (`retryLostInvite`).
 * Each unknown invite costs at most one profile read.
 */
const reconcileUnknownInvites = async (
  deps: Deps,
  sender: SenderRow,
  account: string,
  unknown: readonly UnknownInvite[],
  pending: ReadonlySet<string>,
  report: SyncReport
): Promise<void> => {
  const at = deps.now();
  await inSeries(unknown, async ({ touch, person }) => {
    if (!person.providerId) {
      return;
    }
    if (pending.has(person.providerId)) {
      await markTouchSent(deps, touch, "listed as a pending invite");
      await markInvited(deps, touch, at);
      report.reconciled += 1;
      return;
    }
    if (
      touch.claimedAt &&
      addMinutes(touch.claimedAt, UNKNOWN_INVITE_SETTLE_MINUTES) > at
    ) {
      return;
    }
    if ((await remaining(deps.db, sender, "reads", at)) <= 0) {
      return;
    }
    const profile = await deps.linkedin.getProfile(account, person.providerId);
    await addUsage(deps.db, sender, "reads", at);
    if (profile.networkDistance === "FIRST_DEGREE") {
      await markTouchSent(deps, touch, "already connected");
      await setEnrollment(
        deps.db,
        touch.enrollmentId,
        { invitedAt: touch.claimedAt ?? at },
        at
      );
      await connected(deps, sender, touch.enrollmentId, person.id, report);
      report.reconciled += 1;
      return;
    }
    if (profile.inviteStatus === "PENDING") {
      await markTouchSent(deps, touch, "pending on their profile");
      await markInvited(deps, touch, at);
      report.reconciled += 1;
      return;
    }
    await retryLostInvite(deps, touch, person, at, report);
  });
};

/** A pending invite the sent list doesn't show is read again after this long. */
const PENDING_RECHECK_HOURS = 24;

/**
 * An invite that left the pending list was accepted, or withdrawn or declined. One profile read tells
 * which. A profile that still shows the invite pending means the list missed it: the lead stays
 * invited, so an accept is still seen.
 */
const checkLeftInvites = async (
  deps: Deps,
  sender: SenderRow,
  account: string,
  invited: readonly { e: EnrollmentRow; providerId: string | null }[],
  pending: ReadonlySet<string>,
  report: SyncReport
): Promise<void> => {
  const at = deps.now();
  let outOfReads = false;
  await inSeries(invited, async ({ e, providerId }) => {
    if (outOfReads || !providerId || pending.has(providerId)) {
      return;
    }
    if (e.invitedAt && addMinutes(e.invitedAt, 10) > at) {
      return;
    }
    const checked = e.profile?.inviteCheckedAt;
    if (checked && addHours(new Date(checked), PENDING_RECHECK_HOURS) > at) {
      return;
    }
    if ((await remaining(deps.db, sender, "reads", at)) <= 0) {
      outOfReads = true;
      return;
    }
    const profile = await deps.linkedin.getProfile(account, providerId);
    await addUsage(deps.db, sender, "reads", at);
    if (profile.networkDistance === "FIRST_DEGREE") {
      await connected(deps, sender, e.id, e.personId, report);
    } else if (profile.inviteStatus === "PENDING") {
      // The list of sent invites missed it, but LinkedIn still shows it pending: keep watching for
      // the accept, and look again tomorrow.
      await setEnrollment(
        deps.db,
        e.id,
        { profile: { ...e.profile, inviteCheckedAt: at.toISOString() } },
        at
      );
    } else {
      await setEnrollment(
        deps.db,
        e.id,
        {
          state: "invite_gone",
          stopReason: `invite ${profile.inviteStatus ?? "no longer pending"}`,
        },
        at
      );
    }
  });
};

const syncInvites = async (
  deps: Deps,
  sender: SenderRow,
  report: SyncReport,
  force: boolean
): Promise<void> => {
  const { db } = deps;
  // Before 11-10 a still-pending invite the sent list missed was closed as "invite PENDING", and an
  // accept after that went unseen. Those go back to being watched.
  await db
    .update(enrollmentTable)
    .set({ state: "invited", stopReason: null, updatedAt: deps.now() })
    .where(
      and(
        eq(enrollmentTable.senderId, sender.id),
        eq(enrollmentTable.state, "invite_gone"),
        eq(enrollmentTable.stopReason, "invite PENDING")
      )
    );
  const invited = await db
    .select({ e: enrollmentTable, providerId: personTable.providerId })
    .from(enrollmentTable)
    .innerJoin(personTable, eq(personTable.id, enrollmentTable.personId))
    .where(
      and(
        eq(enrollmentTable.senderId, sender.id),
        eq(enrollmentTable.state, "invited")
      )
    )
    .orderBy(asc(enrollmentTable.id));
  const unknown = await db
    .select({ person: personTable, touch: touchTable })
    .from(touchTable)
    .innerJoin(enrollmentTable, eq(enrollmentTable.id, touchTable.enrollmentId))
    .innerJoin(personTable, eq(personTable.id, enrollmentTable.personId))
    .where(
      and(
        eq(touchTable.senderId, sender.id),
        eq(touchTable.kind, "invite"),
        eq(touchTable.state, "unknown")
      )
    );
  const key = `sync:invites:${sender.id}`;
  if (
    !(
      (invited.length || unknown.length) &&
      (await isDue(deps, key, INVITE_SYNC_MINUTES, force)) &&
      sender.accountId
    )
  ) {
    return;
  }
  const account = sender.accountId;
  const pending = new Set(
    (await deps.linkedin.listSentInvites(account)).map((i) => i.providerId)
  );
  await kvSet(db, key, deps.now().toISOString());
  await reconcileUnknownInvites(
    deps,
    sender,
    account,
    unknown,
    pending,
    report
  );
  await checkLeftInvites(deps, sender, account, invited, pending, report);
};

/** Follow-ups looked at per pass, so a backlog doesn't hold the tick. */
const REFUSED_FOLLOW_UPS_PER_PASS = 10;

/** Why a follow-up in an unanswered InMail thread is closed as failed. */
export const INMAIL_THREAD_CLOSED =
  "not sent: LinkedIn takes no second message in an InMail thread until they reply";

/**
 * Closes follow-ups that LinkedIn refused in an InMail thread.
 *
 * @remarks
 * Before 11-10 the engine sent the follow-up into the InMail's own chat, LinkedIn answered 422, and
 * the touch was left as an unknown outcome because Hub's error text carried no status the engine
 * could read. A chat that is read-only and holds nothing from us since the attempt proves it never
 * went out: the touch becomes failed and the enrollment is left alone, so the planner sends a
 * connection request instead. A failure here is logged and never holds the tick's sends.
 */
const closeRefusedFollowUps = async (
  deps: Deps,
  sender: SenderRow,
  report: SyncReport
): Promise<void> => {
  const account = sender.accountId;
  if (!account) {
    return;
  }
  const stuck = await deps.db
    .select({ chatId: enrollmentTable.chatId, touch: touchTable })
    .from(touchTable)
    .innerJoin(enrollmentTable, eq(enrollmentTable.id, touchTable.enrollmentId))
    .where(
      and(
        eq(touchTable.senderId, sender.id),
        eq(touchTable.kind, "dm2"),
        eq(touchTable.state, "unknown"),
        isNotNull(enrollmentTable.inmailAt),
        isNull(enrollmentTable.connectedAt),
        isNotNull(enrollmentTable.chatId)
      )
    )
    .orderBy(asc(touchTable.id))
    .limit(REFUSED_FOLLOW_UPS_PER_PASS);
  await inSeries(stuck, async ({ chatId, touch }) => {
    if (!(chatId && touch.claimedAt)) {
      return;
    }
    try {
      if (!(await deps.linkedin.chatRestricted(account, chatId))) {
        return;
      }
      const from = addMinutes(touch.claimedAt, -1).toISOString();
      const messages = await deps.linkedin.listMessages(account, chatId, from);
      if (messages.some((m) => !m.fromThem && m.at >= from)) {
        return;
      }
      await deps.db
        .update(touchTable)
        .set({
          doneAt: deps.now(),
          error: INMAIL_THREAD_CLOSED,
          state: "failed",
        })
        .where(eq(touchTable.id, touch.id));
      report.reconciled += 1;
      deps.log(`follow-up #${touch.id} closed: ${INMAIL_THREAD_CLOSED}`);
    } catch (error) {
      deps.log(
        `could not check follow-up #${touch.id}: ${(error as Error).message}`
      );
    }
  });
};

const chatReadKey = (chatId: string) => `sync:chat-read:${chatId}`;

/** Enrollments with a DM whose send timed out: their chat is read again even when nothing new is in it. */
const withUnknownDm = async (
  deps: Deps,
  senderId: string
): Promise<Set<number>> => {
  const rows = await deps.db
    .select({ id: touchTable.enrollmentId })
    .from(touchTable)
    .where(
      and(
        eq(touchTable.senderId, senderId),
        inArray(touchTable.kind, ["dm1", "dm2"]),
        eq(touchTable.state, "unknown")
      )
    );
  return new Set(rows.map((r) => r.id));
};

/** How often a chat is read again for a message its list entry promises and its messages don't show. */
const MISSING_READS = 3;

/**
 * Remembers a chat as read up to its newest message, once a read shows that message.
 *
 * @remarks
 * On 12-02 a lead's "Hey" was in the chat list's time but not in the messages the same read got, and the
 * chat was taken as read: nobody saw it until they wrote again. So it is read again, a few times.
 */
const rememberRead = async (
  deps: Deps,
  chatId: string,
  lastMessageAt: string,
  newest: string
): Promise<void> => {
  const key = `sync:chat-missing:${chatId}`;
  if (newest < lastMessageAt) {
    const before = await kvGet(deps.db, key);
    const [at, n] = (before ?? "").split(" ");
    const reads = at === lastMessageAt ? Number(n) + 1 : 1;
    await kvSet(deps.db, key, `${lastMessageAt} ${reads}`);
    if (reads < MISSING_READS) {
      deps.log(
        `chat ${chatId}: its list shows a message at ${lastMessageAt} that its messages don't; reading it again`
      );
      return;
    }
  }
  await kvSet(deps.db, chatReadKey(chatId), lastMessageAt);
};

/**
 * Reads the chats with news since the last full pass, oldest news first.
 *
 * @remarks
 * Each chat read is remembered by its newest message, so a pass that fails half-way goes on from there
 * next time instead of reading the same chats again. A 429 ends the pass; until one completes the
 * sender counts as unread and sends nothing.
 */
const syncChats = async (
  deps: Deps,
  sender: SenderRow,
  report: SyncReport,
  force: boolean
): Promise<void> => {
  const { db } = deps;
  const at = deps.now();
  const active = await db
    .select({ e: enrollmentTable, providerId: personTable.providerId })
    .from(enrollmentTable)
    .innerJoin(personTable, eq(personTable.id, enrollmentTable.personId))
    .where(
      and(
        eq(enrollmentTable.senderId, sender.id),
        isNotNull(personTable.providerId),
        or(
          inArray(enrollmentTable.state, [
            "invited",
            "connected",
            "dm1_sent",
            "dm2_sent",
          ]),
          and(
            inArray(enrollmentTable.state, ["done", "replied", "withdrawn"]),
            gte(enrollmentTable.updatedAt, addDays(at, -LATE_REPLY_DAYS))
          )
        )
      )
    );
  const key = `sync:chats:${sender.id}`;
  const minutes = (await webhooksCover(deps, sender))
    ? CHAT_SYNC_COVERED_MINUTES
    : CHAT_SYNC_MINUTES;
  if (
    !(
      active.length &&
      (await isDue(deps, key, minutes, force)) &&
      sender.accountId
    )
  ) {
    return;
  }
  const account = sender.accountId;
  const last = await kvGet(db, key);
  const after = (
    last ? addMinutes(new Date(last), -30) : addDays(at, -3)
  ).toISOString();
  const inbox = sender.config.inbox_id ?? "CLASSIC_PRIMARY";
  const chats = await deps.linkedin.listRecentChats(account, inbox, after);
  const byProvider = new Map(active.map((a) => [a.providerId ?? "", a.e]));
  const unknown = await withUnknownDm(deps, sender.id);
  const news = [...chats].sort((a, b) =>
    (a.lastMessageAt ?? "").localeCompare(b.lastMessageAt ?? "")
  );

  let failure: Error | undefined;
  let limited = false;
  await inSeries(news, async ({ chatId, lastMessageAt, providerId }) => {
    const e = providerId ? byProvider.get(providerId) : undefined;
    if (!e || limited) {
      return;
    }
    const read = lastMessageAt
      ? await kvGet(db, chatReadKey(chatId))
      : undefined;
    if (read && read === lastMessageAt && !unknown.has(e.id)) {
      return;
    }
    try {
      const newest = await readChat(deps, sender, { chatId, e }, report);
      if (lastMessageAt) {
        await rememberRead(deps, chatId, lastMessageAt, newest);
      }
    } catch (error) {
      failure ??= error instanceof Error ? error : new Error(String(error));
      limited = providerStatus(failure.message) === 429;
    }
  });
  if (failure) {
    throw failure;
  }
  await kvSet(db, key, at.toISOString());
};

/** Reads a chat since the invite: stores it, its replies, and what it says about our sends. */
const readChat = async (
  deps: Deps,
  sender: SenderRow,
  { chatId, e }: { chatId: string; e: EnrollmentRow },
  report: SyncReport
): Promise<string> => {
  const at = deps.now();
  const since = (e.invitedAt ?? e.createdAt).toISOString();
  const messages = await readChatMessages(deps, sender, e, {
    after: since,
    id: chatId,
    whole: true,
  });
  if (!e.chatId) {
    await setEnrollment(deps.db, e.id, { chatId }, at);
  }
  await reconcileDm(
    deps,
    e,
    chatId,
    messages.filter((m) => !m.fromThem).map((m) => m.at),
    report
  );

  const replies = messages.filter((m) => m.fromThem && m.at > since);
  await inSeries(replies, (m) =>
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
      personId: e.personId,
      source: "unipile",
      type: "message.reply",
    })
  );
  const typed = (await writtenByHand(deps, e, messages)).at(-1);
  if (typed) {
    await ownWriting(deps, e, new Date(typed.at));
  }
  return messages.reduce((last, m) => (m.at > last ? m.at : last), "");
};

/** A LinkedIn message whose send timed out, found in the chat: it went out. */
const reconcileDm = async (
  deps: Deps,
  e: EnrollmentRow,
  chatId: string,
  ours: readonly string[],
  report: SyncReport
): Promise<void> => {
  const [unknownDm] = await deps.db
    .select()
    .from(touchTable)
    .where(
      and(
        eq(touchTable.enrollmentId, e.id),
        inArray(touchTable.kind, ["dm1", "dm2"]),
        eq(touchTable.state, "unknown")
      )
    );
  if (!unknownDm?.claimedAt) {
    return;
  }
  const from = addMinutes(unknownDm.claimedAt, -1).toISOString();
  if (!ours.some((sentAt) => sentAt >= from)) {
    return;
  }
  const at = deps.now();
  await markTouchSent(deps, unknownDm, "found in the chat");
  await setEnrollment(
    deps.db,
    e.id,
    {
      chatId,
      state: unknownDm.kind === "dm1" ? "dm1_sent" : "dm2_sent",
      stepDueAt: addDays(at, unknownDm.kind === "dm1" ? 4 : 7),
    },
    at
  );
  report.reconciled += 1;
};

const syncReplies = async (
  deps: Deps,
  sender: SenderRow,
  force: boolean
): Promise<void> => {
  const { db } = deps;
  if (!sender.campaignId) {
    return;
  }
  const at = deps.now();
  const [watched] = await db
    .select({ createdAt: enrollmentTable.createdAt })
    .from(enrollmentTable)
    .where(
      and(
        eq(enrollmentTable.senderId, sender.id),
        or(
          eq(enrollmentTable.state, "enrolled"),
          and(
            eq(enrollmentTable.state, "finished"),
            gte(enrollmentTable.updatedAt, addDays(at, -LATE_REPLY_DAYS))
          )
        )
      )
    )
    .orderBy(asc(enrollmentTable.createdAt))
    .limit(1);
  const key = `sync:replies:${sender.id}`;
  if (!(watched && (await isDue(deps, key, REPLY_SYNC_MINUTES, force)))) {
    return;
  }
  const last = await kvGet(db, key);
  const after = last
    ? addMinutes(new Date(last), -30).toISOString()
    : watched.createdAt.toISOString();
  const replies = await deps.email.listReplies(sender.campaignId, after);
  await inSeries(replies, async (r) => {
    const [person] = await db
      .select({ id: personTable.id })
      .from(personTable)
      .where(eq(personTable.email, r.leadEmail));
    if (!person) {
      return;
    }
    await recordEvent(db, {
      at,
      dedupeKey: `ie:${r.id}`,
      payload: {
        at: r.at,
        sender: sender.id,
        ...(r.text ? { text: r.text } : {}),
      },
      personId: person.id,
      source: "instantly",
      type: r.isAutoReply ? "email.auto_reply" : "email.reply",
    });
  });
  await kvSet(db, key, at.toISOString());
};

const syncLeadStatuses = async (
  deps: Deps,
  sender: SenderRow,
  report: SyncReport,
  force: boolean
): Promise<void> => {
  const { db } = deps;
  if (!sender.campaignId) {
    return;
  }
  const enrolled = await db
    .select({ e: enrollmentTable, email: personTable.email })
    .from(enrollmentTable)
    .innerJoin(personTable, eq(personTable.id, enrollmentTable.personId))
    .where(
      and(
        eq(enrollmentTable.senderId, sender.id),
        eq(enrollmentTable.state, "enrolled")
      )
    );
  const key = `sync:leads:${sender.id}`;
  if (
    !(
      enrolled.length &&
      (await isDue(deps, key, LEAD_STATUS_SYNC_HOURS * 60, force))
    )
  ) {
    return;
  }
  const at = deps.now();
  const statuses = new Map(
    (await deps.email.listLeadStatuses(sender.campaignId)).map((s) => [
      s.email,
      s,
    ])
  );
  await inSeries(enrolled, async ({ email, e }) => {
    const s = statuses.get((email ?? "").toLowerCase());
    if (!(s && email)) {
      return;
    }
    if (s.status === -1) {
      await recordEvent(db, {
        at,
        dedupeKey: `bounce:${e.id}`,
        personId: e.personId,
        source: "instantly",
        type: "email.bounced",
      });
      await setEnrollment(
        db,
        e.id,
        { state: "bounced", stopReason: "bounced" },
        at
      );
      report.bounced += 1;
    } else if (s.status === -2) {
      await recordEvent(db, {
        at,
        dedupeKey: `unsub:${e.id}`,
        personId: e.personId,
        source: "instantly",
        type: "email.unsubscribed",
      });
      await db
        .insert(suppressionTable)
        .values({
          createdAt: at,
          kind: "email",
          reason: "unsubscribed",
          value: email.toLowerCase(),
        })
        .onConflictDoNothing();
      await setEnrollment(
        db,
        e.id,
        { state: "unsubscribed", stopReason: "unsubscribed" },
        at
      );
    } else if (s.status === -3) {
      await setEnrollment(
        db,
        e.id,
        { state: "skipped", stopReason: "skipped by Instantly" },
        at
      );
    } else if (s.status === 3) {
      await setEnrollment(db, e.id, { state: "finished" }, at);
    }
  });
  await kvSet(db, key, at.toISOString());
};

/**
 * Reads the plain X DM conversation of every lead the sender has written to, at most every four hours
 * per sender (twelve where X Chat is read too): a message from them is stored as a reply, and a DM whose send timed out is marked sent
 * when it shows up in the conversation.
 *
 * @remarks
 * X bills each DM event read ($0.010), so this reads one conversation per lead rather than the
 * account's whole inbox, which also keeps the sender's other DMs out of the engine. Finished leads are
 * watched for seven days. Replies to a public reply are not read: those leads can still answer by DM.
 */
/**
 * X allows about 15 conversation reads per 15 minutes per account, so a full pass goes in batches of
 * X_DM_BATCH leads with a pause between them, and a 429 pauses the sender's reads for the same window
 * instead of retrying on every tick.
 */
const X_DM_BATCH = 12;
const X_DM_PAUSE_MINUTES = 16;

const syncXDms = async (
  deps: Deps,
  sender: SenderRow,
  report: SyncReport,
  force: boolean
): Promise<void> => {
  const { db } = deps;
  const at = deps.now();
  const account = sender.accountId;
  const key = `sync:xdms:${sender.id}`;
  const cursorKey = `sync:xdms:cursor:${sender.id}`;
  const pauseKey = `sync:xdms:pause:${sender.id}`;
  const pausedUntil = await kvGet(db, pauseKey);
  // X's window holds even for a forced sync.
  if (pausedUntil && new Date(pausedUntil) > at) {
    return;
  }
  const cursor = Number((await kvGet(db, cursorKey)) ?? 0);
  const hours = readsXChat(deps, sender)
    ? X_DM_SYNC_BACKUP_HOURS
    : X_DM_SYNC_HOURS;
  // Mid-pass, keep going; otherwise start a pass only when one is due.
  if (
    !(account && (cursor > 0 || (await isDue(deps, key, hours * 60, force))))
  ) {
    return;
  }
  const active = await db
    .select({ e: enrollmentTable, userId: personTable.xUserId })
    .from(enrollmentTable)
    .innerJoin(personTable, eq(personTable.id, enrollmentTable.personId))
    .where(
      and(
        eq(enrollmentTable.senderId, sender.id),
        isNotNull(personTable.xUserId),
        gt(enrollmentTable.id, cursor),
        or(
          inArray(enrollmentTable.state, WATCHED_X),
          and(
            inArray(enrollmentTable.state, ["done", "replied"]),
            gte(enrollmentTable.updatedAt, addDays(at, -7))
          )
        )
      )
    )
    .orderBy(asc(enrollmentTable.id))
    .limit(X_DM_BATCH);
  let last = cursor;
  try {
    await inSeries(active, async ({ e, userId }) => {
      if (userId) {
        const events = await deps.x.dmEvents(account, userId);
        await reconcileXDm(deps, e, userId, events, report);
        await storeMessages(
          db,
          { at, lane: e, via: "read" },
          events.map((m) => ({
            at: m.at,
            fromThem: m.senderId === userId,
            id: m.id,
            ...(m.text ? { text: m.text } : {}),
          }))
        );
        const since = e.createdAt.toISOString();
        const theirs = events.filter(
          (m) => m.senderId === userId && m.at > since
        );
        await inSeries(theirs, (m) =>
          recordEvent(db, {
            at,
            dedupeKey: `x-dm:${m.id}`,
            payload: {
              at: m.at,
              chat_id: m.conversationId ?? null,
              message_id: m.id,
              participant: userId,
              sender: sender.id,
              ...(m.text ? { text: m.text } : {}),
            },
            personId: e.personId,
            source: "x",
            type: "x.reply",
          })
        );
      }
      last = e.id;
    });
  } catch (error) {
    if (providerStatus((error as Error).message) === 429) {
      // Rate limited: remember where the pass stopped and wait out X's window quietly.
      await kvSet(db, cursorKey, String(last));
      await kvSet(
        db,
        pauseKey,
        addMinutes(at, X_DM_PAUSE_MINUTES).toISOString()
      );
      deps.log(
        `x dm reads for ${sender.id} rate limited; resuming in ${X_DM_PAUSE_MINUTES} min`
      );
      return;
    }
    throw error;
  }
  if (active.length === X_DM_BATCH) {
    await kvSet(db, cursorKey, String(last));
    await kvSet(db, pauseKey, addMinutes(at, X_DM_PAUSE_MINUTES).toISOString());
    return;
  }
  await kvSet(db, cursorKey, "0");
  await kvSet(db, key, at.toISOString());
};

/** A DM whose send timed out, found in the conversation: it went out. */
const reconcileXDm = async (
  deps: Deps,
  e: EnrollmentRow,
  userId: string,
  events: readonly { at: string; senderId?: string }[],
  report: SyncReport
): Promise<void> => {
  const [unknownDm] = await deps.db
    .select()
    .from(touchTable)
    .where(
      and(
        eq(touchTable.enrollmentId, e.id),
        inArray(touchTable.kind, ["x_dm1", "x_dm2", "x_answer"]),
        eq(touchTable.state, "unknown")
      )
    );
  if (!unknownDm?.claimedAt) {
    return;
  }
  const from = addMinutes(unknownDm.claimedAt, -1).toISOString();
  if (!events.some((m) => m.senderId !== userId && m.at >= from)) {
    return;
  }
  const at = deps.now();
  await markTouchSent(deps, unknownDm, "found in the X conversation");
  if (unknownDm.kind === "x_answer") {
    report.reconciled += 1;
    return;
  }
  const first = unknownDm.kind === "x_dm1";
  await setEnrollment(
    deps.db,
    e.id,
    {
      state: first ? "dm1_sent" : "dm2_sent",
      stepDueAt: addDays(at, first ? 4 : 7),
    },
    at
  );
  report.reconciled += 1;
};
