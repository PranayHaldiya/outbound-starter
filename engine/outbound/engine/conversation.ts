import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { addUsage } from "#engine/outbound/caps.js";
import type { ChatMessage } from "#engine/outbound/channels/types.js";
import {
  type EnrollmentRow,
  eventTable,
  kvGet,
  kvSet,
  messageTable,
  type SenderRow,
  setEnrollment,
  type TouchRow,
  touchTable,
} from "#engine/outbound/db.js";
import {
  type Deps,
  LINKEDIN_FINAL,
  X_FINAL,
} from "#engine/outbound/engine/deps.js";
import type { AgentDb } from "#lib/grants/config.js";

/**
 * A lead's whole conversation, kept here.
 *
 * @remarks
 * People write in several messages, hours apart, and our side answers from its own app too, so an answer
 * needs all of it. Reading the chat each time isn't possible: Unipile allows about 100 reads of chat
 * messages per account in 24 hours. Every message seen is stored once, whoever wrote it and however it
 * came in; a chat is read whole once, and after that webhooks add to it.
 */

/** One message in a conversation. */
export interface SeenMessage {
  readonly at: string;
  readonly fromThem: boolean;
  readonly id: string;
  readonly text?: string;
}

/** A line of a conversation, oldest first. */
export interface ConversationLine {
  readonly at: string;
  readonly fromThem: boolean;
  readonly text: string;
}

/** Whose conversation it is: the lead, and the sender who writes to them. */
type Lane = Pick<EnrollmentRow, "channel" | "id" | "personId" | "senderId">;

const chatChannel = (e: Pick<EnrollmentRow, "channel">): "linkedin" | "x" =>
  e.channel === "x" ? "x" : "linkedin";

/**
 * Stores messages of a lead's conversation, once each. A later copy only fills in text that was missing.
 *
 * @param db - The database.
 * @param where - The lane, the chat, when it was seen and how.
 * @param messages - The messages.
 */
export const storeMessages = async (
  db: AgentDb,
  where: {
    readonly at: Date;
    readonly chatId?: string | null;
    readonly lane: Pick<Lane, "channel" | "personId" | "senderId">;
    readonly via: "import" | "read" | "webhook";
  },
  messages: readonly SeenMessage[]
): Promise<void> => {
  const rows = new Map(
    messages
      .filter((m) => m.id && !Number.isNaN(Date.parse(m.at)))
      .map((m) => [m.id, m])
  );
  if (!rows.size) {
    return;
  }
  await db
    .insert(messageTable)
    .values(
      [...rows.values()].map((m) => ({
        channel: chatChannel(where.lane),
        chatId: where.chatId ?? null,
        fromThem: m.fromThem,
        messageId: m.id,
        personId: where.lane.personId,
        seenAt: where.at,
        senderId: where.lane.senderId,
        sentAt: new Date(m.at),
        text: m.text ?? null,
        via: where.via,
      }))
    )
    .onConflictDoUpdate({
      set: { text: sql`coalesce(excluded.text, ${messageTable.text})` },
      target: [
        messageTable.channel,
        messageTable.senderId,
        messageTable.messageId,
      ],
    });
};

const historyKey = (chatId: string) => `chat:history:${chatId}`;

/**
 * When a chat's messages since the sequence started were last read whole, if ever.
 *
 * @param deps - Database.
 * @param chatId - The chat.
 * @returns The time.
 */
export const chatHistoryAt = async (
  deps: Pick<Deps, "db">,
  chatId: string
): Promise<Date | undefined> => {
  const value = await kvGet(deps.db, historyKey(chatId));
  return value ? new Date(value) : undefined;
};

/**
 * Reads a lead's LinkedIn chat and stores what it says.
 *
 * @param deps - Engine dependencies.
 * @param sender - The sender, with a LinkedIn account.
 * @param lane - The lead's enrollment.
 * @param chat - The chat, and how far back to read. `whole` marks the chat as read whole, for a read
 *   that starts where the sequence did.
 * @returns The messages.
 */
