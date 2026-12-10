import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod/v4";
import { leadZone } from "#engine/outbound/caps.js";
import { providerStatus } from "#engine/outbound/channels/errors.js";
import type { AskClaude } from "#engine/outbound/claude.js";
import { COMPANY } from "#engine/outbound/company.js";
import {
  type Draft,
  DraftDeclined,
  type Drafter,
  type ThreadLine,
  theirTurn,
} from "#engine/outbound/copy/draft.js";
import {
  type CompanyRow,
  type EnrollmentRow,
  enrollmentTable,
  eventTable,
  getCompany,
  getPerson,
  getSender,
  kvGet,
  kvSet,
  type PersonRow,
  recordEvent,
  type SenderRow,
  suppressionTable,
  touchTable,
} from "#engine/outbound/db.js";
import { linkedInBackoff } from "#engine/outbound/engine/backoff.js";
import {
  type ConversationLine,
  chatHistoryAt,
  conversationOf,
  readChatMessages,
  type SeenMessage,
} from "#engine/outbound/engine/conversation.js";
import type { Deps } from "#engine/outbound/engine/deps.js";
import {
  hasWaitingMessage,
  LINKEDIN_HOOKS_SINCE,
  webhooksCover,
} from "#engine/outbound/engine/inbound.js";
import { callWith, freeTimesFor } from "#engine/outbound/engine/meetings.js";
import { stopPerson } from "#engine/outbound/engine/stop.js";
import type { SyncReport } from "#engine/outbound/engine/sync.js";
import { readXChat, recordXReplies } from "#engine/outbound/engine/xinbox.js";
import {
  addDays,
  addHours,
  addMinutes,
  inSeries,
} from "#engine/outbound/time.js";

/**
 * What a reply means and what the engine does about it.
 *
 * @remarks
 * Every reply is stored as an event first (sync). Sorting reads its text and labels it; applying acts
 * on the label. An out-of-office or automatic reply doesn't end the sequence: out of office moves the
 * next step past the return date. Any other reply stops every lane for the person and their company,
 * as before. An unsubscribe goes on the do-not-contact list, a redirect is kept for a person to act on,
 * and a LinkedIn or X reply gets a suggested answer that waits for approval like any other message.
 * People write in several messages, so the answer is written once they have gone quiet, from the whole
 * conversation, to everything they wrote since our side last did. A reply that can't be sorted within 30 minutes is treated as a plain reply, so a sorting outage never lets a
 * follow-up go out over someone's answer.
 */

export const REPLY_TYPES = [
  "interested",
  "not_interested",
  "out_of_office",
  "redirect",
  "role_change",
  "neutral",
  "auto_reply",
] as const;

export type ReplyType = (typeof REPLY_TYPES)[number];

/** Who a redirect or role change points to. */
export interface RedirectTarget {
  readonly email: string | null;
  readonly linkedin: string | null;
  readonly name: string | null;
  readonly title: string | null;
}

/** How one reply was sorted. */
export interface ReplySort {
  readonly redirectTo: RedirectTarget | null;
  /** YYYY-MM-DD, for an out-of-office that names a return date. */
  readonly returnDate: string | null;
  readonly summary: string;
  readonly type: ReplyType;
  readonly unsubscribe: boolean;
}

/** Labels one reply. */
export interface ReplySorter {
  sort: (input: {
    readonly channel: "linkedin" | "email" | "x";
    readonly text: string;
    readonly thread: readonly ThreadLine[];
  }) => Promise<ReplySort>;
}

/** Reply types that leave the sequence running. */
const KEEPS_GOING: ReadonlySet<ReplyType> = new Set([
  "out_of_office",
  "auto_reply",
]);

/** A reply waits this long for its label before it is acted on as a plain reply. */
const SORT_WAIT_MINUTES = 30;
/** An out-of-office with no return date pushes the next step this far. */
const OOO_DEFAULT_DAYS = 7;
/** An answer is written once they have been silent this long, unless the config says otherwise. */
const QUIET_MINUTES = 5;
/** Someone who keeps writing is answered after this long at the latest. */
const QUIET_MAX_MINUTES = 20;
/** A draft that fails is tried again after this long, this many times. */
const DRAFT_RETRY_MINUTES = 5;
const DRAFT_TRIES = 3;
/** How long after a 429 a chat's history isn't asked for. */
const HISTORY_PAUSE_MINUTES = 30;
const REPLY_EVENTS = ["message.reply", "email.reply", "x.reply"];
const CHAT_REPLIES = ["message.reply", "x.reply"];
/** A reply that came in, not one a later read of the chat turned up. */
export const NOT_FROM_HISTORY = sql`coalesce(${eventTable.payload} ->> 'via', '') <> 'history'`;

