import { and, eq, gte, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { providerStatus } from "#engine/outbound/channels/errors.js";
import type {
  XChatConversation,
  XChatReading,
  XDmEvent,
  XPublicKeys,
} from "#engine/outbound/channels/types.js";
import {
  type EnrollmentRow,
  enrollmentTable,
  eventTable,
  kvGet,
  kvSet,
  personTable,
  recordEvent,
  type SenderRow,
  touchTable,
} from "#engine/outbound/db.js";
import {
  answeredThemselves,
  endForHand,
  storeMessages,
  writtenByHand,
} from "#engine/outbound/engine/conversation.js";
import type { Deps } from "#engine/outbound/engine/deps.js";
import { addDays, addMinutes, inSeries } from "#engine/outbound/time.js";

/**
 * A lead's conversation on X, whichever way it was written.
 *
 * @remarks
 * Messages our API sends are plain DMs. Once the person accepts, both sides write in X Chat, which is
 * encrypted and which the legacy DM API doesn't list, so on 12-02 twelve replies went unseen. X's chat
 * API lists every event of both kinds, encrypted; the reader on this machine says what each one is, and
 * its text when the sender's decrypt-only key is saved here.
 */

/** One message in an X conversation. `readable` is false for one that is encrypted and can't be opened. */
export interface XMessage {
  readonly at: string;
  readonly attachment?: boolean;
  readonly id: string;
  readonly mine: boolean;
  readonly readable: boolean;
  readonly text?: string;
}

/** An X conversation, oldest message first. */
export interface XConversation {
  readonly conversationId?: string;
  /** The events as X sent them, oldest first, for sealing an answer. Only in an encrypted conversation. */
  readonly encoded?: {
    readonly events: readonly string[];
    readonly keyEvents: readonly string[];
  };
  readonly messages: readonly XMessage[];
  /** Billed calls this read made: how many events came back from each API. */
  readonly read: { readonly chat: number; readonly dm: number };
}

/** A lead's accept follows the conversation's key change within this long. */
const ACCEPT_WITHIN_MS = 3000;
/** Events that only an encrypted conversation has. */
const ENCRYPTED: ReadonlySet<string> = new Set([
  "accept",
  "attachment",
  "key",
  "sealed",
  "text",
]);
const KEY_CACHE_MS = 6 * 60 * 60_000;

const keyCache = new Map<string, { at: number; keys: XPublicKeys }>();

/** The public keys of both sides, remembered for a few hours: X counts every read. */
const publicKeys = async (
  deps: Deps,
  account: string,
  users: readonly string[]
): Promise<XPublicKeys> => {
  const key = users.join(":");
  const now = deps.now().getTime();
  const cached = keyCache.get(key);
  if (cached && now - cached.at < KEY_CACHE_MS) {
    return cached.keys;
  }
  const keys = await deps.x.publicKeys(account, users);
  keyCache.set(key, { at: now, keys });
  return keys;
};

const fromDms = (
  events: readonly XDmEvent[],
  userId: string
): XConversation => ({
  conversationId: events.find((e) => e.conversationId)?.conversationId,
  messages: [...events]
    .sort((a, b) => a.at.localeCompare(b.at))
    .map((e) => ({
      at: e.at,
      id: e.id,
      mine: e.senderId !== userId,
      readable: true,
      ...(e.text ? { text: e.text } : {}),
    })),
  read: { chat: 0, dm: events.length },
});

/**
 * Whether X Chat can be read for this sender here: it needs the sender's own X user id and the reader.
 */
export const readsXChat = (deps: Pick<Deps, "xchat">, sender: SenderRow) =>
  Boolean(deps.xchat && sender.config.x_user_id);

/**
 * Reads a lead's whole conversation with the sender.
 *
 * @remarks
 * Plain DMs carry no text in the chat API, so their text is read from the legacy DM API: always for
 * theirs, and for ours too with `texts` (for a thread someone will read). Read receipts, key changes
 * and accepting the request are not messages. Without a key the accept looks like a message, so the
 * lead's first encrypted event right after a key change is taken as the accept.
 *
 * @param deps - Engine dependencies.
 * @param sender - The X sender.
 * @param userId - The lead's X user id.
 * @param opts - `texts` reads the text of our own plain DMs too.
 * @returns The conversation.
 */
export const readXChat = async (
  deps: Deps,
  sender: SenderRow,
  userId: string,
  opts: { texts?: boolean } = {}
): Promise<XConversation> => {
  const account = sender.accountId ?? "";
  const me = sender.config.x_user_id;
  if (!(deps.xchat && me)) {
    return fromDms(await deps.x.dmEvents(account, userId), userId);
  }
  let chat: XChatConversation;
  try {
    chat = await deps.x.chatEvents(account, userId);
  } catch (error) {
    // No X Chat conversation with them: only plain DMs, if any.
    if (providerStatus((error as Error).message) === 404) {
      return fromDms(await deps.x.dmEvents(account, userId), userId);
    }
    throw error;
  }
  const events = [...chat.events].sort(
    (a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)
  );
  if (!events.length) {
    return {
      conversationId: chat.conversationId,
      messages: [],
      read: { chat: 0, dm: 0 },
    };
  }
  const { events: readings, readable } = await deps.xchat.read({
    account: sender.id,
    events: events.map((e) => e.encoded),
    keyEvents: chat.keyEvents,
    me,
    publicKeys: await publicKeys(deps, account, [me, userId]),
  });
  const kinds = events.map((event, i) => ({
    event,
    mine: event.senderId !== userId,
    reading: readings[i] ?? ({ kind: "other" } satisfies XChatReading),
  }));
  const accepts = readable ? new Set<string>() : guessAccepts(kinds);
  const plain = kinds.filter((k) => k.reading.kind === "plain");
  const dms = plain.some((k) => opts.texts || !k.mine)
    ? await deps.x.dmEvents(account, userId)
    : [];
  const texts = new Map(dms.map((d) => [d.id, d.text]));
  const messages = kinds.flatMap(({ event, mine, reading }): XMessage[] => {
    const base = { at: event.at, id: event.id, mine };
    switch (reading.kind) {
      case "text":
        return [{ ...base, readable: true, text: reading.text }];
      case "attachment":
        return [{ ...base, attachment: true, readable: true }];
      case "plain":
        return [{ ...base, readable: true, text: texts.get(event.id) }];
      case "sealed":
        return accepts.has(event.id) ? [] : [{ ...base, readable: false }];
      default:
        return [];
    }
  });
  return {
    conversationId: chat.conversationId,
    ...(kinds.some((k) => ENCRYPTED.has(k.reading.kind))
      ? {
          encoded: {
            events: events.map((e) => e.encoded),
            keyEvents: chat.keyEvents,
          },
        }
      : {}),
    messages,
    read: { chat: events.length, dm: dms.length },
  };
};

/** The sealed events that are the lead accepting the request, not a message. */
const guessAccepts = (
  kinds: readonly {
    readonly event: { readonly at: string; readonly id: string };
    readonly mine: boolean;
    readonly reading: XChatReading;
  }[]
): Set<string> => {
  const accepts = new Set<string>();
  let keyAt: number | undefined;
  for (const { event, mine, reading } of kinds) {
    const at = Date.parse(event.at);
    if (reading.kind === "key") {
      keyAt = at;
    } else if (reading.kind === "sealed" && !mine) {
      if (keyAt !== undefined && at - keyAt <= ACCEPT_WITHIN_MS) {
        accepts.add(event.id);
      }
      keyAt = undefined;
    }
  }
  return accepts;
};

/** Why a drafted X answer is closed when the sender wrote to the lead themselves. */
export const ANSWERED_IN_X = "answered by hand in X";

/**
 * Stores the conversation, records what the lead wrote since they were enrolled as replies, once each,
 * and closes a drafted answer when the sender has written to them since. A sequence nobody answered ends
 * when the sender wrote to them by hand.
 *
 * @remarks
 * A message that can't be opened is stored without text, and only the newest one: the first is enough
 * to stop the sequence. A reply the sender has already written after is marked `answered`, which keeps
 * it out of the drafts and the notes.
 *
 * @param deps - Engine dependencies.
 * @param sender - The X sender.
 * @param e - The lead's enrollment.
 * @param userId - The lead's X user id.
 * @param chat - The conversation.
 * @param opts - `notSent`: a touch about to be sent, which no message of ours can be yet.
 * @returns The lead's messages since they were enrolled.
 */
export const recordXReplies = async (
  deps: Deps,
  sender: SenderRow,
  e: EnrollmentRow,
  userId: string,
  chat: XConversation,
  opts: { readonly notSent?: number } = {}
): Promise<XMessage[]> => {
  const at = deps.now();
  const seen = chat.messages.map((m) => ({
    at: m.at,
    fromThem: !m.mine,
    id: m.id,
    ...(m.text ? { text: m.text } : {}),
  }));
  await storeMessages(
    deps.db,
    { at, chatId: chat.conversationId, lane: e, via: "read" },
    seen
  );
  const since = e.createdAt.toISOString();
  const theirs = chat.messages.filter((m) => !m.mine && m.at > since);
  const ours = chat.messages.filter((m) => m.mine).at(-1)?.at ?? "";
  const sealed = theirs.filter((m) => !m.readable).at(-1);
  const wanted = theirs.filter((m) => m.readable || m === sealed);
  await inSeries(wanted, (m) =>
    recordEvent(deps.db, {
      at,
      dedupeKey: `x-dm:${m.id}`,
      payload: {
        at: m.at,
        chat_id: chat.conversationId ?? null,
        message_id: m.id,
        participant: userId,
        sender: sender.id,
        ...(m.text ? { text: m.text } : {}),
        ...(m.attachment ? { attachment: true } : {}),
        ...(m.readable ? {} : { encrypted: true }),
        ...(ours > m.at ? { answered: true } : {}),
      },
      personId: e.personId,
      source: "x",
      type: "x.reply",
    })
  );
  await openStored(deps, e.personId, theirs, ours);
  if (theirs.length && ours > (theirs.at(-1)?.at ?? "")) {
    await answeredByHand(deps, e, new Date(ours));
  }
  if ((await writtenByHand(deps, e, seen, opts.notSent)).length) {
    await endForHand(deps, e);
  }
  return theirs;
};

/** A stored reply that was encrypted when it came in, and whose text isn't known. */
const isSealedReply = and(
  eq(eventTable.type, "x.reply"),
  sql`${eventTable.payload}->>'encrypted' = 'true'`,
  sql`${eventTable.payload}->>'text' IS NULL`
);

/**
 * Fills in replies stored before this sender's key was saved. One nobody has answered is handled again,
 * as a reply with text: it is sorted and an answer is suggested.
 */
const openStored = async (
  deps: Deps,
  personId: number,
  theirs: readonly XMessage[],
  ours: string
): Promise<void> => {
  const texts = new Map(
    theirs.flatMap((m) =>
      m.text ? [[`x-dm:${m.id}`, m] as [string, XMessage]] : []
    )
  );
  if (!texts.size) {
    return;
  }
  const stored = await deps.db
    .select({ dedupeKey: eventTable.dedupeKey, id: eventTable.id })
    .from(eventTable)
    .where(
      and(
        isSealedReply,
        eq(eventTable.personId, personId),
        inArray(eventTable.dedupeKey, [...texts.keys()])
      )
    );
  await inSeries(stored, async ({ dedupeKey, id }) => {
    const m = texts.get(dedupeKey ?? "");
    if (!m) {
      return;
    }
    const answered = ours > m.at;
    const extra = { text: m.text, ...(answered ? { answered } : {}) };
    await deps.db
      .update(eventTable)
      .set({
        payload: sql`(${eventTable.payload} - 'encrypted') || ${JSON.stringify(extra)}::jsonb`,
        ...(answered ? {} : { processedAt: null }),
      })
      .where(eq(eventTable.id, id));
  });
};

/**
 * Reads again the conversations whose replies couldn't be opened, after this sender's key was saved.
 *
 * @param deps - Engine dependencies.
 * @param sender - The X sender.
 * @returns How many conversations were read, and how many of them still can't be opened.
 */
export const rereadSealed = async (
  deps: Deps,
  sender: SenderRow
): Promise<{ read: number; sealed: number }> => {
  const leads = await deps.db
    .selectDistinct({ e: enrollmentTable, userId: personTable.xUserId })
    .from(eventTable)
    .innerJoin(
      enrollmentTable,
      and(
        eq(enrollmentTable.personId, eventTable.personId),
        eq(enrollmentTable.senderId, sender.id)
      )
    )
    .innerJoin(personTable, eq(personTable.id, enrollmentTable.personId))
    .where(
      and(
        isSealedReply,
        sql`${eventTable.payload}->>'sender' = ${sender.id}`,
        isNotNull(personTable.xUserId)
      )
    );
  let sealed = 0;
  await inSeries(leads, async ({ e, userId }) => {
    const chat = await readXChat(deps, sender, userId ?? "");
    sealed += chat.messages.some((m) => !(m.mine || m.readable)) ? 1 : 0;
    await recordXReplies(deps, sender, e, userId ?? "", chat);
  });
  return { read: leads.length, sealed };
};

/** The sender wrote to the lead last: their waiting replies and a drafted answer are done with. */
const answeredByHand = async (
  deps: Deps,
  e: Pick<EnrollmentRow, "channel" | "id" | "personId">,
  wrote: Date
): Promise<void> => {
  await answeredThemselves(deps, e, wrote);
  await deps.db
    .update(touchTable)
    .set({ doneAt: deps.now(), error: ANSWERED_IN_X, state: "skipped" })
    .where(
      and(
        eq(touchTable.enrollmentId, e.id),
        eq(touchTable.kind, "x_answer"),
        inArray(touchTable.state, ["planned", "approved"]),
        lt(touchTable.createdAt, wrote)
      )
    );
};

/** X's own list of changed conversations is read this often per sender; webhooks bring most news first. */
const X_CHAT_SYNC_MINUTES = 60;
/** A pass reads changes from this long before the last one. */
const OVERLAP_MINUTES = 30;
/** How far back the first pass looks, and how long a finished lead is still watched. */
const X_LATE_DAYS = 7;
/** How long reads wait after X answers 429. */
const X_PAUSE_MINUTES = 16;
/** X states whose conversations are watched for an answer. */
export const WATCHED_X = ["dm1_sent", "dm2_sent", "post_replied"];

/** The leads a sender is watching on X: waiting for an answer, or done with lately. */
const watchedLeads = (deps: Deps, sender: SenderRow) =>
  deps.db
    .select({ e: enrollmentTable, userId: personTable.xUserId })
    .from(enrollmentTable)
    .innerJoin(personTable, eq(personTable.id, enrollmentTable.personId))
    .where(
      and(
        eq(enrollmentTable.senderId, sender.id),
        isNotNull(personTable.xUserId),
        or(
          inArray(enrollmentTable.state, WATCHED_X),
          and(
            inArray(enrollmentTable.state, ["done", "replied"]),
            gte(enrollmentTable.updatedAt, addDays(deps.now(), -X_LATE_DAYS))
          )
        )
      )
    );

/**
 * Reads the X conversations that changed since the last pass, leads' only, once an hour.
 *
 * @remarks
 * The backup for X's webhooks and the only reader for accounts without one. A 429 ends the pass; the
 * conversations already read are remembered, so the next pass goes on from there.
 *
 * @param deps - Engine dependencies.
 * @param sender - The X sender.
 * @param force - Reads now, whenever the last pass was.
 * @param onRead - Called with each conversation read, for reconciling sends that timed out.
 */
export const syncXChats = async (
  deps: Deps,
  sender: SenderRow,
  force: boolean,
  onRead: (
    e: EnrollmentRow,
    userId: string,
    chat: XConversation
  ) => Promise<void>
): Promise<void> => {
  const { db } = deps;
  const at = deps.now();
  const account = sender.accountId;
  const key = `sync:xchats:${sender.id}`;
  const pauseKey = `sync:xchats:pause:${sender.id}`;
  const paused = await kvGet(db, pauseKey);
  const last = await kvGet(db, key);
  const due =
    force ||
    !last ||
    addMinutes(new Date(last), X_CHAT_SYNC_MINUTES).getTime() <= at.getTime();
  if (
    !(account && readsXChat(deps, sender) && due) ||
    (paused && new Date(paused) > at)
  ) {
    return;
  }
  const leads = new Map(
    (await watchedLeads(deps, sender)).map((l) => [l.userId ?? "", l.e])
  );
  if (leads.size) {
    try {
      const changed = await deps.x.changedChats(
        account,
        (last
          ? addMinutes(new Date(last), -OVERLAP_MINUTES)
          : addDays(at, -X_LATE_DAYS)
        ).toISOString()
      );
      await inSeries(changed, async ({ participants, updatedAt }) => {
        const userId = participants.find((p) => leads.has(p));
        const e = userId ? leads.get(userId) : undefined;
        const readKey = `sync:xchat-read:${e?.id}`;
        if (
          !(userId && e) ||
          (updatedAt && (await kvGet(db, readKey)) === updatedAt)
        ) {
          return;
        }
        const chat = await readXChat(deps, sender, userId);
        await onRead(e, userId, chat);
        await recordXReplies(deps, sender, e, userId, chat);
        if (updatedAt) {
          await kvSet(db, readKey, updatedAt);
        }
      });
    } catch (error) {
      if (providerStatus((error as Error).message) === 429) {
        await kvSet(
          db,
          pauseKey,
          addMinutes(at, X_PAUSE_MINUTES).toISOString()
        );
        deps.log(
          `x chat reads for ${sender.id} rate limited; resuming in ${X_PAUSE_MINUTES} min`
        );
        return;
      }
      throw error;
    }
  }
  await kvSet(db, key, at.toISOString());
};
