import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { COMPANY } from "#engine/outbound/company.js";
import { DraftDeclined, draftKindFor } from "#engine/outbound/copy/draft.js";
import { inSenderCase, writerId } from "#engine/outbound/copy/voices.js";
import {
  type BodySource,
  type EnrollmentRow,
  enrollmentTable,
  getCompany,
  getPerson,
  getSender,
  type PersonRow,
  type PremiumFeatures,
  type SenderRow,
  senderTable,
  type TouchKind,
  touchTable,
} from "#engine/outbound/db.js";
import { AUTO, AUTO_BY_SENDER } from "#engine/outbound/engine/approval.js";
import { AUTO_APPROVED, type Deps } from "#engine/outbound/engine/deps.js";
import { saveResearch } from "#engine/outbound/research.js";
import { segmentOf } from "#engine/outbound/route.js";
import {
  firstTouchFor,
  noteLimit,
  render,
} from "#engine/outbound/templates.js";
import { addDays, inSeries } from "#engine/outbound/time.js";

/**
 * Turns each enrollment's state into its next touch. A touch is planned once per (enrollment, kind):
 * the idempotency key makes re-planning a no-op, so a failed or unknown send is never replaced by a
 * fresh one automatically.
 */

const NEXT_KIND: Record<string, Record<string, TouchKind | "done">> = {
  email: {
    queued: "email_add",
  },
  linkedin: {
    connected: "dm1",
    dm1_sent: "dm2",
    dm2_sent: "done",
    queued: "resolve",
  },
  /**
   * X (11-26): read the profile, then a DM when their DMs are open, else one public reply on a recent
   * post. A follow-up DM four days after the first; the public reply gets none.
   */
  x: {
    dm1_sent: "x_dm2",
    dm2_sent: "done",
    post_replied: "done",
    queued: "resolve",
  },
};

/** An invite nobody accepted is withdrawn after this many days. */
export const INVITE_EXPIRY_DAYS = 21;

/** Premium features with their defaults filled in, all off for a sender without Premium. */
export interface ResolvedPremium {
  readonly inmailReserve: number;
  readonly noteTiers: readonly string[];
  readonly openProfileInmail: boolean;
  readonly paidInmailAfterDays: number;
  readonly paidInmailTiers: readonly string[];
}

/**
 * A sender's Premium features.
 *
 * @param sender - The sender.
 * @returns The features, each off unless the account has Premium.
 */
export const premiumOf = (
  sender: Pick<SenderRow, "config" | "premium">
): ResolvedPremium => {
  const f: PremiumFeatures = sender.config.premium_features ?? {};
  const on = sender.premium;
  return {
    inmailReserve: f.inmail_reserve ?? 3,
    noteTiers: on ? (f.note_tiers ?? ["A"]) : [],
    openProfileInmail: on && (f.open_profile_inmail ?? true),
    paidInmailAfterDays: f.paid_inmail_after_days ?? 10,
    paidInmailTiers: on ? (f.paid_inmail_tiers ?? ["A"]) : [],
  };
};

/** Whether a resolved lead gets a free InMail instead of an invite. */
const openProfileRoute = (e: EnrollmentRow, sender: SenderRow): boolean =>
  premiumOf(sender).openProfileInmail &&
  e.profile?.openProfile === true &&
  e.profile.canInmail === true;

/**
 * When an invited lead's next step is due: the paid InMail when they qualify for one, else the
 * withdrawal.
 *
 * @param e - The enrollment, invited at `invitedAt`.
 * @param sender - Its sender.
 * @param tier - The lead's tier.
 * @returns The time the planner should look at it again.
 */
export const invitedStepDue = (
  e: Pick<EnrollmentRow, "inmailAt" | "invitedAt" | "profile">,
  sender: SenderRow,
  tier: string | null,
  invitedAt: Date
): Date => {
  const p = premiumOf(sender);
  const paid =
    !e.inmailAt &&
    e.profile?.canInmail === true &&
    tier !== null &&
    p.paidInmailTiers.includes(tier);
  return addDays(invitedAt, paid ? p.paidInmailAfterDays : INVITE_EXPIRY_DAYS);
};

const PLANNABLE = [
  "queued",
  "resolved",
  "invited",
  "connected",
  "dm1_sent",
  "dm2_sent",
  "post_replied",
];

