import { and, asc, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { leadZone } from "#engine/outbound/caps.js";
import type {
  SlackChannel,
  SlackThreadMessage,
} from "#engine/outbound/channels/types.js";
import {
  type DraftKind,
  limitFor,
  theirTurn,
} from "#engine/outbound/copy/draft.js";
import {
  companyTable,
  type EnrollmentRow,
  enrollmentTable,
  eventTable,
  getPerson,
  kvGet,
  kvSet,
  personTable,
  type ReviewRow,
  recordEvent,
  reviewTable,
  type SenderRow,
  senderTable,
  type TouchRow,
  touchTable,
} from "#engine/outbound/db.js";
import {
  AUTO_BY_SENDER,
  AUTO_NO_OBJECTION,
} from "#engine/outbound/engine/approval.js";
import { conversationOf } from "#engine/outbound/engine/conversation.js";
import type { Deps } from "#engine/outbound/engine/deps.js";
import { callWith } from "#engine/outbound/engine/meetings.js";
import { NOT_FROM_HISTORY } from "#engine/outbound/replies.js";
import { CALL_EVENTS, callNote } from "#engine/outbound/review/calls.js";
import { approve, editBody, reject } from "#engine/outbound/review.js";
import { addDays, inSeries } from "#engine/outbound/time.js";

/**
 * The approval queue in a Slack channel.
 *
 * @remarks
 * Every message the engine wants to send is posted as a draft: a ✅ from an approver sends it, a ❌
 * skips it, and a reply in the thread replaces the text (then ✅ sends the new version). Invites
 * without a note go out as one batch post a day, where "skip 2 5" drops some before the ✅. When the
 * touches are done, the post says what happened. Replies that need a person and leads left to the
 * sender because they already talk are posted as notes. Only reactions and replies from the
 * approvers' Slack user ids count; anyone else in the channel is ignored. The engine polls the threads
 * each tick, so it needs no public URL.
 *
 * Kinds a sender's config lets skip the queue (`auto_approve`) are never posted as drafts. Once one
 * has gone out it is posted as sent (`mirrorStep`), so the team still reads every message and can
 * change how the next ones are written.
 *
 * A sender with `answer_after_minutes` gets its drafted answers to leads' replies posted with the time
 * they go out on their own. If by then nobody reacted ❌ and nobody replied in the thread, the answer
 * is approved as `auto:no-objection`; a ✅ sends it sooner, and a changed draft waits for a ✅. Only a
 * post that showed that time can go out this way: its deadline is kept in `outbound_kv`.
 */

/** Where the review lane posts and who may answer. */
export interface ReviewLane {
  /** Slack user ids whose ✅, ❌ and replies count. */
  readonly approvers: ReadonlySet<string>;
  /** The channel id. */
  readonly channel: string;
  /** When the daily digest goes out: the first tick at or after this hour in this zone. Unset: no digest. */
  readonly digest?: { readonly hour: number; readonly timeZone: string };
  readonly slack: SlackChannel;
}

/** What one review pass did. */
export interface ReviewReport {
  approved: number;
  edited: number;
  errors: string[];
  notes: number;
  posted: number;
  rejected: number;
  reported: number;
}

export const emptyReviewReport = (): ReviewReport => ({
  approved: 0,
  edited: 0,
  errors: [],
  notes: 0,
  posted: 0,
  rejected: 0,
  reported: 0,
});

const REVIEWED_KINDS = [
  "invite",
  "inmail",
  "inmail_paid",
  "dm1",
  "dm2",
  "reply",
  "x_dm1",
  "x_dm2",
  "x_answer",
] as const;
const APPROVE = new Set([
  "white_check_mark",
  "heavy_check_mark",
  "ballot_box_with_check",
  "+1",
]);
const REJECT = new Set([
  "x",
  "no_entry",
  "no_entry_sign",
  "negative_squared_cross_mark",
]);
const BATCH_MAX = 15;
/** A batch of invites is posted once the sender's profile reads are done, or after this long. */
const BATCH_WAIT_HOURS = 2;
const SKIP_SOME = /^\s*skip\s+([\d,\s]+)$/i;
const SKIP_ALL = /^\s*(skip|no|drop)\s*$/i;
const NUMBER = /\d+/g;
const SLACK_LINK = /<((?:https?|mailto):[^|>]+)(?:\|([^>]+))?>/g;
const MAILTO = /^mailto:/;
const PLACEHOLDER = /\{\{|\}\}/;
/** The longest text a person may put in a LinkedIn message here. */
const MESSAGE_MAX = 1900;
const FINAL = new Set(["sent", "skipped", "failed", "unknown"]);
/** Threads older than this stop being polled; their touches can still be approved elsewhere. */
const POLL_DAYS = 14;
/** Answers to a lead's reply, the kinds a sender's `answer_after_minutes` lets go out on their own. */
const ANSWER_KINDS: ReadonlySet<string> = new Set(["reply", "x_answer"]);

const KIND_LABEL: Record<string, string> = {
  dm1: "DM 1",
  dm2: "Follow-up",
  inmail: "Free InMail (Open Profile)",
  inmail_paid: "Paid InMail (uses a credit)",
  invite: "Invite with a note",
  reply: "Answer to their reply",
  x_answer: "DM: answer to their reply",
  x_dm1: "DM 1",
  x_dm2: "Follow-up DM",
  x_reply: "Comment by hand",
};

/** The network a sender works, as the first word of every post title (the team 11-27: "linkedin, x, reddit"). */
const networkOf = (sender: Pick<SenderRow, "channel">): string => {
  if (sender.channel === "x") {
    return "X";
  }
  return sender.channel === "email" ? "Email" : "LinkedIn";
};

/** Where a sender's posts go: its own channel when set, else the lane's. */
export const channelFor = (
  lane: Pick<ReviewLane, "channel">,
  sender: Pick<SenderRow, "config"> | undefined
): string => sender?.config.slack_channel?.trim() || lane.channel;

interface Row {
  readonly company: string | null;
  readonly enrollment: EnrollmentRow;
  readonly fullName: string;
  readonly linkedinSlug: string | null;
  readonly metro: string | null;
  readonly sender: SenderRow;
  readonly tier: string | null;
  readonly title: string | null;
  readonly touch: TouchRow;
  readonly xHandle: string | null;
}

const loadRows = async (deps: Deps, ids: readonly number[]): Promise<Row[]> => {
  if (!ids.length) {
    return [];
  }
  const rows = await deps.db
    .select({
      company: companyTable.name,
      data: personTable.data,
      enrollment: enrollmentTable,
      fullName: personTable.fullName,
      linkedinSlug: personTable.linkedinSlug,
      sender: senderTable,
      tier: personTable.tier,
      title: personTable.title,
      touch: touchTable,
      xHandle: personTable.xHandle,
    })
    .from(touchTable)
    .innerJoin(enrollmentTable, eq(enrollmentTable.id, touchTable.enrollmentId))
    .innerJoin(personTable, eq(personTable.id, enrollmentTable.personId))
    .innerJoin(senderTable, eq(senderTable.id, touchTable.senderId))
    .leftJoin(companyTable, eq(companyTable.id, personTable.companyId))
    .where(inArray(touchTable.id, [...ids]))
    .orderBy(asc(touchTable.id));
  return rows.map(({ data, ...r }) => ({
    ...r,
    metro: data.metro || data.person_location || null,
  }));
};

/**
 * A lead's name as a Slack link to their LinkedIn profile.
 *
 * @remarks
 * Built from the profile slug, because lead CSVs often carry the URL without `https://`, and Slack
 * shows `<linkedin.com/in/x|Name>` as raw text instead of a link.
 */
const nameLink = (fullName: string, slug: string | null): string =>
  slug
    ? `<https://www.linkedin.com/in/${encodeURIComponent(slug)}/|${fullName}>`
    : fullName;

const leadName = (
  fullName: string,
  slug: string | null,
  company: string | null
): string =>
  company
    ? `${nameLink(fullName, slug)} (${company})`
    : nameLink(fullName, slug);

/** A lead's name as a Slack link to their X profile. */
const xNameLink = (fullName: string, handle: string): string =>
  `<https://x.com/${encodeURIComponent(handle)}|${fullName} (@${handle})>`;

const who = (r: Row): string => {
  const role = [r.title, r.company].filter(Boolean).join(" at ");
  const extras = [r.tier ? `tier ${r.tier}` : "", r.metro ?? ""]
    .filter(Boolean)
    .join(" · ");
  const name =
    r.sender.channel === "x" && r.xHandle
      ? xNameLink(r.fullName, r.xHandle)
      : nameLink(r.fullName, r.linkedinSlug);
  return `*${name}*${role ? `, ${role}` : ""}${extras ? ` · ${extras}` : ""}`;
};

const quote = (text: string): string =>
  text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");

/** What an answer answers: everything they wrote since our side last did, when the answer was written. */
const theirLatest = async (
  deps: Deps,
  touch: TouchRow
): Promise<string | undefined> => {
  const [row] = await deps.db
    .select({ enrollment: enrollmentTable, payload: eventTable.payload })
    .from(eventTable)
    .innerJoin(
      enrollmentTable,
      eq(enrollmentTable.personId, eventTable.personId)
    )
    .where(
      and(
        eq(enrollmentTable.id, touch.enrollmentId),
        inArray(eventTable.type, ["message.reply", "x.reply"]),
        NOT_FROM_HISTORY
      )
    )
    .orderBy(desc(eventTable.id))
    .limit(1);
  const payload = row?.payload ?? {};
  const sort = payload.sort as { type?: string; summary?: string } | undefined;
  const drafted = touch.createdAt.toISOString();
  const turn = row
    ? theirTurn(
        (await conversationOf(deps, row.enrollment)).filter(
          (l) => l.at <= drafted
        )
      )
    : [];
  const texts = turn.length
    ? turn.map((l) => l.text)
    : [payload.text].filter((t) => typeof t === "string");
  if (!texts.length) {
    return;
  }
  const label = [
    sort?.type?.replaceAll("_", " "),
    texts.length > 1 ? `${texts.length} messages` : undefined,
  ].filter(Boolean);
  return `*They wrote*${label.length ? ` (${label.join(", ")})` : ""}:\n${quote(texts.join("\n").slice(0, 1500))}`;
};

/** What marks a touch a person sent themselves, in its `result`. */
const BY_HAND = { by: "hand" };

const sentByHand = (t: TouchRow): boolean =>
  (t.result as { by?: string } | null)?.by === BY_HAND.by;

/** An answer a person sends in the X app: their chat is encrypted, so the engine only writes the draft. */
const isByHand = (r: Row): boolean =>
  r.touch.kind === "x_answer" && r.sender.config.x_answers !== "api";

const outcome = (t: TouchRow): string => {
  switch (t.state) {
    case "sent":
      return sentByHand(t) ? "sent by hand in X" : "sent";
    case "unknown":
      return "may have gone out (timed out; not resent)";
    case "failed":
      return `failed: ${t.error ?? "no reason"}`;
    case "skipped":
      return `skipped${t.error ? ` (${t.error})` : ""}`;
    case "approved":
      return ANSWER_KINDS.has(t.kind)
        ? "approved; goes out in a few minutes"
        : "approved; goes out in their working hours";
    default:
      return "waiting";
  }
};

/** How to answer a draft's post: ✅, ❌ or a reply, and when an untouched answer is approved by itself. */
const howToAnswer = (r: Row, reviewId: number, goesAt?: Date): string => {
  if (isByHand(r)) {
    const chat = r.xHandle
      ? `<https://x.com/${encodeURIComponent(r.xHandle)}|their profile>`
      : "their profile";
    return `Nothing is sent for you: their chat is encrypted, so ${r.sender.owner.split(" ")[0]} sends it in the X app (open ${chat}, then Message). This closes by itself when that message shows up; ✅ marks it sent now and ❌ drops it. To change the text, reply in this thread with the new text or a note on what to change. (review ${reviewId})`;
  }
  if (goesAt && r.touch.bodySource === "ai") {
    const unix = Math.floor(goesAt.getTime() / 1000);
    return `If nobody reacts ❌ or replies here by <!date^${unix}^{date_short_pretty} at {time}|${goesAt.toISOString()}>, it's approved on its own and goes out in ${r.sender.owner.split(" ")[0]}'s sending hours. React ✅ to approve it now. To change it, reply in this thread with the new text or a note on what to change; a changed draft waits for a ✅. (review ${reviewId})`;
  }
  return `React ✅ to send or ❌ to skip. To change it, reply in this thread with the new text or a note on what to change. (review ${reviewId})`;
};

/** The text of a single-touch post: the draft, who it is for, and how to answer. */
const singleText = async (
  deps: Deps,
  r: Row,
  reviewId: number,
  status?: string,
  goesAt?: Date
): Promise<string> => {
  const t = r.touch;
  if (t.kind === "x_reply") {
    return commentCardText(r, status);
  }
  const lines = [
    `*${networkOf(r.sender)} · ${KIND_LABEL[t.kind] ?? t.kind}* from ${r.sender.owner} to ${who(r)}`,
  ];
  if (t.kind === "reply" || t.kind === "x_answer") {
    const theirs = await theirLatest(deps, t);
    if (theirs) {
      lines.push(theirs, "*Suggested answer:*");
    }
  }
  lines.push(quote(t.body ?? "(no text)"));
  if (t.basis) {
    lines.push(`_Based on: ${t.basis}_`);
  }
  if (t.bodySource === "human") {
    lines.push("_Edited by a person._");
  }
  lines.push(status ?? howToAnswer(r, reviewId, goesAt));
  return lines.join("\n");
};

const HINT_LINE = /^\s*(why|angle)\s*:\s*(.+)$/i;

/** A post worth a comment, for the sender's owner to answer by hand from their own X account. */
const commentCardText = (r: Row, status?: string): string => {
  const post = r.enrollment.profile?.xPost;
  const lines = [`*X · comment by hand* for ${r.sender.owner}: ${who(r)}`];
  if (post && r.xHandle) {
    lines.push(
      `*Their <https://x.com/${encodeURIComponent(r.xHandle)}/status/${post.id}|post> (${post.at.slice(0, 10)}):*`,
      quote(post.text.slice(0, 300))
    );
  }
  for (const line of (r.touch.body ?? "").split("\n")) {
    const m = HINT_LINE.exec(line);
    if (m?.[1] && m[2]) {
      lines.push(
        `*${m[1].toLowerCase() === "why" ? "Why" : "Angle"}:* ${m[2].trim()}`
      );
    }
  }
  lines.push(status ?? COMMENT_FOOTER);
  return lines.join("\n");
};

const COMMENT_FOOTER =
  "_Write the comment yourself from your own X account if it fits. Nothing is posted for you._";

const batchText = (
  rows: readonly Row[],
  reviewId: number,
  status?: string
): string => {
  const sender = rows[0]?.sender.owner ?? "the sender";
  const lines = [
    `*LinkedIn · ${rows.length} invite${rows.length === 1 ? "" : "s"} without a note* from ${sender}`,
  ];
  rows.forEach((r, i) => {
    const done = status ? ` → ${outcome(r.touch)}` : "";
    lines.push(`${i + 1}. ${who(r)}${done}`);
  });
  lines.push(
    status ??
      `React ✅ to send them, ❌ to skip them all, or reply "skip 2 5" to drop some first. (review ${reviewId})`
  );
  return lines.join("\n");
};

const timerKey = (reviewId: number): string => `answer-timer:${reviewId}`;

/** When the answer in this post goes out on its own, if its post said so. */
const answerDeadline = async (
  deps: Deps,
  reviewId: number
): Promise<Date | undefined> => {
  const value = await kvGet(deps.db, timerKey(reviewId));
  const at = value ? new Date(value) : undefined;
  return at && !Number.isNaN(at.getTime()) ? at : undefined;
};

/** Minutes until an untouched answer goes out on its own, when this row's sender allows it. */
const answerWait = (r: Row | undefined): number | undefined => {
  const minutes = r?.sender.config.answer_after_minutes ?? 0;
  return r &&
    minutes > 0 &&
    !isByHand(r) &&
    ANSWER_KINDS.has(r.touch.kind) &&
    r.touch.bodySource === "ai"
    ? minutes
    : undefined;
};

const render = async (
  deps: Deps,
  review: Pick<ReviewRow, "id" | "kind" | "touchIds">,
  status?: string
): Promise<string> => {
  const rows = await loadRows(deps, review.touchIds);
  if (review.kind === "batch") {
    return batchText(rows, review.id, status);
  }
  const [row] = rows;
  return row
    ? await singleText(
        deps,
        row,
        review.id,
        status,
        await answerDeadline(deps, review.id)
      )
    : "(gone)";
};

/** Planned touches that wait for a person and have no post yet. */
const unposted = async (deps: Deps): Promise<TouchRow[]> => {
  const rows = await deps.db
    .select()
    .from(touchTable)
    .where(
      and(
        eq(touchTable.state, "planned"),
        inArray(touchTable.kind, [...REVIEWED_KINDS]),
        sql`NOT EXISTS (SELECT 1 FROM outbound_review r WHERE r.touch_ids @> to_jsonb(${touchTable.id}))`
      )
    )
    .orderBy(asc(touchTable.id));
  return rows.filter(
    (t) => t.bodySource !== "template" || !t.body || deps.templates.reviewed
  );
};

/** The channel for a post about these touches: their sender's own channel, else the lane's. */
const channelOfTouches = async (
  deps: Deps,
  lane: ReviewLane,
  touchIds: readonly number[]
): Promise<string> => {
  const [first] = touchIds;
  if (first === undefined) {
    return lane.channel;
  }
  const [row] = await deps.db
    .select({ sender: senderTable })
    .from(touchTable)
    .innerJoin(senderTable, eq(senderTable.id, touchTable.senderId))
    .where(eq(touchTable.id, first))
    .limit(1);
  return channelFor(lane, row?.sender);
};

const createPost = async (
  deps: Deps,
  lane: ReviewLane,
  kind: "touch" | "batch",
  touchIds: number[],
  opts: {
    state?: "open" | "reported";
    status?: string;
    /** Waits for a ✅ however long, whatever the sender's timer says. */
    untimed?: boolean;
  } = {}
): Promise<void> => {
  const at = deps.now();
  const channel = await channelOfTouches(deps, lane, touchIds);
  const [review] = await deps.db
    .insert(reviewTable)
    .values({
      channel,
      createdAt: at,
      kind,
      state: opts.state ?? "open",
      touchIds,
      updatedAt: at,
    })
    .returning();
  if (!review) {
    return;
  }
  const wait =
    kind === "touch" && !(opts.status || opts.untimed)
      ? answerWait((await loadRows(deps, touchIds))[0])
      : undefined;
  if (wait) {
    await kvSet(
      deps.db,
      timerKey(review.id),
      new Date(at.getTime() + wait * 60_000).toISOString()
    );
  }
  try {
    const ts = await lane.slack.post(
      channel,
      await render(deps, review, opts.status)
    );
    await deps.db
      .update(reviewTable)
      .set({ ts, updatedAt: deps.now() })
      .where(eq(reviewTable.id, review.id));
  } catch (error) {
    await deps.db.delete(reviewTable).where(eq(reviewTable.id, review.id));
    throw error;
  }
};

/**
 * Whether a sender's invites without a note should be posted now: a full batch, no profile reads left
 * to add more, or the oldest has waited long enough. Keeps the channel to about one batch a day.
 */
const batchReady = async (
  deps: Deps,
  senderId: string,
  rows: readonly TouchRow[]
): Promise<boolean> => {
  if (rows.length >= BATCH_MAX) {
    return true;
  }
  const oldest = Math.min(...rows.map((t) => t.createdAt.getTime()));
  if (deps.now().getTime() - oldest >= BATCH_WAIT_HOURS * 3_600_000) {
    return true;
  }
  const [reads] = await deps.db
    .select({ id: touchTable.id })
    .from(touchTable)
    .where(
      and(
        eq(touchTable.senderId, senderId),
        eq(touchTable.kind, "resolve"),
        inArray(touchTable.state, ["planned", "approved", "claimed"])
      )
    )
    .limit(1);
  return reads === undefined;
};

const postPending = async (
  deps: Deps,
  lane: ReviewLane,
  report: ReviewReport
): Promise<void> => {
  const touches = await unposted(deps);
  const bare = touches.filter((t) => t.kind === "invite" && !t.body);
  const single = touches.filter((t) => !(t.kind === "invite" && !t.body));
  const bySender = new Map<string, TouchRow[]>();
  for (const t of bare) {
    bySender.set(t.senderId, [...(bySender.get(t.senderId) ?? []), t]);
  }
  const ready: TouchRow[][] = [];
  await inSeries([...bySender.entries()], async ([senderId, rows]) => {
    if (await batchReady(deps, senderId, rows)) {
      ready.push(rows);
    }
  });
  const batches = ready.flatMap((rows) => {
    const out: number[][] = [];
    for (let i = 0; i < rows.length; i += BATCH_MAX) {
      out.push(rows.slice(i, i + BATCH_MAX).map((t) => t.id));
    }
    return out;
  });
  await inSeries(batches, async (ids) => {
    await createPost(deps, lane, "batch", ids);
    report.posted += 1;
  });
  await inSeries(single, async (t) => {
    await createPost(deps, lane, "touch", [t.id]);
    report.posted += 1;
  });
};

const approverOf = (
  m: SlackThreadMessage | undefined,
  names: ReadonlySet<string>,
  lane: ReviewLane
): string | undefined => {
  for (const r of m?.reactions ?? []) {
    if (names.has(r.name)) {
      const user = r.users.find((u) => lane.approvers.has(u));
      if (user) {
        return user;
      }
    }
  }
};

const inState = async (
  deps: Deps,
  ids: readonly number[],
  state: "approved" | "planned"
): Promise<number[]> => {
  if (!ids.length) {
    return [];
  }
  const rows = await deps.db
    .select({ id: touchTable.id })
    .from(touchTable)
    .where(and(inArray(touchTable.id, [...ids]), eq(touchTable.state, state)));
  return rows.map((r) => r.id);
};

const stillPlanned = (deps: Deps, ids: readonly number[]): Promise<number[]> =>
  inState(deps, ids, "planned");

/**
 * A thread reply as plain text: Slack's link markup becomes the link's label (or the bare URL), and
 * its escaped `&`, `<` and `>` come back.
 */
export const fromSlack = (text: string): string =>
  text
    .replace(SLACK_LINK, (_, url: string, label?: string) =>
      (label ?? url).replace(MAILTO, "")
    )
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
    .trim();

const editProblem = (text: string, limit: number): string | undefined => {
  if (text.length > limit) {
    return `it is ${text.length} characters; the limit here is ${limit}`;
  }
  if (PLACEHOLDER.test(text)) {
    return "it still has a {{placeholder}}";
  }
};

/** "skip 2 5" on a batch drops those invites before the ✅. */
const skipFromBatch = async (
  deps: Deps,
  review: ReviewRow,
  text: string,
  by: string
): Promise<number> => {
  const some = SKIP_SOME.exec(text);
  if (!some?.[1]) {
    return 0;
  }
  const picks = [...some[1].matchAll(NUMBER)].map((x) => Number(x[0]));
  const ids = picks
    .map((i) => review.touchIds[i - 1])
    .filter((t): t is number => t !== undefined);
  return await reject(deps.db, ids, `skipped in Slack by ${by}`, deps.now());
};

/**
 * Keeps a person's edit or ❌ on a draft as an event, with the draft as it was, so the review bot can
 * turn it into a rule the next drafts follow (see copy/learned.ts).
 */
const recordDecision = async (
  deps: Deps,
  r: Row,
  type: "draft.edited" | "draft.rejected",
  by: string,
  extra: { after?: string; note?: string } = {}
): Promise<void> => {
  await recordEvent(deps.db, {
    at: deps.now(),
    payload: {
      before: r.touch.body,
      body_source: r.touch.bodySource,
      by,
      kind: r.touch.kind,
      lead: [r.fullName, r.title, r.company].filter(Boolean).join(", "),
      sender: r.sender.id,
      touch: r.touch.id,
      ...extra,
    },
    personId: r.enrollment.personId,
    source: "slack",
    type,
  });
};

/** A reply on a single draft: "skip" drops it, anything else becomes its new text. */
const editSingle = async (
  deps: Deps,
  lane: ReviewLane,
  review: ReviewRow,
  text: string,
  by: string,
  report: ReviewReport
): Promise<void> => {
  const [id] = review.touchIds;
  if (id === undefined || !text) {
    return;
  }
  const [row] = await loadRows(deps, [id]);
  if (!row) {
    return;
  }
  if (SKIP_ALL.test(text)) {
    const n = await reject(
      deps.db,
      [id],
      `skipped in Slack by ${by}`,
      deps.now()
    );
    report.rejected += n;
    if (n) {
      await recordDecision(deps, row, "draft.rejected", by, { note: text });
    }
    return;
  }
  let limit = MESSAGE_MAX;
  if (row.touch.kind === "invite") {
    limit = limitFor("invite", row.sender);
  }
  const thread = review.ts ?? undefined;
  const revised = await reviseFromReply(deps, row, text, by);
  if (!revised.ok) {
    await lane.slack.post(review.channel, revised.message, thread);
    return;
  }
  const problem = editProblem(revised.body, limit);
  if (problem) {
    await lane.slack.post(review.channel, `Not used: ${problem}.`, thread);
    return;
  }
  if (await editBody(deps.db, id, revised.body)) {
    report.edited += 1;
    await recordDecision(deps, row, "draft.edited", by, {
      after: revised.body,
      note: text,
    });
    await lane.slack.update(
      review.channel,
      review.ts ?? "",
      await render(deps, review)
    );
    await lane.slack.post(review.channel, revised.message, thread);
  }
};

type Revised =
  | { readonly body: string; readonly message: string; readonly ok: true }
  | { readonly message: string; readonly ok: false };

/**
 * What a thread reply makes of a draft.
 *
 * @remarks
 * With a drafter that can revise, Claude reads the reply next to the draft: a reply that is the
 * whole new message is used word for word, and a note ("don't say what Corsair does") gets the draft
 * rewritten as it asks. Without one, the reply is the new text, as before. Either way the new
 * version waits for a ✅.
 */
const reviseFromReply = async (
  deps: Deps,
  row: Row,
  text: string,
  by: string
): Promise<Revised> => {
  const reviser = deps.drafter?.revise;
  const asked = by.startsWith("slack:") ? `<@${by.slice(6)}>` : by;
  if (!reviser) {
    return {
      body: text,
      message: "Updated the draft above. React ✅ on it to send this version.",
      ok: true,
    };
  }
  try {
    const person = await getPerson(deps.db, row.enrollment.personId);
    const call = person
      ? await callWith(deps, person, leadZone(person, row.sender))
      : undefined;
    const r = await reviser({
      ...(call ? { call } : {}),
      current: row.touch.body ?? "",
      kind: row.touch.kind as DraftKind,
      lead: [row.fullName, row.title, row.company].filter(Boolean).join(", "),
      note: text,
      sender: row.sender,
      ...(row.touch.kind === "reply" || row.touch.kind === "x_answer"
        ? { thread: await conversationOf(deps, row.enrollment) }
        : {}),
    });
    return {
      body: r.body,
      message: r.rewritten
        ? `Rewrote the draft above from ${asked}'s note (${r.basis}). React ✅ on it to send this version, or reply again to change it.`
        : "Updated the draft above with your text. React ✅ on it to send this version.",
      ok: true,
    };
  } catch (error) {
    return {
      message: `I couldn't rewrite it from that note (${(error as Error).message.slice(0, 160)}). Reply with the full new text, or try the note again.`,
      ok: false,
    };
  }
};

/** Applies thread replies from approvers, oldest first. */
const applyThreadAnswers = (
  deps: Deps,
  lane: ReviewLane,
  review: ReviewRow,
  replies: readonly SlackThreadMessage[],
  report: ReviewReport
): Promise<void> =>
  inSeries(replies, async (m) => {
    const text = fromSlack(m.text);
    const by = `slack:${m.user}`;
    if (review.kind === "batch") {
      report.rejected += await skipFromBatch(deps, review, text, by);
      return;
    }
    await editSingle(deps, lane, review, text, by, report);
  });

/**
 * Approves the answer in a post whose deadline passed with no ❌ and no reply, while its draft is
 * still Claude's and its sender still lets answers go out on their own.
 */
const approveUnopposed = async (
  deps: Deps,
  review: ReviewRow,
  open: readonly number[],
  at: Date
): Promise<number> => {
  if (review.kind !== "touch") {
    return 0;
  }
  const deadline = await answerDeadline(deps, review.id);
  if (!deadline || deadline > at) {
    return 0;
  }
  const [row] = await loadRows(deps, open);
  if (!(row && answerWait(row))) {
    return 0;
  }
  const ids = await approve(
    deps.db,
    deps.templates,
    { ids: [row.touch.id] },
    at,
    AUTO_NO_OBJECTION
  );
  return ids.length;
};

/** Whether a post is an answer its sender sends by hand. */
const byHandReview = async (
  deps: Deps,
  ids: readonly number[]
): Promise<boolean> => {
  const rows = await loadRows(deps, [...ids]);
  return rows.length > 0 && rows.every(isByHand);
};

/** A ✅ on an answer sent by hand: it went out, in the sender's own words or the draft's. */
const markSentByHand = async (
  deps: Deps,
  ids: readonly number[],
  user: string
): Promise<number> => {
  const rows = await deps.db
    .update(touchTable)
    .set({
      approvedBy: `slack:${user}`,
      doneAt: deps.now(),
      error: null,
      result: BY_HAND,
      state: "sent",
    })
    .where(
      and(inArray(touchTable.id, [...ids]), eq(touchTable.state, "planned"))
    )
    .returning({ id: touchTable.id });
  return rows.length;
};

/** A post's message and the approvers' replies not applied yet. */
const readThread = async (
  lane: ReviewLane,
  review: ReviewRow
): Promise<{
  parent: SlackThreadMessage | undefined;
  replies: SlackThreadMessage[];
}> => {
  const thread = await lane.slack.thread(review.channel, review.ts ?? "");
  return {
    parent: thread.find((m) => m.ts === review.ts),
    replies: thread.filter(
      (m) =>
        m.ts !== review.ts &&
        m.user !== undefined &&
        lane.approvers.has(m.user) &&
        (!review.seenReplyTs || Number(m.ts) > Number(review.seenReplyTs))
    ),
  };
};

const applyReplies = async (
  deps: Deps,
  lane: ReviewLane,
  review: ReviewRow,
  replies: readonly SlackThreadMessage[],
  report: ReviewReport
): Promise<void> => {
  if (!replies.length) {
    return;
  }
  await applyThreadAnswers(deps, lane, review, replies, report);
  await deps.db
    .update(reviewTable)
    .set({
      seenReplyTs: replies.at(-1)?.ts ?? review.seenReplyTs,
      updatedAt: deps.now(),
    })
    .where(eq(reviewTable.id, review.id));
};

/** A ❌ on a post: its messages that haven't gone out are skipped. */
const rejectFromPost = async (
  deps: Deps,
  review: ReviewRow,
  ids: readonly number[],
  user: string,
  report: ReviewReport
): Promise<void> => {
  const rows = review.kind === "touch" ? await loadRows(deps, ids) : [];
  report.rejected += await reject(
    deps.db,
    ids,
    `skipped in Slack by slack:${user}`,
    deps.now()
  );
  await inSeries(rows, (r) =>
    recordDecision(deps, r, "draft.rejected", `slack:${user}`)
  );
};

/**
 * Reads the thread of a post that is approved but not sent yet: a ❌ stops it, and a reply changes it.
 *
 * @remarks
 * A reply holds the message before anything else, so a note that can't be applied doesn't go out
 * unread either. The new version waits for a ✅ like any changed draft. Slack doesn't say when a
 * reaction was added, so if the post already has a ✅ the new version goes up as a post of its own.
 */
const readApproved = async (
  deps: Deps,
  lane: ReviewLane,
  review: ReviewRow,
  report: ReviewReport
): Promise<void> => {
  const waiting = await inState(deps, review.touchIds, "approved");
  if (!(review.ts && waiting.length)) {
    return;
  }
  const { parent, replies } = await readThread(lane, review);
  const rejectedBy = approverOf(parent, REJECT, lane);
  if (rejectedBy) {
    await rejectFromPost(deps, review, waiting, rejectedBy, report);
    return;
  }
  if (!replies.length) {
    return;
  }
  if (review.kind === "touch") {
    await deps.db
      .update(touchTable)
      .set({ approvedBy: null, state: "planned" })
      .where(
        and(inArray(touchTable.id, waiting), eq(touchTable.state, "approved"))
      );
    await deps.db
      .update(reviewTable)
      .set({ state: "open", updatedAt: deps.now() })
      .where(eq(reviewTable.id, review.id));
    await kvSet(deps.db, timerKey(review.id), "");
  }
  await applyReplies(deps, lane, review, replies, report);
  const held = await stillPlanned(deps, review.touchIds);
  if (review.kind !== "touch" || !held.length) {
    return;
  }
  if (!approverOf(parent, APPROVE, lane)) {
    await lane.slack.update(
      review.channel,
      review.ts,
      await render(deps, review)
    );
    return;
  }
  await deps.db
    .update(reviewTable)
    .set({ state: "reported", updatedAt: deps.now() })
    .where(eq(reviewTable.id, review.id));
  await lane.slack.update(
    review.channel,
    review.ts,
    await render(
      deps,
      review,
      "→ held after a reply here. The ✅ above was for the earlier text, so the new version waits in a post of its own."
    )
  );
  await createPost(deps, lane, "touch", held, { untimed: true });
  report.posted += 1;
};

/** Reads one open post's thread and applies edits, skips and the ✅ or ❌. */
const readOne = async (
  deps: Deps,
  lane: ReviewLane,
  review: ReviewRow,
  report: ReviewReport
): Promise<void> => {
  if (!review.ts) {
    return;
  }
  const at = deps.now();
  const { parent, replies } = await readThread(lane, review);
  await applyReplies(deps, lane, review, replies, report);
  const open = await stillPlanned(deps, review.touchIds);
  const rejectedBy = approverOf(parent, REJECT, lane);
  const approvedBy = approverOf(parent, APPROVE, lane);
  if (open.length && rejectedBy) {
    await rejectFromPost(deps, review, open, rejectedBy, report);
  } else if (open.length && approvedBy && (await byHandReview(deps, open))) {
    report.approved += await markSentByHand(deps, open, approvedBy);
  } else if (open.length && approvedBy) {
    const ids = await approve(
      deps.db,
      deps.templates,
      { ids: open },
      at,
      `slack:${approvedBy}`
    );
    report.approved += ids.length;
  } else if (open.length && !(replies.length || review.seenReplyTs)) {
    report.approved += await approveUnopposed(deps, review, open, at);
  }
  if (!(await stillPlanned(deps, review.touchIds)).length) {
    await deps.db
      .update(reviewTable)
      .set({ state: "decided", updatedAt: at })
      .where(eq(reviewTable.id, review.id));
    await showDecided(deps, lane, review);
  }
};

/**
 * Says on a decided post that its message is approved and waiting, so it stops asking for a ✅ hours
 * before the message goes out. {@link reportOutcomes} rewrites it once it's done.
 */
const showDecided = async (
  deps: Deps,
  lane: ReviewLane,
  review: ReviewRow
): Promise<boolean> => {
  const [row] = await loadRows(deps, review.touchIds);
  if (
    !(review.ts && review.kind === "touch" && row?.touch.state === "approved")
  ) {
    return false;
  }
  await lane.slack.update(
    review.channel,
    review.ts,
    await render(
      deps,
      review,
      `→ ${outcome(row.touch)}${approvalNote(row.touch)}. Until then ❌ stops it, and a reply here changes it and waits for a ✅.`
    )
  );
  return true;
};

const readAnswers = async (
  deps: Deps,
  lane: ReviewLane,
  report: ReviewReport
): Promise<void> => {
  const since = new Date(deps.now().getTime() - POLL_DAYS * 86_400_000);
  const reviews = await deps.db
    .select()
    .from(reviewTable)
    .where(
      and(
        or(
          eq(reviewTable.state, "open"),
          and(
            eq(reviewTable.state, "decided"),
            sql`EXISTS (SELECT 1 FROM outbound_touch t WHERE t.state = 'approved' AND ${reviewTable.touchIds} @> to_jsonb(t.id))`
          )
        ),
        sql`${reviewTable.createdAt} >= ${since.toISOString()}::timestamptz`
      )
    )
    .orderBy(asc(reviewTable.id));
  await inSeries(reviews, async (review) => {
    try {
      await (review.state === "open" ? readOne : readApproved)(
        deps,
        lane,
        review,
        report
      );
    } catch (error) {
      report.errors.push(`review ${review.id}: ${(error as Error).message}`);
    }
  });
};

/** Who let a finished touch go, for its post's last line. */
const approvalNote = (t: TouchRow | undefined): string => {
  if (t && sentByHand(t) && t.approvedBy) {
    return ` (marked by <@${t.approvedBy.slice(6)}>)`;
  }
  if (t?.approvedBy?.startsWith("slack:")) {
    return ` (approved by <@${t.approvedBy.slice(6)}>)`;
  }
  return t?.approvedBy === AUTO_NO_OBJECTION
    ? " (on its own: nobody objected in time)"
    : "";
};

/** An X answer that didn't go out waits for a person, so its thread says so: an edited post notifies nobody. */
const notSentNote = (rows: readonly Row[]): string | undefined => {
  const touch = rows[0]?.touch;
  if (touch?.kind !== "x_answer") {
    return;
  }
  const asked = touch.approvedBy?.startsWith("slack:")
    ? `<@${touch.approvedBy.slice(6)}> `
    : "";
  if (touch.state === "failed") {
    return `${asked}This answer was not sent: ${touch.error ?? "no reason given"}.`;
  }
  if (touch.state === "unknown") {
    return `${asked}X didn't say whether this answer went out. Check the chat before writing to them.`;
  }
};

/** Rewrites decided posts once every touch in them is done, so the channel shows what happened. */
const reportOutcomes = async (
  deps: Deps,
  lane: ReviewLane,
  report: ReviewReport
): Promise<void> => {
  const decided = await deps.db
    .select()
    .from(reviewTable)
    .where(eq(reviewTable.state, "decided"))
    .orderBy(asc(reviewTable.id));
  await inSeries(decided, async (review) => {
    const rows = await loadRows(deps, review.touchIds);
    if (!(rows.length && rows.every((r) => FINAL.has(r.touch.state)))) {
      return;
    }
    const status =
      review.kind === "batch"
        ? "Done."
        : `→ ${outcome(rows[0]?.touch as TouchRow)}${approvalNote(rows[0]?.touch)}`;
    try {
      await lane.slack.update(
        review.channel,
        review.ts ?? "",
        await render(deps, review, status)
      );
      const unsent = notSentNote(rows);
      if (unsent) {
        await lane.slack.post(review.channel, unsent, review.ts ?? undefined);
      }
      await deps.db
        .update(reviewTable)
        .set({ state: "reported", updatedAt: deps.now() })
        .where(eq(reviewTable.id, review.id));
      report.reported += 1;
    } catch (error) {
      // The post was deleted in Slack: nothing left to rewrite, so stop trying.
      if ((error as Error).message.includes("message_not_found")) {
        await deps.db
          .update(reviewTable)
          .set({ state: "reported", updatedAt: deps.now() })
          .where(eq(reviewTable.id, review.id));
        return;
      }
      report.errors.push(`report ${review.id}: ${(error as Error).message}`);
    }
  });
};

const NOTE_TYPES = [
  ...CALL_EVENTS,
  "linkedin.history",
  "reply.out_of_office",
  "reply.redirect",
  "email.reply",
  "message.reply",
  "x.history",
  "x.reply",
];

/**
 * A note for a LinkedIn or X reply, or undefined when a drafted answer's post already shows it. The
 * answer is a `reply` touch on LinkedIn and an `x_answer` touch on X.
 */
const chatReplyNote = async (
  deps: Deps,
  eventId: number,
  r: {
    /** The sender already wrote back, so there is nothing to tell them. */
    answered: boolean;
    at: string;
    /** The later reply whose card shows this message too. */
    late: boolean;
    onCardOf: number | undefined;
    sort: { type?: string; unsubscribe?: boolean } | undefined;
    text: string;
    where: "LinkedIn" | "X";
  }
): Promise<string | undefined> => {
  if (r.answered) {
    return;
  }
  const kind = r.where === "X" ? "x_answer" : "reply";
  const [drafted] = await deps.db
    .select({ id: touchTable.id })
    .from(touchTable)
    .where(
      sql`${touchTable.idemKey} LIKE ${`%:${kind}:${r.onCardOf ?? eventId}`}`
    )
    .limit(1);
  if (drafted) {
    return;
  }
  const why = r.sort?.unsubscribe
    ? " They asked not to be contacted again; they're on the do-not-contact list."
    : "";
  const label = r.sort?.type ? ` (${r.sort.type.replaceAll("_", " ")})` : "";
  if (r.late) {
    return `An earlier message from ${r.at} on ${r.where}, found late; the answer waiting on their later one stays${r.text ? `:\n${r.text}` : "."}${why}`;
  }
  return `${r.at} replied on ${r.where}${label}${r.text ? `:\n${r.text}` : "."}${why}`;
};

/** What to say about an X message whose text the engine doesn't have. */
const unreadableX = (
  payload: Record<string, unknown>,
  handle: string | null
): string => {
  const where = handle
    ? `open <https://x.com/${encodeURIComponent(handle)}|their chat from their profile>`
    : "open it in the X app";
  if (payload.encrypted) {
    return `_It's encrypted and this account's key isn't saved, so the text can't be read here: ${where}. The sequence is stopped._`;
  }
  return `_${payload.attachment ? "A photo or file" : "No text"}: ${where}. The sequence is stopped._`;
};

/** A note for an event a person should know about, or undefined when a draft post already covers it. */
const noteFor = async (
  deps: Deps,
  e: { id: number; payload: Record<string, unknown>; type: string },
  person: {
    company: string | null;
    fullName: string;
    slug: string | null;
    xHandle: string | null;
  }
): Promise<string | undefined> => {
  const at = leadName(person.fullName, person.slug, person.company);
  const p = e.payload;
  const text = typeof p.text === "string" ? quote(p.text.slice(0, 1500)) : "";
  const sort = p.sort as
    | { type?: string; summary?: string; unsubscribe?: boolean }
    | undefined;
  switch (e.type) {
    case "x.history":
      return `Left ${at} out of the X sequence: there is already a DM conversation with them on X (last message ${String(p.last ?? "").slice(0, 10)}). Write to them yourself if it fits.`;
    case "x.reply":
      return await chatReplyNote(deps, e.id, {
        answered: p.answered === true,
        at,
        late: p.late === true,
        onCardOf: typeof p.with === "number" ? p.with : undefined,
        sort,
        text: text || unreadableX(p, person.xHandle),
        where: "X",
      });
    case "linkedin.history":
      return `Left ${at} out of the sequence: there is already a conversation with them on LinkedIn (last message ${String(p.last ?? "").slice(0, 10)}). Write to them yourself if it fits.`;
    case "reply.out_of_office":
      return `${at} is away. Their next step moved to ${String(p.until ?? "").slice(0, 10)}.`;
    case "reply.redirect": {
      const to = p.to as {
        name?: string | null;
        title?: string | null;
        email?: string | null;
        linkedin?: string | null;
      } | null;
      const target = to
        ? [to.name, to.title, to.email, to.linkedin].filter(Boolean).join(", ")
        : "someone they didn't name";
      return `${at} pointed to ${target}. Add them as a lead if they fit.`;
    }
    case "email.reply":
      return `${at} replied by email${sort?.type ? ` (${sort.type.replaceAll("_", " ")})` : ""}:\n${text}\nAnswer in Instantly; the sequence is stopped.`;
    case "message.reply":
      return await chatReplyNote(deps, e.id, {
        answered: p.answered === true,
        at,
        late: p.late === true,
        onCardOf: typeof p.with === "number" ? p.with : undefined,
        sort,
        text,
        where: "LinkedIn",
      });
    default:
      return;
  }
};

/** The sender of a person's newest enrollment, whose channel their notes go to. */
const latestSender = async (
  deps: Deps,
  personId: number | null
): Promise<SenderRow | undefined> => {
  if (personId === null) {
    return;
  }
  const [row] = await deps.db
    .select({ sender: senderTable })
    .from(enrollmentTable)
    .innerJoin(senderTable, eq(senderTable.id, enrollmentTable.senderId))
    .where(eq(enrollmentTable.personId, personId))
    .orderBy(desc(enrollmentTable.id))
    .limit(1);
  return row?.sender;
};

/** Posts notes for replies and other events a person should see, once each. */
const postNotes = async (
  deps: Deps,
  lane: ReviewLane,
  report: ReviewReport
): Promise<void> => {
  const events = await deps.db
    .select({
      company: companyTable.name,
      fullName: personTable.fullName,
      id: eventTable.id,
      payload: eventTable.payload,
      personId: eventTable.personId,
      processedAt: eventTable.processedAt,
      slug: personTable.linkedinSlug,
      type: eventTable.type,
      xHandle: personTable.xHandle,
    })
    .from(eventTable)
    .innerJoin(personTable, eq(personTable.id, eventTable.personId))
    .leftJoin(companyTable, eq(companyTable.id, personTable.companyId))
    .where(
      and(
        inArray(eventTable.type, NOTE_TYPES),
        sql`NOT (${eventTable.payload} ? 'noted')`,
        sql`(${eventTable.type} NOT IN ('email.reply', 'message.reply', 'x.reply') OR ${eventTable.processedAt} IS NOT NULL)`,
        sql`coalesce(${eventTable.payload} ->> 'draft', '') <> 'wait'`
      )
    )
    .orderBy(asc(eventTable.id))
    .limit(50);
  await inSeries(events, async (e) => {
    const onCall = (CALL_EVENTS as readonly string[]).includes(e.type);
    const call = onCall
      ? await callNote(deps, e, leadName(e.fullName, e.slug, e.company))
      : undefined;
    const note = onCall ? call?.text : await noteFor(deps, e, e);
    if (note) {
      const sender = call?.owner ?? (await latestSender(deps, e.personId));
      await lane.slack.post(
        channelFor(lane, sender),
        `*${sender ? networkOf(sender) : "LinkedIn"} · ${onCall ? "call" : "note"}* ${note}`
      );
      report.notes += 1;
    }
    await deps.db
      .update(eventTable)
      .set({ payload: sql`${eventTable.payload} || '{"noted": true}'::jsonb` })
      .where(eq(eventTable.id, e.id));
  });
};

/** Comment cards go out once a day per channel, from this hour in the sender's time zone. */
const CARD_HOUR = 9;
/** After this hour the day's cards go up even while profile reads are still running. */
const CARD_LATEST_HOUR = 12;
/** At most this many comment cards per channel per day. */
export const CARDS_PER_DAY = 10;

const localDay = (at: Date, timeZone: string): string =>
  new Intl.DateTimeFormat("en-CA", {
    day: "2-digit",
    month: "2-digit",
    timeZone,
    year: "numeric",
  }).format(at);

const localHour = (at: Date, timeZone: string): number =>
  Number(
    new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      hourCycle: "h23",
      timeZone,
    }).format(at)
  );