/** The channel a stored reply came in on. */
const replyChannel = (type: string): "linkedin" | "email" | "x" => {
  if (type === "x.reply") {
    return "x";
  }
  return type === "message.reply" ? "linkedin" : "email";
};
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const sortSchema = z.object({
  redirect_to: z
    .object({
      email: z.string().nullable(),
      linkedin: z.string().nullable(),
      name: z.string().nullable(),
      title: z.string().nullable(),
    })
    .nullable()
    .describe("Who they pointed to, for redirect or role_change; else null."),
  return_date: z
    .string()
    .nullable()
    .describe(
      "For out_of_office, the day they are back as YYYY-MM-DD when they say it; else null."
    ),
  summary: z
    .string()
    .describe("What they said, in one short sentence for the sales team."),
  type: z.enum(REPLY_TYPES),
  unsubscribe: z
    .boolean()
    .describe("True when they ask not to be contacted again."),
});

const SORT_SYSTEM = `You label replies to ${COMPANY.name}'s sales outreach on LinkedIn, X and email, one at a time. Pick exactly one type, the most specific that fits what is written. Don't infer intent the text doesn't show.

- interested: they show interest in ${COMPANY.name} or the demo: a question about it, a yes, a time, "tell me more", or openness in the thread's context. A counter-pitch for their own product is not interest.
- not_interested: a decline, "not a fit", "we use something else", or a request to stop. Set unsubscribe when they ask not to be contacted again.
- out_of_office: they say they are away (leave, vacation, travel) and may give a return date. Being busy is not out of office.
- redirect: they still work there and tell you to contact someone else ("talk to our IT lead, Sam"). Fill redirect_to with what they gave.
- role_change: they left the company or moved to a different role or team. Fill redirect_to when they name a successor.
- neutral: an acknowledgement with no intent ("thanks", "got it").
- auto_reply: an automatic or system message that isn't an out-of-office.

People often write in several messages; when there are several, label them together as one reply.`;

/**
 * The sorter that asks Claude.
 *
 * @param ask - The Claude call.
 * @param today - The current date, so a relative return date ("back Monday") can be resolved.
 * @returns The sorter.
 */
export const claudeSorter = (
  ask: AskClaude,
  today: () => Date = () => new Date()
): ReplySorter => ({
  async sort({ channel, text, thread }) {
    const lines = thread
      .slice(-20)
      .map((l) => `${l.fromThem ? "THEM" : "US"}: ${l.text.slice(0, 1500)}`);
    const answer = await ask({
      effort: "low",
      maxTokens: 4000,
      prompt: [
        `Today is ${today().toISOString().slice(0, 10)}. Channel: ${channel}.`,
        lines.length ? `THREAD (oldest first):\n${lines.join("\n")}` : "",
        `REPLY TO LABEL:\n${text.slice(0, 4000)}`,
      ]
        .filter(Boolean)
        .join("\n\n"),
      schema: sortSchema,
      system: SORT_SYSTEM,
    });
    const returnDate =
      answer.return_date && ISO_DATE.test(answer.return_date)
        ? answer.return_date
        : null;
    return {
      redirectTo: answer.redirect_to,
      returnDate,
      summary: answer.summary,
      type: answer.type,
      unsubscribe: answer.unsubscribe,
    };
  },
});

interface ReplyEvent {
  readonly id: number;
  readonly payload: Record<string, unknown>;
  readonly personId: number | null;
  readonly receivedAt: Date;
  readonly type: string;
}

const sortOf = (payload: Record<string, unknown>): ReplySort | undefined =>
  (payload.sort as ReplySort | undefined) ?? undefined;

const pendingReplies = (deps: Deps): Promise<ReplyEvent[]> =>
  deps.db
    .select({
      id: eventTable.id,
      payload: eventTable.payload,
      personId: eventTable.personId,
      receivedAt: eventTable.receivedAt,
      type: eventTable.type,
    })
    .from(eventTable)
    .where(
      and(
        inArray(eventTable.type, REPLY_EVENTS),
        isNull(eventTable.processedAt),
        isNotNull(eventTable.personId)
      )
    )
    .orderBy(asc(eventTable.id));

/** The lane a chat reply belongs to, if it's a lead's. */
const laneOf = async (
  deps: Deps,
  e: Pick<ReplyEvent, "personId" | "type">
): Promise<EnrollmentRow | undefined> => {
  const [row] = await deps.db
    .select()
    .from(enrollmentTable)
    .where(
      and(
        eq(enrollmentTable.personId, e.personId ?? 0),
        eq(enrollmentTable.channel, e.type === "x.reply" ? "x" : "linkedin")
      )
    );
  return row;
};

/** Replies that are read as one: what a person wrote in one chat. Emails stand alone. */
const chatKey = (e: ReplyEvent): string =>
  e.type === "email.reply" ? `event:${e.id}` : `${e.personId}:${e.type}`;