export interface PlanReport {
  finished: number;
  planned: number;
}

const nextKind = (
  e: EnrollmentRow,
  sender: SenderRow,
  person: PersonRow,
  at: Date
): TouchKind | "done" | undefined => {
  if (e.channel === "linkedin" && e.state === "resolved") {
    return openProfileRoute(e, sender) ? "inmail" : "invite";
  }
  if (e.channel === "x" && e.state === "resolved") {
    return e.profile?.xRoute === "reply" ? "x_reply" : "x_dm1";
  }
  // A lead whose first message was an InMail and who is not a connection: LinkedIn takes no second
  // message in that thread until they answer, so the follow-up is a connection request. Once they
  // accept, sync sets `connectedAt` and the follow-up message is planned as usual.
  if (
    e.channel === "linkedin" &&
    e.state === "dm1_sent" &&
    e.inmailAt &&
    !e.connectedAt
  ) {
    return e.invitedAt ? undefined : "invite";
  }
  if (e.state !== "invited") {
    return NEXT_KIND[e.channel]?.[e.state];
  }
  if (!e.invitedAt) {
    return;
  }
  if (addDays(e.invitedAt, INVITE_EXPIRY_DAYS) <= at) {
    return "withdraw";
  }
  const paidDue = invitedStepDue(e, sender, person.tier, e.invitedAt);
  return !e.inmailAt &&
    paidDue < addDays(e.invitedAt, INVITE_EXPIRY_DAYS) &&
    paidDue <= at
    ? "inmail_paid"
    : undefined;
};

/** A touch's text, where it came from, and what a draft leaned on. */
interface Body {
  readonly basis: string | null;
  readonly body: string | null;
  readonly source: BodySource | null;
}

const NO_BODY: Body = { basis: null, body: null, source: null };

/** Kinds that carry a message. */
const WRITTEN: ReadonlySet<TouchKind> = new Set([
  "invite",
  "inmail",
  "inmail_paid",
  "dm1",
  "dm2",
  "x_dm1",
  "x_dm2",
  "x_reply",
]);

/** Kinds whose text is always drafted: X has no templates. */
const DRAFT_ONLY: ReadonlySet<TouchKind> = new Set([
  "x_dm1",
  "x_dm2",
  "x_reply",
]);

const templateBody = (
  deps: Deps,
  e: EnrollmentRow,
  kind: TouchKind,
  ctx: {
    company: Awaited<ReturnType<typeof getCompany>>;
    person: PersonRow;
    sender: SenderRow;
  }
): string | null => {
  const { company, person, sender } = ctx;
  if (kind === "invite") {
    return deps.templates.invite_note
      ? render(deps.templates.invite_note, person, company, sender).slice(
          0,
          noteLimit(sender)
        )
      : null;
  }
  if (kind === "inmail" || kind === "inmail_paid") {
    const t =
      deps.templates.inmail ??
      deps.templates.dm1_existing ??
      deps.templates.dm1;
    return render(t, person, company, sender);
  }
  const template =
    kind === "dm1" && !e.invitedAt
      ? (deps.templates.dm1_existing ?? deps.templates.dm1)
      : deps.templates[kind === "dm2" ? "dm2" : "dm1"];
  return render(template, person, company, sender);
};

/**
 * The person with a research note, researching them first when a researcher is set and they have
 * none. A failed research is logged and the draft goes ahead on the CSV row.
 */
const researchFirst = async (
  deps: Deps,
  person: PersonRow,
  company: Awaited<ReturnType<typeof getCompany>>
): Promise<PersonRow> => {
  if (person.research || !deps.researcher || !deps.drafter) {
    return person;
  }
  try {
    const { cost, note } = await deps.researcher.research({ company, person });
    await saveResearch(deps.db, person.id, note);
    deps.log(
      `researched ${person.fullName} ($${cost.dollars.toFixed(3)}, ${cost.searches} searches)`
    );
    return { ...person, research: note };
  } catch (error) {
    deps.log(
      `could not research ${person.fullName}; drafting from the lead row: ${(error as Error).message}`
    );
    return person;
  }
};

