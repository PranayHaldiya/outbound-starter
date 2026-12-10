import { and, eq, inArray, like, notInArray } from "drizzle-orm";
import type { CorsairCall } from "#engine/outbound/channels/calls.js";
import { type TouchRow, touchTable } from "#engine/outbound/db.js";
import type { Deps } from "#engine/outbound/engine/deps.js";
import { type Grant, grantGap, operationEffect } from "#lib/policy/config.js";

/**
 * How a touch that reaches someone gets permission to go out, through the agent's own grants.
 *
 * @remarks
 * A touch is approved one by one (`approve`, which records who), or it runs because an active
 * standing approval covers its exact Corsair operation and arguments, `where` pins included. The
 * first time a grant covers a touch one use is taken with the grant store's conditional UPDATE and
 * the touch records `grant:<id>`, so a send that is held and tried again never takes a second use.
 * Every decision writes an `agent_audit` row.
 */

const GRANT_PREFIX = "grant:";

/** Who the audit names as the caller. */
export const ENGINE_PRINCIPAL = "outbound-engine";

/** `approved_by` for kinds that need no approval (reads, stops, withdrawals). */
export const AUTO = "auto";

/** `approved_by` for kinds a sender's config lets skip the queue. */
export const AUTO_BY_SENDER = "auto:sender";

/** `approved_by` for an answer whose Slack post went its sender's `answer_after_minutes` with no ❌ and no reply. */
export const AUTO_NO_OBJECTION = "auto:no-objection";

/**
 * The grant a touch was approved under, if any.
 *
 * @param approvedBy - The touch's `approved_by`.
 * @returns The grant id, or undefined.
 */
export const grantIdOf = (approvedBy: string | null): string | undefined =>
  approvedBy?.startsWith(GRANT_PREFIX)
    ? approvedBy.slice(GRANT_PREFIX.length)
    : undefined;

/**
 * The active grants that cover one call right now, without taking a use.
 *
 * @param grants - Active standing approvals.
 * @param call - The Corsair operation and its arguments.
 * @param now - The current time.
 * @returns The covering grants, newest first as the store lists them.
 */
export const coveringGrants = (
  grants: readonly Grant[],
  call: CorsairCall,
  now: Date
): Grant[] =>
  grants.filter((g) => grantGap(g, call.operation, call.args, now) === null);

/**
 * Whether a touch already holds permission: approved one by one or automatically, or under a grant
 * that is still active.
 */
const holdsApproval = (
  touch: Pick<TouchRow, "approvedBy">,
  grants: readonly Grant[]
): boolean => {
  if (!touch.approvedBy) {
    return false;
  }
  const grantId = grantIdOf(touch.approvedBy);
  return grantId === undefined || grants.some((g) => g.id === grantId);
};

/**
 * Whether the engine may pick this touch now.
 *
 * @param touch - The touch.
 * @param calls - The calls it could make (DM 1 starts a chat or writes in an existing one).
 * @param grants - Active standing approvals.
 * @param now - The current time.
 * @returns True when it holds an approval, or when it is planned and a grant covers one of its calls.
 */
export const mayPick = (
  touch: Pick<TouchRow, "approvedBy" | "state">,
  calls: readonly CorsairCall[],
  grants: readonly Grant[],
  now: Date
): boolean => {
  if (touch.state === "approved") {
    return holdsApproval(touch, grants);
  }
  return (
    touch.state === "planned" &&
    calls.some((c) => coveringGrants(grants, c, now).length > 0)
  );
};

/**
 * Puts touches approved under a grant that has since been revoked or expired back in the queue, so a
 * person sees them again in `review`.
 *
 * @param deps - Database.
 * @param grants - Active standing approvals.
 * @returns How many went back.
 */
export const requeueLapsedGrants = async (
  deps: Pick<Deps, "db">,
  grants: readonly Grant[]
): Promise<number> => {
  const active = grants.map((g) => `${GRANT_PREFIX}${g.id}`);
  const rows = await deps.db
    .update(touchTable)
    .set({ approvedBy: null, state: "planned" })
    .where(
      and(
        eq(touchTable.state, "approved"),
        like(touchTable.approvedBy, `${GRANT_PREFIX}%`),
        ...(active.length ? [notInArray(touchTable.approvedBy, active)] : [])
      )
    )
    .returning({ id: touchTable.id });
  return rows.length;
};