const byChat = (events: readonly ReplyEvent[]): ReplyEvent[][] => {
  const groups = new Map<string, ReplyEvent[]>();
  for (const e of events) {
    groups.set(chatKey(e), [...(groups.get(chatKey(e)) ?? []), e]);
  }
  return [...groups.values()];
};

const mergePayload = (deps: Deps, ids: readonly number[], extra: object) =>
  deps.db
    .update(eventTable)
    .set({
      payload: sql`${eventTable.payload} || ${JSON.stringify(extra)}::jsonb`,
    })
    .where(inArray(eventTable.id, [...ids]));

/**
 * Labels stored replies that have text and no label yet. Several waiting messages from one person in one
 * chat are labeled together.
 *
 * @param deps - Engine dependencies; does nothing without a sorter.
 * @returns How many were labeled.
 */
export const sortReplies = async (deps: Deps): Promise<number> => {
  const { sorter } = deps;
  if (!sorter) {
    return 0;
  }
  let n = 0;
  await inSeries(byChat(await pendingReplies(deps)), async (group) => {
    const texts = group.filter((e) => typeof e.payload.text === "string");
    const unsorted = texts.filter((e) => !sortOf(e.payload));
    const [first] = unsorted;
    if (!first) {
      return;
    }
    const ids = unsorted.map((e) => e.id);
    try {
      const channel = replyChannel(first.type);
      const lane = channel === "email" ? undefined : await laneOf(deps, first);
      const sort = await sorter.sort({
        channel,
        text: texts.map((e) => String(e.payload.text)).join("\n"),
        thread: lane ? await conversationOf(deps, lane) : [],
      });
      await mergePayload(deps, ids, { sort });
      n += ids.length;
      deps.log(
        `sorted reply #${ids.join(", #")}: ${sort.type} (${sort.summary})`
      );
    } catch (error) {
      deps.log(
        `could not sort reply #${ids.join(", #")}: ${(error as Error).message}`
      );
    }
  });
  return n;
};

/** Moves every open step for the person past their return date. */
const reschedule = async (
  deps: Deps,
  personId: number,
  sort: ReplySort
): Promise<Date> => {
  const at = deps.now();
  const back = sort.returnDate
    ? addHours(new Date(`${sort.returnDate}T00:00:00Z`), 24 + 14)
    : addDays(at, OOO_DEFAULT_DAYS);
  const until = back > at ? back : addDays(at, 1);
  const enrollments = await deps.db
    .select({ id: enrollmentTable.id })
    .from(enrollmentTable)
    .where(eq(enrollmentTable.personId, personId));
  const ids = enrollments.map((e) => e.id);
  if (ids.length) {
    await deps.db
      .update(enrollmentTable)
      .set({
        stepDueAt: sql`greatest(coalesce(${enrollmentTable.stepDueAt}, ${until.toISOString()}::timestamptz), ${until.toISOString()}::timestamptz)`,
        updatedAt: at,
      })
      .where(inArray(enrollmentTable.id, ids));
    await deps.db
      .update(touchTable)
      .set({
        dueAt: sql`greatest(${touchTable.dueAt}, ${until.toISOString()}::timestamptz)`,
      })
      .where(
        and(
          inArray(touchTable.enrollmentId, ids),
          inArray(touchTable.state, ["planned", "approved"])
        )
      );
  }
  return until;
};

const suppress = async (deps: Deps, personId: number): Promise<void> => {
  const person = await getPerson(deps.db, personId);
  const at = deps.now();
  const rows = [
    person?.email ? { kind: "email" as const, value: person.email } : null,
    person?.linkedinSlug
      ? { kind: "linkedin" as const, value: person.linkedinSlug }
      : null,
    person?.xHandle ? { kind: "x" as const, value: person.xHandle } : null,
  ].filter((r) => r !== null);
  if (rows.length) {
    await deps.db
      .insert(suppressionTable)
      .values(
        rows.map((r) => ({ ...r, createdAt: at, reason: "asked to stop" }))
      )
      .onConflictDoNothing();
  }
};

const historyPauseKey = (senderId: string) => `chat:history-pause:${senderId}`;

/**
 * Makes sure a LinkedIn chat's history is stored: read whole once, then kept up by webhooks, or read
 * again after their newest message when webhooks don't cover the account.
 *
 * @returns False when the chat couldn't be read, so part of the conversation may be missing.
 */
