import { and, eq, inArray, ne, sql } from "drizzle-orm";
import {
  companyTable,
  type EnrollmentRow,
  enrollmentTable,
  personTable,
  touchTable,
} from "#engine/outbound/db.js";
import { AUTO } from "#engine/outbound/engine/approval.js";
import {
  type Deps,
  EMAIL_FINAL,
  LINKEDIN_FINAL,
  X_FINAL,
} from "#engine/outbound/engine/deps.js";
import { inSeries } from "#engine/outbound/time.js";
import type { AgentDb } from "#lib/grants/config.js";

export type StopReason =
  | "replied_linkedin"
  | "replied_email"
  | "replied_x"
  | "company_replied"
  | "company_meeting"
  | "meeting_booked"
  | "manual"
  | "suppressed";

interface Target {
  readonly id: number;
  readonly reason: StopReason;
}

/** What a lane's state becomes: `done` after a booking, so what they write later is still answered. */
const stoppedState = (
  e: Pick<EnrollmentRow, "channel">,
  own: boolean,
  stopped: { replied: boolean; reason: StopReason }
): string => {
  if (own && stopped.replied) {
    return "replied";
  }
  return own && stopped.reason === "meeting_booked" && e.channel !== "email"
    ? "done"
    : "stopped";
};

const stopEnrollment = async (
  tx: AgentDb,
  e: EnrollmentRow,
  own: boolean,
  target: Target,
  stopped: { replied: boolean; reason: StopReason; now: Date }
): Promise<void> => {
  const final = {
    email: EMAIL_FINAL,
    linkedin: LINKEDIN_FINAL,
    x: X_FINAL,
  }[e.channel];
  const { now } = stopped;
  // They answered a sequence that had run out, or ended because someone wrote by hand or they booked a
  // call: an answer may go.
  if (
    own &&
    stopped.reason === `replied_${e.channel}` &&
    ["done", "withdrawn"].includes(e.state)
  ) {
    await tx
      .update(enrollmentTable)
      .set({ state: "replied", stopReason: target.reason, updatedAt: now })
      .where(eq(enrollmentTable.id, e.id));
    return;
  }
  if (final.has(e.state)) {
    return;
  }
  await tx
    .update(touchTable)
    .set({ doneAt: now, error: `stopped: ${target.reason}`, state: "skipped" })
    .where(
      and(
        eq(touchTable.enrollmentId, e.id),
        inArray(touchTable.state, ["planned", "approved"])
      )
    );
  await tx
    .update(enrollmentTable)
    .set({
      state: stoppedState(e, own, stopped),
      stopReason: target.reason,
      updatedAt: now,
    })
    .where(eq(enrollmentTable.id, e.id));

  const emailReply = own && stopped.reason === "replied_email";
  if (e.channel === "email" && e.state === "enrolled" && !emailReply) {
    await tx
      .insert(touchTable)
      .values({
        approvedBy: AUTO,
        createdAt: now,
        dueAt: now,
        enrollmentId: e.id,
        idemKey: `${e.id}:email_stop`,
        kind: "email_stop",
        senderId: e.senderId,
        state: "approved",
      })
      .onConflictDoNothing({ target: touchTable.idemKey });
  }
};

/**
 * The one cross-channel rule: a reply anywhere, or a call they booked, stops every channel for that
 * person, and for everyone else at their company.
 *
 * @remarks
 * Open touches are skipped. A person still in an Instantly campaign gets an `email_stop` touch so
 * Instantly stops emailing them too, except the person who replied by email: Instantly already ended
 * that lead's sequence. Everything happens in one transaction.
 *
 * @param deps - Engine dependencies.
 * @param personId - The person.
 * @param reason - Why.
 */
export const stopPerson = async (
  deps: Deps,
  personId: number,
  reason: StopReason
): Promise<void> => {
  const now = deps.now();
  const replied =
    reason === "replied_linkedin" ||
    reason === "replied_email" ||
    reason === "replied_x";

  await deps.db.transaction(async (tx) => {
    const [person] = await tx
      .update(personTable)
      .set({
        repliedAt: replied
          ? sql`coalesce(${personTable.repliedAt}, ${now.toISOString()}::timestamptz)`
          : sql`${personTable.repliedAt}`,
        stoppedAt: sql`coalesce(${personTable.stoppedAt}, ${now.toISOString()}::timestamptz)`,
        stopReason: sql`coalesce(${personTable.stopReason}, ${reason})`,
      })
      .where(eq(personTable.id, personId))
      .returning({ companyId: personTable.companyId });

    const targets: Target[] = [{ id: personId, reason }];
    const companyWide = replied || reason === "meeting_booked";
    if (companyWide && person?.companyId) {
      await tx
        .update(companyTable)
        .set({
          stoppedAt: sql`coalesce(${companyTable.stoppedAt}, ${now.toISOString()}::timestamptz)`,
          stopReason: sql`coalesce(${companyTable.stopReason}, ${reason})`,
        })
        .where(eq(companyTable.id, person.companyId));
      const peers = await tx
        .select({ id: personTable.id })
        .from(personTable)
        .where(
          and(
            eq(personTable.companyId, person.companyId),
            ne(personTable.id, personId)
          )
        );
      for (const peer of peers) {
        targets.push({
          id: peer.id,
          reason: replied ? "company_replied" : "company_meeting",
        });
      }
    }

    await inSeries(targets, async (target) => {
      const enrollments = await tx
        .select()
        .from(enrollmentTable)
        .where(eq(enrollmentTable.personId, target.id));
      await inSeries(enrollments, (e) =>
        stopEnrollment(tx, e, target.id === personId, target, {
          now,
          reason,
          replied,
        })
      );
    });
  });
  deps.log(`stopped person ${personId} (${reason})`);
};