export const readChatMessages = async (
  deps: Deps,
  sender: SenderRow,
  lane: Lane,
  chat: { readonly after?: string; readonly id: string; readonly whole?: true }
): Promise<ChatMessage[]> => {
  const at = deps.now();
  await addUsage(deps.db, sender, "chatReads", at);
  const messages = await deps.linkedin.listMessages(
    sender.accountId ?? "",
    chat.id,
    chat.after
  );
  await storeMessages(
    deps.db,
    { at, chatId: chat.id, lane, via: "read" },
    messages
  );
  if (chat.whole) {
    await kvSet(deps.db, historyKey(chat.id), at.toISOString());
  }
  return messages;
};

/** A message of ours this close to one the engine sent is that send, not a person writing. */
const OWN_SEND_MINUTES = 5;
/** How much of two texts must match, so a link or an ending a network rewrote doesn't hide a match. */
const SAME_TEXT = 60;

const NOT_WORD = /[^\p{L}\p{N}]+/gu;

const plain = (text: string | null | undefined): string =>
  (text ?? "").toLowerCase().replace(NOT_WORD, "");

const sameText = (a: string | null | undefined, b: string | null | undefined) =>
  plain(a) !== "" &&
  plain(a).slice(0, SAME_TEXT) === plain(b).slice(0, SAME_TEXT);

type SentTouch = Pick<
  TouchRow,
  "body" | "claimedAt" | "createdAt" | "doneAt" | "kind" | "result" | "state"
>;

const sentNear = (t: SentTouch, m: Pick<SeenMessage, "at">): boolean => {
  const when = t.doneAt ?? t.claimedAt;
  return (
    when !== null &&
    Math.abs(when.getTime() - Date.parse(m.at)) <= OWN_SEND_MINUTES * 60_000
  );
};

/** What the engine sent, or may have sent, on an enrollment. */
const engineTouches = (
  deps: Pick<Deps, "db">,
  enrollmentId: number
): Promise<TouchRow[]> =>
  deps.db
    .select()
    .from(touchTable)
    .where(
      and(
        eq(touchTable.enrollmentId, enrollmentId),
        inArray(touchTable.state, ["claimed", "sent", "unknown"]),
        isNotNull(touchTable.body),
        sql`${touchTable.kind} <> 'x_reply'`
      )
    )
    .orderBy(asc(touchTable.id));

/** An answer a person sent themselves, for which the conversation has the real text. */
const byHand = (t: SentTouch): boolean =>
  (t.result as { by?: string } | null)?.by === "hand";

/**
 * Which messages of ours a person wrote in the app, not the engine.
 *
 * @param deps - Database.
 * @param e - The lead's enrollment. Messages from before it started are left out.
 * @param messages - The messages seen.
 * @param notSent - A touch about to be sent, which explains nothing yet.
 * @returns Ours that no send of the engine explains, oldest first.
 */
export const writtenByHand = async <T extends SeenMessage>(
  deps: Pick<Deps, "db">,
  e: Pick<EnrollmentRow, "createdAt" | "id">,
  messages: readonly T[],
  notSent?: number
): Promise<T[]> => {
  const since = e.createdAt.toISOString();
  const ours = messages.filter((m) => !m.fromThem && m.at > since);
  if (!ours.length) {
    return [];
  }
  const touches = (await engineTouches(deps, e.id)).filter(
    (t) => t.id !== notSent && !byHand(t)
  );
  return ours
    .filter(
      // By text too: an invite's note shows up in the chat only when the invite is accepted.
      (m) => !touches.some((t) => sameText(t.body, m.text) || sentNear(t, m))
    )
    .sort((a, b) => a.at.localeCompare(b.at));
};

/** Why a sequence ended before anyone replied: someone on our side took the conversation over. */
export const WRITTEN_BY_HAND = "someone wrote to them by hand";

/**
 * Ends a sequence because someone on our side wrote to the lead themselves and they haven't replied, so
 * no scheduled follow-up goes out over it (the team, 12-03).
 *
 * @remarks
 * A lead who replied is left to the reply's own handling, which stops every lane. The lane ends as
 * `done`, so a later reply is still seen and answered.
 *
 * @param deps - Engine dependencies.
 * @param e - The lead's enrollment.
 * @returns True when the sequence was running and is now ended.
 */