/**
 * Posts the day's "X · comment by hand" cards: planned public replies become suggestions in the
 * sender's channel (who, their post, why it's worth a comment, one angle), and a person writes the
 * comment from their own account. Once a day per channel from 09:00 in the sender's zone, at most
 * {@link CARDS_PER_DAY}. Each card ends its touch without an X call, and the enrollment ends the way
 * it did after a public reply.
 */
const postCommentCards = async (
  deps: Deps,
  lane: ReviewLane,
  report: ReviewReport
): Promise<void> => {
  const at = deps.now();
  const due = await deps.db
    .select({ sender: senderTable, touch: touchTable })
    .from(touchTable)
    .innerJoin(senderTable, eq(senderTable.id, touchTable.senderId))
    .where(
      and(
        eq(touchTable.kind, "x_reply"),
        eq(touchTable.state, "planned"),
        isNotNull(touchTable.body)
      )
    )
    .orderBy(asc(touchTable.id));
  const byChannel = new Map<string, typeof due>();
  for (const row of due) {
    const channel = channelFor(lane, row.sender);
    byChannel.set(channel, [...(byChannel.get(channel) ?? []), row]);
  }
  await inSeries([...byChannel.entries()], async ([channel, rows]) => {
    const timeZone = rows[0]?.sender.timezone || "America/New_York";
    const hour = localHour(at, timeZone);
    if (hour < CARD_HOUR) {
      return;
    }
    // One batch a day: wait for the profile reads still running, until noon at the latest.
    if (hour < CARD_LATEST_HOUR) {
      const senders = [...new Set(rows.map((r) => r.sender.id))];
      const [reading] = await deps.db
        .select({ id: touchTable.id })
        .from(touchTable)
        .where(
          and(
            inArray(touchTable.senderId, senders),
            eq(touchTable.kind, "resolve"),
            inArray(touchTable.state, ["planned", "approved", "claimed"])
          )
        )
        .limit(1);
      if (reading) {
        return;
      }
    }
    const today = localDay(at, timeZone);
    const recent = await deps.db
      .select({ createdAt: reviewTable.createdAt })
      .from(reviewTable)
      .innerJoin(
        touchTable,
        sql`${reviewTable.touchIds} @> to_jsonb(${touchTable.id})`
      )
      .where(
        and(
          eq(reviewTable.channel, channel),
          eq(touchTable.kind, "x_reply"),
          sql`${reviewTable.createdAt} >= ${addDays(at, -2).toISOString()}::timestamptz`
        )
      );
    if (recent.some((r) => localDay(r.createdAt, timeZone) === today)) {
      return;
    }
    await inSeries(rows.slice(0, CARDS_PER_DAY), async ({ touch }) => {
      await createPost(deps, lane, "touch", [touch.id], { state: "reported" });
      await deps.db
        .update(touchTable)
        .set({
          doneAt: at,
          error: "comment by hand: card posted in Slack",
          state: "skipped",
        })
        .where(
          and(eq(touchTable.id, touch.id), eq(touchTable.state, "planned"))
        );
      await deps.db
        .update(enrollmentTable)
        .set({
          state: "post_replied",
          stepDueAt: addDays(at, 7),
          updatedAt: at,
        })
        .where(eq(enrollmentTable.id, touch.enrollmentId));
      report.posted += 1;
    });
  });
};

