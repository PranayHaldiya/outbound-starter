import { and, eq, ilike, inArray, sql } from "drizzle-orm";
import {
  enrollmentTable,
  eventTable,
  type TouchRow,
  touchTable,
} from "#engine/outbound/db.js";
import type { Deps } from "#engine/outbound/engine/deps.js";
import { inSeries } from "#engine/outbound/time.js";

/** Drafted answers that no longer fit what is true now. */

const ANSWER_KINDS = ["reply", "x_answer"] as const;

/**
 * Closes an answer because what it says no longer holds, and has the reply it answers answered afresh.
 *
 * @param deps - Database and clock.
 * @param touch - The answer.
 * @param why - Why, for the log.
 */
export const answerAgain = async (
  deps: Pick<Deps, "db" | "now">,
  touch: Pick<TouchRow, "id" | "idemKey">,
  why: string
): Promise<void> => {
  // The key ends in the event the answer was written on, and would keep a new answer to it out.
  const eventId = Number(touch.idemKey.split(":").at(-1));
  await deps.db.transaction(async (tx) => {
    await tx
      .update(touchTable)
      .set({
        doneAt: deps.now(),
        error: why,
        idemKey: `${touch.idemKey}:closed:${touch.id}`,
        state: "skipped",
      })
      .where(eq(touchTable.id, touch.id));
    if (Number.isInteger(eventId)) {
      await tx
        .update(eventTable)
        .set({
          payload: sql`${eventTable.payload} || '{"draft": "wait"}'::jsonb`,
        })
        .where(eq(eventTable.id, eventId));
    }
  });
};

/** Why a waiting answer is closed when the person it is for books a call. */
export const BOOKED_A_CALL = "they booked a call";

/**
 * Someone booked a call: their waiting answers were written without knowing it. Claude's are written
 * again; a person's own stays, unless it carries a booking link.
 *
 * @param deps - Database and clock.
 * @param personId - Who booked.
 * @returns The answers closed, and the ones to be written again.
 */
export const answersAfterBooking = async (
  deps: Pick<Deps, "db" | "now">,
  personId: number
): Promise<{ again: number[]; closed: number[] }> => {
  const lanes = await deps.db
    .select({ id: enrollmentTable.id })
    .from(enrollmentTable)
    .where(eq(enrollmentTable.personId, personId));
  if (!lanes.length) {
    return { again: [], closed: [] };
  }
  const waiting = and(
    inArray(
      touchTable.enrollmentId,
      lanes.map((l) => l.id)
    ),
    inArray(touchTable.kind, [...ANSWER_KINDS]),
    inArray(touchTable.state, ["planned", "approved"])
  );
  const drafted = await deps.db
    .select()
    .from(touchTable)
    .where(and(waiting, eq(touchTable.bodySource, "ai")))
    .orderBy(touchTable.id);
  await inSeries(drafted, (t) => answerAgain(deps, t, BOOKED_A_CALL));
  const closed = await deps.db
    .update(touchTable)
    .set({ doneAt: deps.now(), error: BOOKED_A_CALL, state: "skipped" })
    .where(and(waiting, ilike(touchTable.body, "%cal.com/%")))
    .returning({ id: touchTable.id });
  return {
    again: drafted.map((t) => t.id),
    closed: closed.map((t) => t.id).sort((a, b) => a - b),
  };
};