export const endForHand = async (
  deps: Deps,
  e: Pick<EnrollmentRow, "channel" | "id" | "personId" | "state">
): Promise<boolean> => {
  const final = e.channel === "x" ? X_FINAL : LINKEDIN_FINAL;
  if (final.has(e.state)) {
    return false;
  }
  const [reply] = await deps.db
    .select({ id: eventTable.id })
    .from(eventTable)
    .where(
      and(
        eq(eventTable.personId, e.personId),
        inArray(eventTable.type, ["message.reply", "email.reply", "x.reply"])
      )
    )
    .limit(1);
  if (reply) {
    return false;
  }
  const at = deps.now();
  await deps.db
    .update(touchTable)
    .set({ doneAt: at, error: `stopped: ${WRITTEN_BY_HAND}`, state: "skipped" })
    .where(
      and(
        eq(touchTable.enrollmentId, e.id),
        inArray(touchTable.state, ["planned", "approved"])
      )
    );
  await setEnrollment(
    deps.db,
    e.id,
    { state: "done", stopReason: WRITTEN_BY_HAND },
    at
  );
  deps.log(`sequence ended for person ${e.personId}: ${WRITTEN_BY_HAND}`);
  return true;
};

/**
 * A person on our side answered: replies of the lead's that still wait for a drafted answer don't need
 * one.
 *
 * @param deps - Database.
 * @param e - The lead's enrollment.
 * @param wrote - When our side wrote. Replies after it still get an answer.
 */
export const answeredThemselves = async (
  deps: Pick<Deps, "db">,
  e: Pick<EnrollmentRow, "channel" | "personId">,
  wrote: Date
): Promise<void> => {
  await deps.db
    .update(eventTable)
    .set({
      payload: sql`${eventTable.payload} || '{"answered": true}'::jsonb`,
    })
    .where(
      and(
        eq(eventTable.personId, e.personId),
        eq(eventTable.type, e.channel === "x" ? "x.reply" : "message.reply"),
        sql`(${eventTable.processedAt} IS NULL OR ${eventTable.payload} ->> 'draft' = 'wait')`,
        sql`coalesce(${eventTable.payload} ->> 'at', '') < ${wrote.toISOString()}`
      )
    );
};

/**
 * A lead's conversation as stored, oldest first: every message seen, replies that were stored before
 * messages were, and what the engine sent that no read or event has shown yet.
 *
 * @param deps - Database.
 * @param lane - The lead's enrollment.
 * @returns The lines that have text.
 */
export const conversationOf = async (
  deps: Pick<Deps, "db">,
  lane: Lane
): Promise<ConversationLine[]> => {
  const onX = lane.channel === "x";
  const stored = await deps.db
    .select()
    .from(messageTable)
    .where(
      and(
        eq(messageTable.personId, lane.personId),
        eq(messageTable.senderId, lane.senderId),
        eq(messageTable.channel, chatChannel(lane))
      )
    );
  const replies = await deps.db
    .select({ at: eventTable.receivedAt, payload: eventTable.payload })
    .from(eventTable)
    .where(
      and(
        eq(eventTable.personId, lane.personId),
        eq(eventTable.type, onX ? "x.reply" : "message.reply")
      )
    );
  const touches = await engineTouches(deps, lane.id);

  const seen = new Set(stored.map((m) => m.messageId));
  const lines = stored.map((m) => ({
    at: m.sentAt.toISOString(),
    fromThem: m.fromThem,
    text: m.text ?? "",
  }));
  for (const { at, payload } of replies) {
    if (seen.has(String(payload.message_id ?? ""))) {
      continue;
    }
    lines.push({
      at: typeof payload.at === "string" ? payload.at : at.toISOString(),
      fromThem: true,
      text: typeof payload.text === "string" ? payload.text : "",
    });
  }
  const ours = lines.filter((l) => !l.fromThem);
  for (const t of touches) {
    const match = ours.find((m) =>
      m.text ? sameText(t.body, m.text) : sentNear(t, m)
    );
    if (match) {
      match.text ||= t.body ?? "";
    } else if (
      t.state === "sent" &&
      !(byHand(t) && ours.some((m) => m.at > t.createdAt.toISOString()))
    ) {
      lines.push({
        at: (t.doneAt ?? t.createdAt).toISOString(),
        fromThem: false,
        text: t.body ?? "",
      });
    }
  }
  return lines.filter((l) => l.text).sort((a, b) => a.at.localeCompare(b.at));
};
