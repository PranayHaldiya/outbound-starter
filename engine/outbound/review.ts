import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { leadZone } from "#engine/outbound/caps.js";
import {
  companyTable,
  enrollmentTable,
  ensureOutboundSchema,
  personTable,
  senderTable,
  type TouchKind,
  touchTable,
} from "#engine/outbound/db.js";
import type { Templates } from "#engine/outbound/templates.js";
import { inSeries } from "#engine/outbound/time.js";
import type { AgentDb } from "#lib/grants/config.js";

/**
 * The approval queue. Messages and invites wait in `planned` until a person approves them one by one
 * or a standing approval covers them when they are due; nothing in `planned` goes out otherwise.
 */

/** One touch waiting for approval, as plain data for a CLI, a tool or a Slack message. */
export interface PendingTouch {
  /** What a draft leaned on. */
  readonly basis: string | null;
  readonly body: string | null;
  /** `template`, `ai` or `human`. */
  readonly bodySource: string | null;
  readonly company: string | null;
  readonly dueAt: string;
  readonly fullName: string;
  readonly id: number;
  readonly kind: string;
  /** The zone the lead's send window is read in. */
  readonly leadTimezone: string;
  readonly senderId: string;
  readonly tier: string | null;
  readonly title: string | null;
}

/** Which touches to look at. */
export interface ReviewFilter {
  readonly kind?: string;
  readonly sender?: string;
}

/**
 * Touches waiting for approval, oldest first.
 *
 * @param db - The database.
 * @param filter - Kind and sender to narrow to.
 * @returns Plain objects.
 */
export const pending = async (
  db: AgentDb,
  filter: ReviewFilter = {}
): Promise<PendingTouch[]> => {
  await ensureOutboundSchema(db);
  const rows = await db
    .select({
      basis: touchTable.basis,
      body: touchTable.body,
      bodySource: touchTable.bodySource,
      company: companyTable.name,
      config: senderTable.config,
      dueAt: touchTable.dueAt,
      fullName: personTable.fullName,
      id: touchTable.id,
      kind: touchTable.kind,
      senderId: touchTable.senderId,
      tier: personTable.tier,
      timezone: personTable.timezone,
      title: personTable.title,
    })
    .from(touchTable)
    .innerJoin(enrollmentTable, eq(enrollmentTable.id, touchTable.enrollmentId))
    .innerJoin(personTable, eq(personTable.id, enrollmentTable.personId))
    .innerJoin(senderTable, eq(senderTable.id, touchTable.senderId))
    .leftJoin(companyTable, eq(companyTable.id, personTable.companyId))
    .where(
      and(
        eq(touchTable.state, "planned"),
        ...(filter.kind ? [eq(touchTable.kind, filter.kind as TouchKind)] : []),
        ...(filter.sender ? [eq(touchTable.senderId, filter.sender)] : [])
      )
    )
    .orderBy(asc(touchTable.id));
  return rows.map(({ config, dueAt, timezone, ...row }) => ({
    ...row,
    dueAt: dueAt.toISOString(),
    leadTimezone: leadZone({ timezone }, { config }),
  }));
};

/** Which touches to approve: ids, or a kind and sender with a limit. */
export interface ApproveSelection {
  readonly ids?: readonly number[];
  readonly kind?: string;
  readonly limit?: number;
  readonly sender?: string;
}

/**
 * Approves touches one by one.
 *
 * @remarks
 * A touch whose text came from the templates is refused while `templates/messages.json` still says
 * `"reviewed": false`. Drafts and edited text are approved as they are read.
 *
 * @param db - The database.
 * @param templates - The copy, for its `reviewed` flag.
 * @param select - What to approve.
 * @param at - The current time; a touch is due no earlier than this.
 * @param approver - Who approved, recorded on each touch and named in the audit when it is sent.
 * @returns The approved ids.
 */
export const approve = async (
  db: AgentDb,
  templates: Templates,
  select: ApproveSelection,
  at: Date,
  approver = "cli"
): Promise<number[]> => {
  let ids = [...(select.ids ?? [])];
  if (!ids.length) {
    ids = (await pending(db, { kind: select.kind, sender: select.sender }))
      .slice(0, select.limit ?? Number.POSITIVE_INFINITY)
      .map((t) => t.id);
  }
  if (!ids.length) {
    return [];
  }
  if (!templates.reviewed) {
    const fromTemplates = await db
      .select({ id: touchTable.id })
      .from(touchTable)
      .where(
        and(
          inArray(touchTable.id, ids),
          eq(touchTable.bodySource, "template"),
          sql`${touchTable.body} IS NOT NULL`
        )
      );
    if (fromTemplates.length) {
      throw new Error(
        `Touch ${fromTemplates.map((t) => `#${t.id}`).join(", ")} uses template text, and templates/messages.json still has "reviewed": false. Rewrite the draft copy and set it to true, edit the text, or turn on drafts.`
      );
    }
  }
  const rows = await db
    .update(touchTable)
    .set({
      approvedBy: approver,
      dueAt: sql`greatest(${touchTable.dueAt}, ${at.toISOString()}::timestamptz)`,
      state: "approved",
    })
    .where(and(inArray(touchTable.id, ids), eq(touchTable.state, "planned")))
    .returning({ id: touchTable.id });
  return rows.map((r) => r.id).sort((a, b) => a - b);
};

/** Kinds whose rejection skips only that message: the sequence carries on without it. */
const SOFT_REJECT: ReadonlySet<string> = new Set([
  "inmail_paid",
  "reply",
  "x_answer",
]);

/**
 * Skips touches. Rejecting an invite or a message ends that person's sequence; rejecting a paid
 * InMail leaves the invite to run its course, and rejecting a suggested answer leaves the reply for a
 * person to answer by hand.
 *
 * @returns How many were rejected.
 */
export const reject = async (
  db: AgentDb,
  ids: readonly number[],
  reason: string,
  at: Date
): Promise<number> => {
  let n = 0;
  await db.transaction(async (tx) => {
    await inSeries(ids, async (id) => {
      const [touch] = await tx
        .update(touchTable)
        .set({ doneAt: at, error: `rejected: ${reason}`, state: "skipped" })
        .where(
          and(
            eq(touchTable.id, id),
            inArray(touchTable.state, ["planned", "approved"])
          )
        )
        .returning({
          enrollmentId: touchTable.enrollmentId,
          kind: touchTable.kind,
        });
      if (touch && SOFT_REJECT.has(touch.kind)) {
        if (touch.kind === "inmail_paid") {
          await tx
            .update(enrollmentTable)
            .set({
              stepDueAt: sql`${enrollmentTable.invitedAt} + interval '21 days'`,
              updatedAt: at,
            })
            .where(eq(enrollmentTable.id, touch.enrollmentId));
        }
        n += 1;
      } else if (touch) {
        await tx
          .update(enrollmentTable)
          .set({
            state: "stopped",
            stopReason: `rejected: ${reason}`,
            updatedAt: at,
          })
          .where(eq(enrollmentTable.id, touch.enrollmentId));
        n += 1;
      }
    });
  });
  return n;
};

/**
 * Changes a message before it goes out. The new text counts as written by a person.
 *
 * @returns False when no planned or approved touch has that id.
 */
export const editBody = async (
  db: AgentDb,
  id: number,
  body: string
): Promise<boolean> => {
  const rows = await db
    .update(touchTable)
    .set({ body, bodySource: "human" })
    .where(
      and(
        eq(touchTable.id, id),
        inArray(touchTable.state, ["planned", "approved"])
      )
    )
    .returning({ id: touchTable.id });
  return rows.length === 1;
};