const haveHistory = async (
  deps: Deps,
  sender: SenderRow,
  e: EnrollmentRow,
  chatId: string
): Promise<boolean> => {
  const read = await chatHistoryAt(deps, chatId);
  if (read) {
    const [newest] = await deps.db
      .select({ at: sql<string | null>`max(${eventTable.receivedAt})` })
      .from(eventTable)
      .where(
        and(
          eq(eventTable.personId, e.personId),
          eq(eventTable.type, "message.reply")
        )
      );
    const since = await kvGet(deps.db, LINKEDIN_HOOKS_SINCE);
    const upToDate = newest?.at ? read >= new Date(newest.at) : true;
    const coveredSince =
      since !== undefined &&
      read >= new Date(since) &&
      (await webhooksCover(deps, sender));
    if (upToDate || coveredSince) {
      return true;
    }
  }
  const pause = await kvGet(deps.db, historyPauseKey(sender.id));
  const backoff = await linkedInBackoff(deps, sender.id);
  const until = [pause, backoff?.until].filter(Boolean).sort().at(-1);
  if (!sender.accountId || (until && new Date(until) > deps.now())) {
    return false;
  }
  try {
    const messages = await readChatMessages(deps, sender, e, {
      after: (e.invitedAt ?? e.createdAt).toISOString(),
      id: chatId,
      whole: true,
    });
    await recordMissed(deps, e, chatId, messages);
    return true;
  } catch (error) {
    if (providerStatus((error as Error).message) === 429) {
      await kvSet(
        deps.db,
        historyPauseKey(sender.id),
        addMinutes(deps.now(), HISTORY_PAUSE_MINUTES).toISOString()
      );
    }
    deps.log(`could not read chat ${chatId}: ${(error as Error).message}`);
    return false;
  }
};

/** Replies the chat shows that no webhook or poll had stored: kept, and answered with the rest. */
const recordMissed = async (
  deps: Deps,
  e: EnrollmentRow,
  chatId: string,
  messages: readonly SeenMessage[]
): Promise<void> => {
  const at = deps.now();
  const since = (e.invitedAt ?? e.createdAt).toISOString();
  await inSeries(
    messages.filter((m) => m.fromThem && m.at > since),
    async (m) => {
      const added = await recordEvent(deps.db, {
        at,
        dedupeKey: `li-msg:${m.id}`,
        payload: {
          at: m.at,
          chat_id: chatId,
          message_id: m.id,
          noted: true,
          sender: e.senderId,
          via: "history",
          ...(m.text ? { text: m.text } : {}),
        },
        personId: e.personId,
        source: "unipile",
        type: "message.reply",
      });
      if (added) {
        deps.log(`found a reply nothing had reported in chat ${chatId}`);
        await deps.db
          .update(eventTable)
          .set({ processedAt: at })
          .where(eq(eventTable.dedupeKey, `li-msg:${m.id}`));
      }
    }
  );
};

/**
 * The conversation an answer is written for, oldest first, and whether all of it is there. The X
 * conversation is read again, since an account without webhooks hears of our own messages only by
 * reading; a LinkedIn chat is read only when its history isn't stored.
 */
const answerThread = async (
  deps: Deps,
  e: Pick<ReplyEvent, "payload" | "type">,
  enrollment: EnrollmentRow,
  sender: SenderRow
): Promise<{ lines: ConversationLine[]; whole: boolean }> => {
  let whole = true;
  if (e.type === "x.reply") {
    whole = await readAgainOnX(deps, e.payload, enrollment, sender);
  } else if (enrollment.chatId) {
    whole = await haveHistory(deps, sender, enrollment, enrollment.chatId);
  }
  return { lines: await conversationOf(deps, enrollment), whole };
};

/** Reads an X conversation into the store; false when it can't be read. */
const readAgainOnX = async (
  deps: Deps,
  payload: Record<string, unknown>,
  enrollment: EnrollmentRow,
  sender: SenderRow
): Promise<boolean> => {
  const participant =
    typeof payload.participant === "string" ? payload.participant : null;
  if (!(participant && sender.accountId)) {
    return true;
  }
  try {
    const chat = await readXChat(deps, sender, participant, { texts: true });
    await recordXReplies(deps, sender, enrollment, participant, chat);
    return true;
  } catch (error) {
    deps.log(
      `could not read the X conversation with ${participant}: ${(error as Error).message}`
    );
    return false;
  }
};

/** An answer being written: to whom, in which chat, and what it answers. */
interface Turn {
  readonly company: CompanyRow | undefined;
  readonly kind: "reply" | "x_answer";
  readonly lines: readonly ConversationLine[];
  readonly person: PersonRow;
  readonly sender: SenderRow;
  readonly sort: ReplySort | undefined;
  readonly whole: boolean;
}

const MISSING_PART =
  "The chat couldn't be read, so older messages may be missing from this draft";