/**
 * One pass of the Slack lane: post new drafts, read the answers, report what was sent, and post notes.
 *
 * @remarks
 * Each step catches its own errors, so a Slack outage never stops the engine from sending what was
 * already approved.
 *
 * @param deps - Engine dependencies; does nothing without `review`.
 * @returns What happened.
 */
export const reviewStep = async (deps: Deps): Promise<ReviewReport> => {
  const report = emptyReviewReport();
  const lane = deps.review;
  if (!lane) {
    return report;
  }
  if (!lane.approvers.size) {
    report.errors.push("no Slack approvers are set (OUTBOUND_SLACK_APPROVERS)");
  }
  const steps: [string, () => Promise<void>][] = [
    ["read", () => readAnswers(deps, lane, report)],
    ["post", () => postPending(deps, lane, report)],
    ["cards", () => postCommentCards(deps, lane, report)],
    ["notes", () => postNotes(deps, lane, report)],
    ["report", () => reportOutcomes(deps, lane, report)],
  ];
  await inSeries(steps, async ([name, step]) => {
    try {
      await step();
    } catch (error) {
      const message = `${name}: ${(error as Error).message}`;
      report.errors.push(message);
      deps.log(`slack review ${message}`);
    }
  });
  return report;
};

/** What one mirror pass did. */
export interface MirrorReport {
  errors: string[];
  posted: number;
}

