import { and, asc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import {
  type EnrollmentRow,
  enrollmentTable,
  getPerson,
  getSender,
  type InboundRow,
  inboundTable,
  kvGet,
  kvSet,
  recordEvent,
  type SenderRow,
  setEnrollment,
  touchTable,
} from "#engine/outbound/db.js";
import {
  answeredThemselves,
  endForHand,
  storeMessages,
  writtenByHand,
} from "#engine/outbound/engine/conversation.js";
import type { Deps } from "#engine/outbound/engine/deps.js";
import { bookingChanged } from "#engine/outbound/engine/meetings.js";
import { readXChat, recordXReplies } from "#engine/outbound/engine/xinbox.js";
import { addMinutes, inSeries } from "#engine/outbound/time.js";

/**
 * Events the public receiver (`hooks/`) stored: LinkedIn messages from Unipile, X Chat activity from X,
 * account status changes, and bookings on a Cal.com calendar (`meetings.ts`). A message becomes the same
 * stored reply a poll would have made, under the same key, so an event and a poll that both see it make
 * one reply.
 */

/** Rows handled per pass. */
const BATCH = 200;
/** A row that keeps failing is given up after this many tries; the hourly polls still see the message. */
const MAX_ATTEMPTS = 8;
const RETRY_MAX_MINUTES = 60;

const due = (at: Date) =>
  and(
    isNull(inboundTable.processedAt),
    or(isNull(inboundTable.retryAt), lte(inboundTable.retryAt, at))
  );

/**
 * Whether a webhook event is waiting to be handled now.
 *
 * @param deps - Database and clock.
 * @returns True when a pass has something to do.
 */
export const inboundWaiting = async (
  deps: Pick<Deps, "db" | "now">
): Promise<boolean> => {
  const [row] = await deps.db
    .select({ id: inboundTable.id })
    .from(inboundTable)
    .where(due(deps.now()))
    .limit(1);
  return row !== undefined;
};

/**
 * Whether a message from this person has come in and isn't handled yet, which holds every send to them.
 *
 * @param deps - Database.
 * @param personId - The person.
 * @returns True while one waits.
 */
export const hasWaitingMessage = async (
  deps: Pick<Deps, "db">,
  personId: number
): Promise<boolean> => {
  const [row] = await deps.db
    .select({ id: inboundTable.id })
    .from(inboundTable)
    .where(
      and(
        isNull(inboundTable.processedAt),
        eq(inboundTable.personId, personId),
        inArray(inboundTable.type, [
          "message.new",
          "chat.received",
          "dm.received",
        ])
      )
    )
    .limit(1);
  return row !== undefined;
};

/** What a pass needs from the sync, kept apart so this file doesn't import it. */
export interface InboundSync {
  /** Marks a first message or follow-up whose send timed out as sent, when ours shows up in the chat. */
  reconcileDm: (
    e: EnrollmentRow,
    chatId: string,
    ours: readonly string[]
  ) => Promise<void>;
  /** The same on X. */
  reconcileXDm: (
    e: EnrollmentRow,
    userId: string,
    events: readonly { at: string; senderId?: string }[]
  ) => Promise<void>;
}

const enrollmentOf = async (
  deps: Deps,
  senderId: string,
  personId: number
): Promise<EnrollmentRow | undefined> => {
  const [row] = await deps.db
    .select()
    .from(enrollmentTable)
    .where(
      and(
        eq(enrollmentTable.senderId, senderId),
        eq(enrollmentTable.personId, personId)
      )
    )
    .limit(1);
  return row;
};

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

const isoTime = (value: unknown): string | undefined => {
  const at = new Date(str(value) ?? "");
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
};

/** Why a drafted LinkedIn answer is closed when the sender wrote to the lead themselves. */
export const ANSWERED_IN_CHAT = "someone already answered them in the chat";

/**
 * Someone on our side wrote to a lead themselves: a drafted answer is closed, replies waiting for a draft
 * don't get one, and a sequence nobody answered ends.
 *
 * @param deps - Engine dependencies.
 * @param e - The lead's enrollment.
 * @param wrote - When they wrote last.
 */
export const ownWriting = async (
  deps: Deps,
  e: EnrollmentRow,
  wrote: Date
): Promise<void> => {
  const closed = await deps.db
    .update(touchTable)
    .set({ doneAt: deps.now(), error: ANSWERED_IN_CHAT, state: "skipped" })
    .where(
      and(
        eq(touchTable.enrollmentId, e.id),
        eq(touchTable.kind, "reply"),
        inArray(touchTable.state, ["planned", "approved"]),
        lt(touchTable.createdAt, wrote)
      )
    )
    .returning({ id: touchTable.id });
  if (closed.length) {
    deps.log(
      `answer #${closed.map((t) => t.id).join(", #")} closed: ${ANSWERED_IN_CHAT}`
    );
  }
  await answeredThemselves(deps, e, wrote);
  await endForHand(deps, e);
};

/** A new LinkedIn message in a lead's chat. */
const linkedInMessage = async (
  deps: Deps,
  sender: SenderRow,
  row: InboundRow,
  sync: InboundSync
): Promise<void> => {
  const p = row.payload;
  const id = str(p.id);
  const chatId = str(p.chat_id);
  const at = isoTime(p.timestamp);
  const e = row.personId
    ? await enrollmentOf(deps, sender.id, row.personId)
    : undefined;
  if (!(e && id && chatId && at) || p.is_event || p.is_deleted) {
    return;
  }
  if (!e.chatId) {
    await setEnrollment(deps.db, e.id, { chatId }, deps.now());
  }
  const text = str(p.text);
  const message = {
    at,
    fromThem: !p.is_sender,
    id,
    ...(text ? { text } : {}),
  };
  await storeMessages(
    deps.db,
    { at: deps.now(), chatId, lane: e, via: "webhook" },
    [message]
  );
  if (p.is_sender) {
    await sync.reconcileDm(e, chatId, [at]);
    if ((await writtenByHand(deps, e, [message])).length) {
      await ownWriting(deps, e, new Date(at));
    }
    return;
  }
  if (at <= (e.invitedAt ?? e.createdAt).toISOString()) {
    return;
  }
  await recordEvent(deps.db, {
    at: deps.now(),
    dedupeKey: `li-msg:${id}`,
    payload: {
      at,
      chat_id: chatId,
      message_id: id,
      sender: sender.id,
      via: "webhook",
      ...(text ? { text } : {}),
    },
    personId: e.personId,
    source: "unipile",
    type: "message.reply",
  });
};

/** A message in a lead's X conversation: the whole conversation is read, since events carry no text. */
const xMessage = async (
  deps: Deps,
  sender: SenderRow,
  personId: number,
  sync: InboundSync
): Promise<void> => {
  const e = await enrollmentOf(deps, sender.id, personId);
  const person = await getPerson(deps.db, personId);
  const userId = person?.xUserId;
  if (!(e && userId && sender.accountId)) {
    return;
  }
  const chat = await readXChat(deps, sender, userId);
  await sync.reconcileXDm(
    e,
    userId,
    chat.messages.map((m) => ({
      at: m.at,
      senderId: m.mine ? undefined : userId,
    }))
  );
  await recordXReplies(deps, sender, e, userId, chat);
};

/** Makes the account check in this tick's alerts run now, instead of at its next half hour. */
const recheckAccount = async (deps: Deps, senderId: string): Promise<void> => {
  const key = `alert:account:${senderId}`;
  const memo = await kvGet(deps.db, key);
  if (memo) {
    await kvSet(
      deps.db,
      key,
      JSON.stringify({
        ...(JSON.parse(memo) as object),
        checkedAt: new Date(0).toISOString(),
      })
    );
  }
};

const handle = async (
  deps: Deps,
  row: InboundRow,
  sync: InboundSync
): Promise<void> => {
  const sender = await getSender(deps.db, row.senderId);
  if (!sender) {
    return;
  }
  if (row.type.startsWith("account.")) {
    await recheckAccount(deps, sender.id);
    return;
  }
  if (row.source === "unipile" && row.type === "message.new") {
    await linkedInMessage(deps, sender, row, sync);
  } else if (row.source === "x" && row.personId) {
    await xMessage(deps, sender, row.personId, sync);
  } else if (row.source === "cal") {
    await bookingChanged(deps, sender, row);
  }
};

/** Rows one handling covers together: every waiting X event of one conversation, else the row alone. */
const groupKey = (row: InboundRow): string =>
  row.source === "x" && row.personId && !row.type.startsWith("account.")
    ? `x:${row.senderId}:${row.personId}`
    : `row:${row.id}`;

/**
 * Handles the webhook events waiting in the queue.
 *
 * @remarks
 * A row that fails is tried again later, with a longer wait each time, and a failure never stops the
 * tick: the person it is about hears nothing until it is handled or given up (`hasWaitingMessage`).
 *
 * @param deps - Engine dependencies.
 * @param sync - The sync steps this needs.
 * @returns How many rows were handled.
 */
export const processInbound = async (
  deps: Deps,
  sync: InboundSync
): Promise<number> => {
  const rows = await deps.db
    .select()
    .from(inboundTable)
    .where(due(deps.now()))
    .orderBy(asc(inboundTable.id))
    .limit(BATCH);
  const groups = new Map<string, InboundRow[]>();
  for (const row of rows) {
    const key = groupKey(row);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  let handled = 0;
  await inSeries([...groups.values()], async (group) => {
    const [first] = group;
    const ids = group.map((r) => r.id);
    if (!first) {
      return;
    }
    const at = deps.now();
    try {
      await handle(deps, first, sync);
      await deps.db
        .update(inboundTable)
        .set({ error: null, processedAt: at })
        .where(inArray(inboundTable.id, ids));
      handled += group.length;
    } catch (error) {
      const attempts = Math.max(...group.map((r) => r.attempts)) + 1;
      const message = (error as Error).message.slice(0, 300);
      await deps.db
        .update(inboundTable)
        .set({
          attempts,
          error: message,
          processedAt: attempts >= MAX_ATTEMPTS ? at : null,
          retryAt: addMinutes(
            at,
            Math.min(2 ** (attempts - 1), RETRY_MAX_MINUTES)
          ),
        })
        .where(inArray(inboundTable.id, ids));
      deps.log(
        `webhook event${group.length > 1 ? "s" : ""} #${ids.join(", #")} failed (try ${attempts} of ${MAX_ATTEMPTS}): ${message}`
      );
    }
  });
  return handled;
};

/** Set once LinkedIn webhooks are trusted to bring every message: when that began (ISO). */
export const LINKEDIN_HOOKS_SINCE = "inbound:unipile:since";
const HEALTH_KEY = "inbound:unipile:health";
const HEALTH_MINUTES = 10;

interface Health {
  readonly at: string;
  readonly ok: boolean;
  readonly why?: string;
}

/** Checks the LinkedIn webhook with Unipile every ten minutes, and remembers the answer. */
const webhookHealth = async (deps: Deps): Promise<Health> => {
  const at = deps.now();
  const stored = await kvGet(deps.db, HEALTH_KEY);
  const last = stored ? (JSON.parse(stored) as Health) : undefined;
  if (last && addMinutes(new Date(last.at), HEALTH_MINUTES) > at) {
    return last;
  }
  let next: Health;
  try {
    const health = await deps.webhook?.(at);
    let why: string | undefined;
    if (!health) {
      why = "the endpoint is gone";
    } else if (!health.enabled) {
      why = "the endpoint is turned off";
    } else if (health.failed > 0) {
      why = `${health.failed} deliveries failed in the last hour`;
    }
    next = { at: at.toISOString(), ok: !why, ...(why ? { why } : {}) };
  } catch (error) {
    next = {
      at: at.toISOString(),
      ok: false,
      why: (error as Error).message.slice(0, 200),
    };
  }
  await kvSet(deps.db, HEALTH_KEY, JSON.stringify(next));
  if (!next.ok && last?.ok !== false) {
    deps.log(`LinkedIn webhook unhealthy, polling at full pace: ${next.why}`);
  }
  return next;
};

/**
 * Whether LinkedIn webhooks cover this sender: everything said since the last full chat pass reached us
 * as an event, so a chat that can't be read now hides nothing.
 *
 * @remarks
 * True only when the webhook is trusted (`inbound:unipile:since`), one full chat pass ran after that,
 * Unipile says the endpoint is on with no failed deliveries, and no event of this sender is stuck.
 *
 * @param deps - Engine dependencies.
 * @param sender - The LinkedIn sender.
 * @returns True when covered.
 */
export const webhooksCover = async (
  deps: Deps,
  sender: Pick<SenderRow, "channel" | "id">
): Promise<boolean> => {
  if (!(deps.webhook && sender.channel === "linkedin")) {
    return false;
  }
  const since = await kvGet(deps.db, LINKEDIN_HOOKS_SINCE);
  const pass = await kvGet(deps.db, `sync:chats:${sender.id}`);
  if (!(since && pass) || new Date(pass) < new Date(since)) {
    return false;
  }
  const [stuck] = await deps.db
    .select({ id: inboundTable.id })
    .from(inboundTable)
    .where(
      and(
        eq(inboundTable.senderId, sender.id),
        eq(inboundTable.type, "message.new"),
        sql`${inboundTable.attempts} > 0`,
        or(
          isNull(inboundTable.processedAt),
          sql`${inboundTable.error} IS NOT NULL AND ${inboundTable.processedAt} > ${pass}::timestamptz`
        )
      )
    )
    .limit(1);
  return !stuck && (await webhookHealth(deps)).ok;
};