const draftTurn = async (
  deps: Deps,
  drafter: Drafter,
  enrollment: EnrollmentRow,
  t: Turn
): Promise<Draft> => {
  const call = await callWith(deps, t.person, leadZone(t.person, t.sender));
  const free =
    call?.state === "booked"
      ? undefined
      : await freeTimesFor(deps, t.person, t.sender);
  const draft = await drafter.draft({
    ...(call ? { call } : {}),
    company: t.company,
    ...(free ? { free } : {}),
    intent: t.sort ? `${t.sort.type}: ${t.sort.summary}` : undefined,
    kind: t.kind,
    person: t.person,
    profile: enrollment.profile,
    sender: t.sender,
    thread: t.lines,
  });
  return t.whole
    ? draft
    : { ...draft, basis: `${draft.basis} (${MISSING_PART})` };
};

/**
 * The label for everything they wrote in this turn, when it is more than the newest label covers: "hey"
 * and "how much is it?" sent apart are one question.
 */
const sortTurn = async (
  deps: Deps,
  e: ReplyEvent,
  lines: readonly ConversationLine[]
): Promise<ReplySort | undefined> => {
  const turn = theirTurn(lines);
  const sort = sortOf(e.payload);
  if (!deps.sorter || turn.length < 2) {
    return sort;
  }
  try {
    const whole = await deps.sorter.sort({
      channel: replyChannel(e.type),
      text: turn.map((l) => l.text).join("\n"),
      thread: lines.slice(0, -turn.length),
    });
    await mergePayload(deps, [e.id], { sort: whole });
    return whole;
  } catch (error) {
    deps.log(`could not sort reply #${e.id}: ${(error as Error).message}`);
    return sort;
  }
};

/** Closes answers still open for a lane: what they said last needs another. */
const closeOpenAnswers = async (
  deps: Deps,
  e: Pick<ReplyEvent, "personId" | "type">
): Promise<void> => {
  const lane = await laneOf(deps, e);
  if (!lane) {
    return;
  }
  await deps.db
    .update(touchTable)
    .set({
      doneAt: deps.now(),
      error: "superseded by a newer message",
      state: "skipped",
    })
    .where(
      and(
        eq(touchTable.enrollmentId, lane.id),
        eq(touchTable.kind, e.type === "x.reply" ? "x_answer" : "reply"),
        inArray(touchTable.state, ["planned", "approved"])
      )
    );
};

/** When a lead wrote a message, as their app says, or else when we heard of it. */
const wroteAt = (e: Pick<ReplyEvent, "payload" | "receivedAt">): string => {
  const at = new Date(String(e.payload.at ?? ""));
  return (Number.isNaN(at.getTime()) ? e.receivedAt : at).toISOString();
};

/**
 * Whether an answer that is still open was written on a message later than this one, which was found
 * late. Such an answer stays: nothing newer was said since it was written.
 */
const answeredLater = async (deps: Deps, e: ReplyEvent): Promise<boolean> => {
  const lane = await laneOf(deps, e);
  if (!lane) {
    return false;
  }
  const open = await deps.db
    .select({ idemKey: touchTable.idemKey })
    .from(touchTable)
    .where(
      and(
        eq(touchTable.enrollmentId, lane.id),
        eq(touchTable.kind, e.type === "x.reply" ? "x_answer" : "reply"),
        inArray(touchTable.state, ["planned", "approved"])
      )
    );
  // The key ends in the event the answer was written on.
  const ids = open
    .map((t) => Number(t.idemKey.split(":").at(-1)))
    .filter((id) => Number.isInteger(id) && id !== e.id);
  if (ids.length === 0) {
    return false;
  }
  const basis = await deps.db
    .select({ payload: eventTable.payload, receivedAt: eventTable.receivedAt })
    .from(eventTable)
    .where(
      and(inArray(eventTable.id, ids), eq(eventTable.personId, lane.personId))
    );
  return basis.some((b) => wroteAt(b) > wroteAt(e));
};

/**
 * Writes a suggested answer to everything a lead wrote since our side last did, as a `reply` (LinkedIn)
 * or `x_answer` (X DM) touch waiting for approval.
 *
 * @returns `failed` when the writing is worth another try, `later` when they wrote more meanwhile.
 */