/** The line under a message that went out without a person approving it first. */
const mirrorStatus = (t: TouchRow): string =>
  t.state === "sent"
    ? "→ sent on its own (no approval needed for this kind). To change how the next ones read, reply in this thread and mention the review bot."
    : `→ ${outcome(t)}`;

/**
 * Posts every message that went out under the sender's `auto_approve` and has no post yet, so the
 * channel shows what was sent. Invites without a note are posted together, one post per sender.
 *
 * @remarks
 * Runs after the sends in a tick. A post that fails is tried again next tick and never holds a send.
 *
 * @param deps - Engine dependencies; does nothing without `review`.
 * @returns How many posts went up, and any errors.
 */
export const mirrorStep = async (deps: Deps): Promise<MirrorReport> => {
  const report: MirrorReport = { errors: [], posted: 0 };
  const lane = deps.review;
  if (!lane) {
    return report;
  }
  try {
    const sent = await deps.db
      .select()
      .from(touchTable)
      .where(
        and(
          eq(touchTable.approvedBy, AUTO_BY_SENDER),
          inArray(touchTable.state, ["sent", "unknown", "failed"]),
          inArray(touchTable.kind, [...REVIEWED_KINDS]),
          sql`NOT EXISTS (SELECT 1 FROM outbound_review r WHERE r.touch_ids @> to_jsonb(${touchTable.id}))`
        )
      )
      .orderBy(asc(touchTable.id));
    const bare = sent.filter((t) => t.kind === "invite" && !t.body);
    const single = sent.filter((t) => !(t.kind === "invite" && !t.body));
    const bySender = new Map<string, number[]>();
    for (const t of bare) {
      bySender.set(t.senderId, [...(bySender.get(t.senderId) ?? []), t.id]);
    }
    await inSeries([...bySender.values()], async (ids) => {
      await createPost(deps, lane, "batch", ids, {
        state: "reported",
        status: "Sent on their own.",
      });
      report.posted += 1;
    });
    await inSeries(single, async (t) => {
      await createPost(deps, lane, "touch", [t.id], {
        state: "reported",
        status: mirrorStatus(t),
      });
      report.posted += 1;
    });
  } catch (error) {
    const message = `mirror: ${(error as Error).message}`;
    report.errors.push(message);
    deps.log(`slack ${message}`);
  }
  return report;
};