const ranReason = (
  touch: Pick<TouchRow, "approvedBy">,
  grants: readonly Grant[]
) => {
  const grantId = grantIdOf(touch.approvedBy);
  if (grantId) {
    const title = grants.find((g) => g.id === grantId)?.title ?? grantId;
    return {
      grantId,
      reason: `covered by standing approval "${title}" (its use was taken when first tried)`,
    };
  }
  if (touch.approvedBy === AUTO) {
    return { reason: "reads, stops and withdrawals need no approval" };
  }
  if (touch.approvedBy === AUTO_BY_SENDER) {
    return { reason: "the sender's config lets this kind skip the queue" };
  }
  if (touch.approvedBy === AUTO_NO_OBJECTION) {
    return {
      reason:
        "its Slack post said when it would go out and nobody objected or changed it",
    };
  }
  return { reason: `approved one by one by ${touch.approvedBy}` };
};

const takeUse = async (
  deps: Pick<Deps, "approvals">,
  candidates: readonly Grant[],
  now: Date
): Promise<Grant | undefined> => {
  const [first, ...rest] = candidates;
  if (!first) {
    return;
  }
  if (await deps.approvals.consume(first.id, now)) {
    return first;
  }
  return takeUse(deps, rest, now);
};

/** Which touches may go out in one call, and which wait for a person. */
export interface Authorization {
  readonly allowed: readonly TouchRow[];
  readonly reason: string;
  readonly refused: readonly TouchRow[];
}

/**
 * Decides one send (one Corsair call for one or more touches), takes at most one grant use for it,
 * and audits the decision.
 *
 * @remarks
 * Touches that already hold an approval go. If any do not, one use of the first covering grant is
 * taken for the whole call and recorded on each of them; if no grant covers the call or the last use
 * was taken in the meantime, they are refused and wait in `planned` for a person.
 *
 * @param deps - Database, grant store, clock.
 * @param touches - Fresh touch rows the call is for.
 * @param call - The exact operation and arguments that will be sent.
 * @param grants - Active standing approvals, read this tick.
 * @returns What may go and what may not.
 */
export const authorizeSend = async (
  deps: Pick<Deps, "approvals" | "db" | "now">,
  touches: readonly TouchRow[],
  call: CorsairCall,
  grants: readonly Grant[]
): Promise<Authorization> => {
  const now = deps.now();
  const audit = (decision: string, why: string, byGrant?: string) =>
    deps.approvals.audit({
      action: call.operation,
      callId: `outbound:touch:${touches.map((t) => t.id).join(",")}`,
      decision,
      effect: operationEffect(call.operation),
      grantId: byGrant,
      input: call.args,
      principal: ENGINE_PRINCIPAL,
      reason: why,
    });

  const held = touches.filter((t) => holdsApproval(t, grants));
  const needing = touches.filter((t) => !holdsApproval(t, grants));
  if (!needing.length) {
    const first = held[0] ?? { approvedBy: null };
    const { grantId, reason } = ranReason(first, grants);
    await audit("ran", reason, grantId);
    return { allowed: held, reason, refused: [] };
  }

  const grant = await takeUse(deps, coveringGrants(grants, call, now), now);
  if (grant) {
    await deps.db
      .update(touchTable)
      .set({ approvedBy: `${GRANT_PREFIX}${grant.id}` })
      .where(
        inArray(
          touchTable.id,
          needing.map((t) => t.id)
        )
      );
    const reason = `covered by standing approval "${grant.title}"`;
    await audit("ran", reason, grant.id);
    return {
      allowed: touches.map((t) =>
        needing.includes(t)
          ? { ...t, approvedBy: `${GRANT_PREFIX}${grant.id}` }
          : t
      ),
      reason,
      refused: [],
    };
  }

  const reason = coveringGrants(grants, call, now).length
    ? "standing approval ran out"
    : `no standing approval covers ${call.operation} with these arguments, and it was not approved one by one`;
  await audit("asked", reason);
  return { allowed: held, reason, refused: needing };
};