const draftAnswer = async (
  deps: Deps,
  e: ReplyEvent
): Promise<"done" | "failed" | "later"> => {
  const { drafter } = deps;
  const onX = e.type === "x.reply";
  const kind = onX ? "x_answer" : "reply";
  const lane = await laneOf(deps, e);
  const sender = lane ? await getSender(deps.db, lane.senderId) : undefined;
  const person = await getPerson(deps.db, e.personId ?? 0);
  if (!(drafter && lane && sender && person)) {
    return "done";
  }
  const chatId =
    (typeof e.payload.chat_id === "string" ? e.payload.chat_id : null) ??
    lane.chatId;
  if (!(chatId || onX)) {
    return "done";
  }
  const at = deps.now();
  const enrollment = { ...lane, chatId };
  try {
    const { lines, whole } = await answerThread(deps, e, enrollment, sender);
    const [fresh] = await deps.db
      .select({ payload: eventTable.payload })
      .from(eventTable)
      .where(eq(eventTable.id, e.id));
    if (fresh?.payload.answered) {
      return "done";
    }
    if (await hasUnhandledReply(deps, person.id)) {
      return "later";
    }
    const sort = await sortTurn(deps, e, lines);
    if (sort?.unsubscribe) {
      await suppress(deps, person.id);
      return "done";
    }
    await closeOpenAnswers(deps, e);
    const draft = await draftTurn(deps, drafter, enrollment, {
      company: await getCompany(deps.db, person.companyId),
      kind,
      lines,
      person,
      sender,
      sort,
      whole,
    });
    await deps.db
      .update(enrollmentTable)
      .set({ chatId: chatId ?? lane.chatId, updatedAt: at })
      .where(eq(enrollmentTable.id, lane.id));
    await deps.db
      .insert(touchTable)
      .values({
        basis: draft.basis,
        body: draft.body,
        bodySource: "ai",
        createdAt: at,
        dueAt: at,
        enrollmentId: lane.id,
        idemKey: `${lane.id}:${kind}:${e.id}`,
        kind,
        senderId: lane.senderId,
        state: "planned",
        times: draft.times ? [...draft.times] : null,
      })
      .onConflictDoNothing({ target: touchTable.idemKey });
    return "done";
  } catch (error) {
    if (error instanceof DraftDeclined) {
      deps.log(
        `no answer to reply #${e.id} from ${person.fullName}: ${error.message}`
      );
      return "done";
    }
    deps.log(
      `could not draft an answer to reply #${e.id}: ${(error as Error).message}`
    );
    return "failed";
  }
};

/** Replies that were acted on and still wait for an answer to be written, oldest first. */
const waitingForDraft = (deps: Deps): Promise<ReplyEvent[]> =>
  deps.db
    .select({
      id: eventTable.id,
      payload: eventTable.payload,
      personId: eventTable.personId,
      receivedAt: eventTable.receivedAt,
      type: eventTable.type,
    })
    .from(eventTable)
    .where(
      and(
        inArray(eventTable.type, CHAT_REPLIES),
        isNotNull(eventTable.processedAt),
        isNotNull(eventTable.personId),
        sql`${eventTable.payload} ->> 'draft' = 'wait'`
      )
    )
    .orderBy(asc(eventTable.id));

/** Whether a person has finished writing, or has written for long enough. */
const wentQuiet = (deps: Deps, group: readonly ReplyEvent[]): boolean => {
  const times = group.map((e) => e.receivedAt.getTime());
  const now = deps.now().getTime();
  const quiet = deps.config.quietMinutes ?? QUIET_MINUTES;
  return (
    now >= Math.max(...times) + quiet * 60_000 ||
    now >= Math.min(...times) + QUIET_MAX_MINUTES * 60_000
  );
};

/** Whether a conversation's answer may be written now: they are quiet, and nothing newer came in. */
const draftDue = async (
  deps: Deps,
  last: ReplyEvent,
  open: readonly ReplyEvent[]
): Promise<boolean> => {
  const retryAt = String(last.payload.draft_retry_at ?? "");
  return (
    (open.length === 0 || wentQuiet(deps, open)) &&
    retryAt <= deps.now().toISOString() &&
    !(await hasUnhandledReply(deps, last.personId ?? 0))
  );
};

/** Notes what became of a conversation's draft on the replies it answers. */
const noteDraft = async (
  deps: Deps,
  ids: readonly number[],
  last: ReplyEvent,
  outcome: "done" | "failed"
): Promise<void> => {
  if (outcome === "failed") {
    const tries = Number(last.payload.draft_tries ?? 0) + 1;
    const retryAt = addMinutes(deps.now(), DRAFT_RETRY_MINUTES);
    await mergePayload(deps, ids, {
      draft: tries < DRAFT_TRIES ? "wait" : "failed",
      draft_retry_at: retryAt.toISOString(),
      draft_tries: tries,
    });
    return;
  }
  await mergePayload(deps, ids, { draft: "done" });
  // Their earlier messages are on the newest one's card.
  const earlier = ids.filter((id) => id !== last.id);
  if (earlier.length) {
    await mergePayload(deps, earlier, { with: last.id });
  }
};

/**
 * Writes the answers that are due: one per conversation, once the person has gone quiet.
 *
 * @remarks
 * The sequence was already stopped when their first message came in; only the writing waits. A message
 * that comes in meanwhile waits with it, and one that comes in later closes the answer and starts over.
 *
 * @param deps - Engine dependencies; does nothing without a drafter.
 * @returns How many answers were written.
 */