/** What the sender already sent this person, oldest first, for a follow-up to build on. */
const sentText = async (
  deps: Deps,
  enrollmentId: number
): Promise<{ fromThem: boolean; text: string }[]> => {
  const rows = await deps.db
    .select({ body: touchTable.body })
    .from(touchTable)
    .where(
      and(
        eq(touchTable.enrollmentId, enrollmentId),
        eq(touchTable.state, "sent"),
        inArray(touchTable.kind, [
          "invite",
          "dm1",
          "inmail",
          "inmail_paid",
          "x_dm1",
        ])
      )
    )
    .orderBy(touchTable.id);
  return rows
    .filter((r) => r.body)
    .map((r) => ({ fromThem: false, text: r.body ?? "" }));
};

const TITLES: ReadonlySet<string> = new Set([
  "dr",
  "mr",
  "mrs",
  "ms",
  "mx",
  "prof",
  "sir",
]);
const PLAIN_WORD = /^\p{L}[\p{L}'-]*$/u;
const WHITESPACE = /\s+/;
const TRAILING_DOT = /[.,]$/;
const SPACE_BEFORE_COMMA = / ,/g;
const SPACE_BEFORE_BANG = / !/g;

/**
 * The name a fixed message greets: the first plain word of the first name, else of the full name,
 * skipping titles, so "Dr Jane Doe" is "Jane" and an X display name like "druxamb•base•eth" is none.
 *
 * @param person - The lead.
 * @returns The name, or "" when there is no plain one.
 */
export const greetingName = (
  person: Pick<PersonRow, "firstName" | "fullName">
): string => {
  const words = [person.firstName ?? "", person.fullName]
    .join(" ")
    .split(WHITESPACE)
    .map((w) => w.replace(TRAILING_DOT, ""));
  return (
    words.find((w) => PLAIN_WORD.test(w) && !TITLES.has(w.toLowerCase())) ?? ""
  );
};

const DASH = /[\u2013\u2014]/;

/**
 * Whether Claude's rewording of a fixed first message is still safe to send: the same name, a question
 * when the copy asked one, nothing added (no link, product or dash), one line, inside the limit.
 *
 * @param text - The rewording.
 * @param name - The name the copy greets, or "".
 * @param limit - The most characters it may have.
 * @returns True when it may go out instead of the copy.
 */
export const keepsFixedCopy = (
  text: string,
  name: string,
  limit: number
): boolean =>
  text.length > 0 &&
  text.length <= limit &&
  !text.includes("\n") &&
  text.includes("?") &&
  !NOT_BASIC.test(text) &&
  !DASH.test(text) &&
  (!name || text.toLowerCase().includes(name.toLowerCase()));

/**
 * Moves an enrollment on without planning when its next touch shouldn't go yet: a follow-up before the
 * segment's wait is up, or a first DM after a note that was the fixed copy (it already asked).
 *
 * @returns True when nothing should be planned this tick.
 */
const waitsInstead = async (
  deps: Deps,
  e: EnrollmentRow,
  kind: TouchKind,
  person: PersonRow,
  at: Date
): Promise<boolean> => {
  if (kind === "dm2" || kind === "x_dm2") {
    const followUpAt = await followUpDue(deps, e, person);
    if (followUpAt && followUpAt > at) {
      await deps.db
        .update(enrollmentTable)
        .set({ stepDueAt: followUpAt, updatedAt: at })
        .where(eq(enrollmentTable.id, e.id));
      return true;
    }
  }
  if (kind === "dm1" && (await invitedWithFixedNote(deps, e.id))) {
    await deps.db
      .update(enrollmentTable)
      .set({
        state: "dm1_sent",
        stepDueAt: addDays(e.connectedAt ?? at, 4),
        updatedAt: at,
      })
      .where(eq(enrollmentTable.id, e.id));
    return true;
  }
  return false;
};

/** Kinds that count as a first message for the follow-up wait. */
const OPENERS: TouchKind[] = [
  "invite",
  "inmail",
  "inmail_paid",
  "dm1",
  "x_dm1",
];

/**
 * When a segment with its own follow-up wait (`follow_up_days`, 11-30: the team wants a week) may get its
 * follow-up: that many days after the last first message or the accept, whichever came later.
 *
 * @returns The time, or undefined when the segment keeps the engine's own timing.
 */
const followUpDue = async (
  deps: Deps,
  e: EnrollmentRow,
  person: PersonRow
): Promise<Date | undefined> => {
  const days = firstTouchFor(segmentOf(person.data))?.follow_up_days;
  if (!days) {
    return;
  }
  const [last] = await deps.db
    .select({ at: sql<string | null>`max(${touchTable.doneAt})` })
    .from(touchTable)
    .where(
      and(
        eq(touchTable.enrollmentId, e.id),
        eq(touchTable.state, "sent"),
        inArray(touchTable.kind, OPENERS)
      )
    );
  const times = [last?.at ? new Date(last.at) : null, e.connectedAt].filter(
    (d): d is Date => d instanceof Date && !Number.isNaN(d.getTime())
  );
  if (!times.length) {
    return;
  }
  return addDays(new Date(Math.max(...times.map((d) => d.getTime()))), days);
};

/** First messages a segment's fixed copy can replace. */
const FIXED_KINDS: ReadonlySet<TouchKind> = new Set([
  "invite",
  "inmail",
  "inmail_paid",
  "dm1",
  "x_dm1",
]);

/** The invite this enrollment sent, if any: its note and where the note came from. */
const sentInvite = async (
  deps: Deps,
  enrollmentId: number
): Promise<{ body: string | null; source: BodySource | null } | undefined> => {
  const [row] = await deps.db
    .select({ body: touchTable.body, source: touchTable.bodySource })
    .from(touchTable)
    .where(
      and(
        eq(touchTable.enrollmentId, enrollmentId),
        eq(touchTable.kind, "invite"),
        eq(touchTable.state, "sent")
      )
    )
    .limit(1);
  return row;
};

/**
 * Whether an enrollment's sent invite carried the segment's fixed first message, which already asks
 * what a first DM would.
 *
 * @param deps - Engine dependencies.
 * @param enrollmentId - The enrollment.
 * @returns True when the note was the fixed copy.
 */
export const invitedWithFixedNote = async (
  deps: Deps,
  enrollmentId: number
): Promise<boolean> =>
  (await sentInvite(deps, enrollmentId))?.source === "fixed";

/**
 * The segment's fixed first message for this touch, or null when it is drafted as usual.
 *
 * @remarks
 * A first DM after an accepted invite gets `first` when the invite went without a note (they have read
 * nothing yet) and `after_note` when the note was older copy. An invite note longer than the sender's
 * limit falls back to the drafter rather than being cut.
 */
const fixedBody = async (
  deps: Deps,
  e: EnrollmentRow,
  kind: TouchKind,
  ctx: {
    company: Awaited<ReturnType<typeof getCompany>>;
    person: PersonRow;
    sender: SenderRow;
  }
): Promise<Body | null> => {
  const copy = firstTouchFor(segmentOf(ctx.person.data));
  if (!(copy && FIXED_KINDS.has(kind))) {
    return null;
  }
  let template = copy.first;
  if (kind === "dm1" && e.invitedAt) {
    const invite = await sentInvite(deps, e.id);
    if (invite?.body && invite.source !== "fixed") {
      template = copy.after_note;
    }
  }
  const name = greetingName(ctx.person);
  const text = render(
    template,
    { ...ctx.person, firstName: name },
    ctx.company,
    ctx.sender
  )
    .replace(SPACE_BEFORE_COMMA, ",")
    .replace(SPACE_BEFORE_BANG, "!");
  const limit = kind === "invite" ? noteLimit(ctx.sender) : 260;
  if (kind === "invite" && text.length > limit) {
    return null;
  }
  const writer = writerId(ctx.sender);
  if (copy.vary && deps.drafter?.vary) {
    try {
      const varied = inSenderCase(
        writer,
        await deps.drafter.vary({ base: text, limit, name })
      );
      if (keepsFixedCopy(varied, name, limit)) {
        return {
          basis:
            "Claude's light rewording of the segment's fixed first message (templates/first-touch.json).",
          body: varied,
          source: "fixed",
        };
      }
      deps.log(
        `kept the fixed copy for ${ctx.person.fullName}: the rewording changed it too much`
      );
    } catch (error) {
      deps.log(
        `kept the fixed copy for ${ctx.person.fullName}: rewording failed (${(error as Error).message})`
      );
    }
  }
  return {
    basis:
      "The segment's fixed first message, sent as written (templates/first-touch.json).",
    body: inSenderCase(writer, text),
    source: "fixed",
  };
};

/**
 * The text for a touch: a per-lead draft when a drafter is set, else the template. An invite carries
 * a note only for the sender's note tiers (or when the templates give every invite one).
 *
 * @throws When the drafter fails, so the touch is planned on a later tick instead of with worse text.
 */
const bodyFor = async (
  deps: Deps,
  e: EnrollmentRow,
  kind: TouchKind,
  sender: SenderRow,
  person: PersonRow
): Promise<Body> => {
  if (!WRITTEN.has(kind)) {
    return NO_BODY;
  }
  const company = await getCompany(deps.db, person.companyId);
  const noted =
    kind !== "invite" ||
    (person.tier !== null && premiumOf(sender).noteTiers.includes(person.tier));
  if (noted) {
    const fixed = await fixedBody(deps, e, kind, { company, person, sender });
    if (fixed) {
      return fixed;
    }
  }
  const researched = await researchFirst(deps, person, company);
  if (DRAFT_ONLY.has(kind) && !deps.drafter) {
    throw new Error(`${kind} needs a drafter: X messages have no template`);
  }
  if (deps.drafter && noted) {
    // A follow-up reads what went before it: the first message, or the InMail an invite follows up.
    const earlier =
      kind === "dm2" || kind === "x_dm2" || (kind === "invite" && e.inmailAt)
        ? await sentText(deps, e.id)
        : undefined;
    const draft = await deps.drafter.draft({
      company,
      kind: draftKindFor(
        kind as
          | "invite"
          | "dm1"
          | "dm2"
          | "inmail"
          | "inmail_paid"
          | "x_dm1"
          | "x_dm2"
          | "x_reply",
        !(e.invitedAt || e.inmailAt)
      ),
      person: researched,
      profile: e.profile,
      sender,
      thread: earlier,
    });
    return { basis: draft.basis, body: draft.body, source: "ai" };
  }
  if (kind === "invite" && !deps.templates.invite_note) {
    return NO_BODY;
  }
  const text = templateBody(deps, e, kind, { company, person, sender });
  const body = text ? inSenderCase(writerId(sender), text) : text;
  return { basis: null, body, source: body ? "template" : null };
};

/**
 * Kinds a sender may let through for one segment, written `segment:kind` in `auto_approve`. InMails,
 * free (Open Profile) or paid, carry the same first message as a DM (12-01, the team: no approval for
 * either); the paid one still keeps the sender's credit reserve (`inmail_reserve`).
 */
const SEGMENT_AUTO_KINDS: ReadonlySet<string> = new Set([
  "invite",
  "inmail",
  "inmail_paid",
  "dm1",
  "dm1_existing",
  "x_dm1",
]);

const ESCAPE = /[.*+?^${}()|[\]\\]/g;

/**
 * Links, domains, your company's name and its codes: none of these belong in a first message that
 * skips review.
 */
const NOT_BASIC = new RegExp(
  [
    "https?:",
    "www\\.",
    "\\b[a-z0-9-]+\\.(?:dev|com|io|ai|co|app|so)\\b",
    COMPANY.name.replace(ESCAPE, "\\$&"),
    ...(COMPANY.keep_case ?? []).map((w) => w.replace(ESCAPE, "\\$&")),
  ].join("|"),
  "i"
);

/**
 * Whether a drafted first touch keeps the team's plain format (11-26: "if it's of that basic format, i
 * don't need to approve it"): short, one or two lines, no link, no product, no code. An invite with no
 * note says nothing, so it passes too.
 *
 * @param kind - The touch kind.
 * @param body - The drafted text.
 * @returns True when it may skip the review queue.
 */
export const isBasicFirstTouch = (
  kind: string,
  body: string | null
): boolean => {
  const text = body?.trim() ?? "";
  if (kind === "invite" && !text) {
    return true;
  }
  if (!text || NOT_BASIC.test(text) || text.split("\n").length > 2) {
    return false;
  }
  return text.length <= (kind === "invite" ? 200 : 260);
};

/**
 * Whether a first touch may skip review under the sender's `segment:kind` approval: the fixed copy, or
 * a draft in the plain format (the team, 11-26). From 12-06 to 12-10 drafts waited for a ✅ instead, and
 * nobody approved them for three days, so the per-person openers went back to the plain-format rule.
 */
const segmentAutoFits = (
  kind: TouchKind,
  text: Pick<Body, "body" | "source">
): boolean => isBasicFirstTouch(kind, text.body);

const approvalFor = async (
  deps: Deps,
  e: EnrollmentRow,
  kind: TouchKind,
  segment: string | undefined,
  text: Pick<Body, "body" | "source">
): Promise<string | null> => {
  if (AUTO_APPROVED.has(kind)) {
    return AUTO;
  }
  const sender = await getSender(deps.db, e.senderId);
  const auto = sender?.config.auto_approve ?? [];
  if (auto.includes(kind)) {
    return AUTO_BY_SENDER;
  }
  return segment &&
    SEGMENT_AUTO_KINDS.has(kind) &&
    auto.includes(`${segment}:${kind}`) &&
    segmentAutoFits(kind, text)
    ? AUTO_BY_SENDER
    : null;
};

/**
 * Plans the next touch for every enrollment whose step is due.
 *
 * @remarks
 * DM 1 to someone who was already a connection (no invite went out) uses the `dm1_existing` copy,
 * because "thanks for connecting" would be wrong. Reads, stops and withdrawals are approved as they
 * are planned; everything that reaches someone waits in `planned`.
 *
 * @param deps - Engine dependencies.
 * @returns How many touches were planned and how many enrollments finished.
 */
export const planTouches = async (deps: Deps): Promise<PlanReport> => {
  const { db } = deps;
  const at = deps.now();
  const report: PlanReport = { finished: 0, planned: 0 };

  const due = await db
    .select({ e: enrollmentTable })
    .from(enrollmentTable)
    .innerJoin(senderTable, eq(senderTable.id, enrollmentTable.senderId))
    .where(
      and(
        eq(senderTable.enabled, true),
        or(
          isNull(enrollmentTable.stepDueAt),
          lte(enrollmentTable.stepDueAt, at)
        ),
        inArray(enrollmentTable.state, PLANNABLE),
        sql`NOT EXISTS (SELECT 1 FROM outbound_touch t WHERE t.enrollment_id = ${enrollmentTable.id}
            AND t.state IN ('planned', 'approved', 'claimed', 'unknown'))`
      )
    )
    .orderBy(enrollmentTable.id);

  await inSeries(due, async ({ e }) => {
    const sender = await getSender(db, e.senderId);
    const person = await getPerson(db, e.personId);
    if (!(sender && person)) {
      return;
    }
    const kind = nextKind(e, sender, person, at);
    if (!kind) {
      return;
    }
    if (kind === "done") {
      await db
        .update(enrollmentTable)
        .set({ state: "done", updatedAt: at })
        .where(eq(enrollmentTable.id, e.id));
      report.finished += 1;
      return;
    }
    if (await waitsInstead(deps, e, kind, person, at)) {
      return;
    }
    let text: Body;
    try {
      text = await bodyFor(deps, e, kind, sender, person);
    } catch (error) {
      if (error instanceof DraftDeclined) {
        // The drafter read their post and decided a public reply would be out of place.
        await db
          .update(enrollmentTable)
          .set({ state: "skipped", updatedAt: at })
          .where(eq(enrollmentTable.id, e.id));
        deps.log(`skipped ${person.fullName} on ${kind}: ${error.message}`);
        return;
      }
      deps.log(
        `could not draft ${kind} for ${person.fullName}; trying again next tick: ${(error as Error).message}`
      );
      return;
    }
    const approvedBy = await approvalFor(
      deps,
      e,
      kind,
      segmentOf(person.data),
      text
    );
    const rows = await db
      .insert(touchTable)
      .values({
        approvedBy,
        basis: text.basis,
        body: text.body,
        bodySource: text.source,
        createdAt: at,
        dueAt: at,
        enrollmentId: e.id,
        idemKey: `${e.id}:${kind}`,
        kind,
        senderId: e.senderId,
        state: approvedBy ? "approved" : "planned",
      })
      .onConflictDoNothing({ target: touchTable.idemKey })
      .returning({ id: touchTable.id });
    report.planned += rows.length;
  });
  return report;
};

/** What a redraft did. */
export interface RedraftReport {
  /** Touches redrafted, now approved under the sender's `auto_approve`. */
  approved: number[];
  /** Touches whose text failed to draft; they keep their old text and stay as they were. */
  failed: number[];
  /** Touches redrafted that still wait for a person. */
  waiting: number[];
}

/**
 * Writes every planned message of one sender again with the current brief and rules, and approves it
 * when the sender's `auto_approve` covers its kind.
 *
 * @remarks
 * Use it after the voice or the brief changed, so drafts written earlier don't go out in the old
 * voice. A touch keeps its id, kind and place in the queue. Text a person wrote (`human`) is left as
 * it is. A draft that fails keeps the old text and stays planned, so it never goes out unreviewed.
 * With `autoApproved`, it rewrites instead the touches the sender's `auto_approve` let through that
 * haven't gone out (11-30: openers queued in the old style when the copy changed), and leaves planned
 * ones, whose Slack posts show their text, alone. One that fails goes back to planned, so its old text
 * waits for a person instead of sending.
 *
 * @param deps - Engine dependencies (needs a drafter for per-lead text).
 * @param senderId - The sender whose planned messages to redraft.
 * @param opts - `autoApproved`: rewrite the auto-approved touches still waiting to send instead.
 * @returns Which touches were redrafted and how they now stand.
 */
export const redraftPlanned = async (
  deps: Deps,
  senderId: string,
  opts: { readonly autoApproved?: boolean } = {}
): Promise<RedraftReport> => {
  const report: RedraftReport = { approved: [], failed: [], waiting: [] };
  const planned = await deps.db
    .select({ e: enrollmentTable, t: touchTable })
    .from(touchTable)
    .innerJoin(enrollmentTable, eq(enrollmentTable.id, touchTable.enrollmentId))
    .where(
      and(
        eq(touchTable.senderId, senderId),
        opts.autoApproved
          ? and(
              eq(touchTable.state, "approved"),
              eq(touchTable.approvedBy, AUTO_BY_SENDER)
            )
          : eq(touchTable.state, "planned"),
        inArray(touchTable.kind, [...WRITTEN])
      )
    )
    .orderBy(touchTable.id);
  const sender = await getSender(deps.db, senderId);
  if (!sender) {
    return report;
  }
  await inSeries(planned, async ({ e, t }) => {
    if (t.bodySource === "human") {
      return;
    }
    const person = await getPerson(deps.db, e.personId);
    if (!person) {
      return;
    }
    let text: Body;
    try {
      text = await bodyFor(deps, e, t.kind, sender, person);
    } catch (error) {
      if (error instanceof DraftDeclined) {
        await deps.db
          .update(touchTable)
          .set({ error: error.message, state: "skipped" })
          .where(and(eq(touchTable.id, t.id), eq(touchTable.state, t.state)));
        await deps.db
          .update(enrollmentTable)
          .set({ state: "skipped", updatedAt: new Date() })
          .where(eq(enrollmentTable.id, e.id));
        deps.log(`skipped #${t.id} for ${person.fullName}: ${error.message}`);
        report.failed.push(t.id);
        return;
      }
      if (t.state === "approved") {
        await deps.db
          .update(touchTable)
          .set({ approvedBy: null, state: "planned" })
          .where(
            and(eq(touchTable.id, t.id), eq(touchTable.state, "approved"))
          );
      }
      deps.log(
        `could not redraft ${t.kind} #${t.id} for ${person.fullName}: ${(error as Error).message}`
      );
      report.failed.push(t.id);
      return;
    }
    const approvedBy = await approvalFor(
      deps,
      e,
      t.kind,
      segmentOf(person.data),
      text
    );
    await deps.db
      .update(touchTable)
      .set({
        approvedBy,
        basis: text.basis,
        body: text.body,
        bodySource: text.source,
        state: approvedBy ? "approved" : "planned",
      })
      .where(and(eq(touchTable.id, t.id), eq(touchTable.state, t.state)));
    (approvedBy ? report.approved : report.waiting).push(t.id);
  });
  return report;
};