/**
 * Rewrites the posts of these touches with their current text: open ones stay open for a ✅, and ones
 * approved but not sent yet say so.
 *
 * @param deps - Engine dependencies with a review lane.
 * @param touchIds - Touches whose text changed.
 * @returns How many posts were rewritten.
 */
export const refreshPosts = async (
  deps: Deps,
  touchIds: readonly number[]
): Promise<number> => {
  const lane = deps.review;
  if (!(lane && touchIds.length)) {
    return 0;
  }
  const wanted = new Set(touchIds);
  const rows = await deps.db
    .select()
    .from(reviewTable)
    .where(inArray(reviewTable.state, ["open", "decided"]))
    .orderBy(asc(reviewTable.id));
  const covered = rows.filter(
    (r) => r.ts && r.touchIds.some((id) => wanted.has(id))
  );
  let rewritten = 0;
  await inSeries(covered, async (review) => {
    if (review.state === "decided") {
      rewritten += (await showDecided(deps, lane, review)) ? 1 : 0;
      return;
    }
    await lane.slack.update(
      review.channel,
      review.ts ?? "",
      await render(deps, review)
    );
    rewritten += 1;
  });
  return rewritten;
};

/**
 * Closes the open draft posts for touches that no longer wait for a person (after a redraft), by
 * rewriting each post with its current text and a note, then dropping its review row so the sent
 * message gets its own post.
 *
 * @remarks
 * A post is closed only when every touch in it is in `touchIds`.
 *
 * @param deps - Engine dependencies; does nothing without `review`.
 * @param touchIds - The touches that were redrafted.
 * @param note - The line that replaces the "React ✅" footer.
 * @returns How many posts were closed.
 */
export const retirePosts = async (
  deps: Deps,
  touchIds: readonly number[],
  note: string
): Promise<number> => {
  const lane = deps.review;
  if (!(lane && touchIds.length)) {
    return 0;
  }
  const wanted = new Set(touchIds);
  const open = await deps.db
    .select()
    .from(reviewTable)
    .where(eq(reviewTable.state, "open"))
    .orderBy(asc(reviewTable.id));
  const covered = open.filter((r) => r.touchIds.every((id) => wanted.has(id)));
  await inSeries(covered, async (review) => {
    if (review.ts) {
      await lane.slack.update(
        review.channel,
        review.ts,
        await render(deps, review, note)
      );
    }
    await deps.db.delete(reviewTable).where(eq(reviewTable.id, review.id));
  });
  return covered.length;
};

/** Open posts per channel, for status. */
export const openReviews = async (deps: Pick<Deps, "db">): Promise<number> => {
  const [row] = await deps.db
    .select({ n: sql<number>`count(*)::int` })
    .from(reviewTable)
    .where(and(eq(reviewTable.state, "open"), isNotNull(reviewTable.ts)));
  return Number(row?.n ?? 0);
};