export const draftWaiting = async (deps: Deps): Promise<number> => {
  if (!deps.drafter) {
    return 0;
  }
  let n = 0;
  await inSeries(byChat(await waitingForDraft(deps)), async (group) => {
    const last = group.at(-1);
    const open = group.filter((e) => !e.payload.answered);
    if (!(last && (await draftDue(deps, last, open)))) {
      return;
    }
    const ids = group.map((e) => e.id);
    if (!open.includes(last)) {
      await mergePayload(deps, ids, { draft: "answered" });
      return;
    }
    const outcome = await draftAnswer(deps, last);
    if (outcome !== "later") {
      await noteDraft(deps, ids, last, outcome);
      n += outcome === "done" ? 1 : 0;
    }
  });
  return n;
};

/** An out-of-office moves the next step; an automatic reply changes nothing. */
const keepGoing = async (
  deps: Deps,
  e: ReplyEvent,
  sort: ReplySort
): Promise<void> => {
  if (sort.type !== "out_of_office") {
    return;
  }
  const personId = e.personId ?? 0;
  const until = await reschedule(deps, personId, sort);
  await recordEvent(deps.db, {
    at: deps.now(),
    dedupeKey: `ooo:${e.id}`,
    payload: { reply: e.id, until: until.toISOString() },
    personId,
    source: "engine",
    type: "reply.out_of_office",
  });
  deps.log(
    `person ${personId} is away; next step after ${until.toISOString()}`
  );
};

/**
 * Whether this reply gets a drafted answer: not one the sender already answered, and on X not one whose
 * text couldn't be read.
 */
const wantsDraft = (e: ReplyEvent, sort: ReplySort | undefined): boolean => {
  if (sort?.unsubscribe || e.payload.answered) {
    return false;
  }
  return (
    e.type === "message.reply" ||
    (e.type === "x.reply" && typeof e.payload.text === "string")
  );
};

/**
 * A real reply: stop the person, honor an unsubscribe, keep a redirect, and have an answer written once
 * they have gone quiet.
 */
const handleReply = async (
  deps: Deps,
  e: ReplyEvent,
  sort: ReplySort | undefined,
  { first, last }: { first: boolean; last: boolean }
): Promise<void> => {
  const personId = e.personId ?? 0;
  if (first) {
    await stopPerson(
      deps,
      personId,
      {
        email: "replied_email" as const,
        linkedin: "replied_linkedin" as const,
        x: "replied_x" as const,
      }[replyChannel(e.type)]
    );
  }
  if (sort?.unsubscribe) {
    await suppress(deps, personId);
  }
  if (last && (sort?.type === "redirect" || sort?.type === "role_change")) {
    await recordEvent(deps.db, {
      at: deps.now(),
      dedupeKey: `redirect:${e.id}`,
      payload: { reply: e.id, to: sort.redirectTo },
      personId,
      source: "engine",
      type: "reply.redirect",
    });
  }
  if (deps.drafter && wantsDraft(e, sort)) {
    if (await answeredLater(deps, e)) {
      await mergePayload(deps, [e.id], { draft: "done", late: true });
      deps.log(`reply #${e.id} is older than the answer waiting; kept it`);
      return;
    }
    if (last) {
      await closeOpenAnswers(deps, e);
    }
    await mergePayload(deps, [e.id], { draft: "wait" });
  }
};

/**
 * Acts on stored replies: keeps the sequence going for an out-of-office or automatic reply, and
 * otherwise stops every lane for the person and their company.
 *
 * @param deps - Engine dependencies.
 * @param report - Counts the people stopped.
 */
export const applyReplies = async (
  deps: Deps,
  report: SyncReport
): Promise<void> => {
  const at = deps.now();
  const stopped = new Set<number>();
  const pending = await pendingReplies(deps);
  const keepsGoing = (e: ReplyEvent) => {
    const sort = sortOf(e.payload);
    return sort !== undefined && KEEPS_GOING.has(sort.type);
  };
  const newest = new Map(
    pending.filter((e) => !keepsGoing(e)).map((e) => [chatKey(e), e.id])
  );
  await inSeries(pending, async (e) => {
    const personId = e.personId ?? 0;
    const sort = sortOf(e.payload);
    const waiting =
      !sort &&
      deps.sorter !== undefined &&
      typeof e.payload.text === "string" &&
      addHours(e.receivedAt, SORT_WAIT_MINUTES / 60) > at;
    if (waiting) {
      return;
    }
    if (sort && keepsGoing(e)) {
      await keepGoing(deps, e, sort);
    } else {
      const first = !stopped.has(personId);
      await handleReply(deps, e, sort, {
        first,
        last: newest.get(chatKey(e)) === e.id,
      });
      if (first) {
        stopped.add(personId);
        report.replies += 1;
      }
    }
    await deps.db
      .update(eventTable)
      .set({ processedAt: at })
      .where(eq(eventTable.id, e.id));
  });
  await draftWaiting(deps);
};

/**
 * Whether a person has a reply that came in or is stored but isn't acted on yet, which holds every send
 * to them.
 *
 * @param deps - Database.
 * @param personId - The person.
 * @returns True while a reply waits.
 */
export const hasUnhandledReply = async (
  deps: Pick<Deps, "db">,
  personId: number
): Promise<boolean> => {
  const [row] = await deps.db
    .select({ id: eventTable.id })
    .from(eventTable)
    .where(
      and(
        inArray(eventTable.type, REPLY_EVENTS),
        isNull(eventTable.processedAt),
        eq(eventTable.personId, personId)
      )
    )
    .limit(1);
  return row !== undefined || (await hasWaitingMessage(deps, personId));
};

/** One answer a redraft wrote again. */
export interface AnswerRedraft {
  readonly after: string;
  readonly before: string | null;
  readonly id: number;
  readonly lead: string;
  readonly sender: string;
}

/**
 * Writes the waiting answers to leads' replies again with the current brief and learned rules.
 *
 * @remarks
 * Only answers still planned and still Claude's own text (`ai`) are rewritten; one a person changed
 * is left alone. Each is drafted from the whole conversation, as when it was first written. Without `write` nothing is saved, so the new text can be read first.
 *
 * @param deps - Engine dependencies (needs a drafter).
 * @param opts - The senders or touches to cover, and whether to save the new text.
 * @returns The answers rewritten and the touches that failed.
 */
export const redraftAnswers = async (
  deps: Deps,
  opts: {
    readonly senderIds?: readonly string[];
    readonly touchIds?: readonly number[];
    readonly write: boolean;
  }
): Promise<{ done: AnswerRedraft[]; failed: number[] }> => {
  const out = { done: [] as AnswerRedraft[], failed: [] as number[] };
  const { drafter } = deps;
  if (!drafter) {
    return out;
  }
  const waiting = await deps.db
    .select({ enrollment: enrollmentTable, touch: touchTable })
    .from(touchTable)
    .innerJoin(enrollmentTable, eq(enrollmentTable.id, touchTable.enrollmentId))
    .where(
      and(
        inArray(touchTable.kind, ["reply", "x_answer"]),
        eq(touchTable.state, "planned"),
        eq(touchTable.bodySource, "ai"),
        ...(opts.senderIds?.length
          ? [inArray(touchTable.senderId, [...opts.senderIds])]
          : []),
        ...(opts.touchIds?.length
          ? [inArray(touchTable.id, [...opts.touchIds])]
          : [])
      )
    )
    .orderBy(asc(touchTable.id));
  await inSeries(waiting, async ({ enrollment, touch }) => {
    const onX = touch.kind === "x_answer";
    const [e] = await deps.db
      .select({
        id: eventTable.id,
        payload: eventTable.payload,
        personId: eventTable.personId,
        receivedAt: eventTable.receivedAt,
        type: eventTable.type,
      })
      .from(eventTable)
      .where(
        and(
          eq(eventTable.type, onX ? "x.reply" : "message.reply"),
          eq(eventTable.personId, enrollment.personId),
          NOT_FROM_HISTORY
        )
      )
      .orderBy(sql`${eventTable.receivedAt} desc`, sql`${eventTable.id} desc`)
      .limit(1);
    const sender = await getSender(deps.db, touch.senderId);
    const person = await getPerson(deps.db, enrollment.personId);
    if (!(e && sender && person)) {
      out.failed.push(touch.id);
      return;
    }
    try {
      const { lines, whole } = await answerThread(deps, e, enrollment, sender);
      const draft = await draftTurn(deps, drafter, enrollment, {
        company: await getCompany(deps.db, person.companyId),
        kind: touch.kind as "reply" | "x_answer",
        lines,
        person,
        sender,
        sort: sortOf(e.payload),
        whole,
      });
      if (opts.write) {
        await deps.db
          .update(touchTable)
          .set({
            basis: draft.basis,
            body: draft.body,
            times: draft.times ? [...draft.times] : null,
          })
          .where(
            and(
              eq(touchTable.id, touch.id),
              eq(touchTable.state, "planned"),
              eq(touchTable.bodySource, "ai")
            )
          );
      }
      out.done.push({
        after: draft.body,
        before: touch.body,
        id: touch.id,
        lead: person.fullName,
        sender: sender.id,
      });
    } catch (error) {
      if (error instanceof DraftDeclined && opts.write) {
        await deps.db
          .update(touchTable)
          .set({ doneAt: deps.now(), error: error.message, state: "skipped" })
          .where(
            and(eq(touchTable.id, touch.id), eq(touchTable.state, "planned"))
          );
        deps.log(`closed answer #${touch.id}: ${error.message}`);
        return;
      }
      deps.log(
        `could not redraft answer #${touch.id}: ${(error as Error).message}`
      );
      out.failed.push(touch.id);
    }
  });
  return out;
};
