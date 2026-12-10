import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { ensureOutboundSchema, rowsOf } from "#engine/outbound/db.js";
import type { Deps } from "#engine/outbound/engine/deps.js";
import {
  type ExecReport,
  emptyExecReport,
  executeDue,
} from "#engine/outbound/engine/execute.js";
import { type PlanReport, planTouches } from "#engine/outbound/engine/plan.js";
import {
  emptySyncReport,
  type SyncReport,
  syncAll,
} from "#engine/outbound/engine/sync.js";
import {
  emptyNotifyReport,
  type NotifyReport,
  notifyStep,
} from "#engine/outbound/review/alerts.js";
import {
  emptyReviewReport,
  type MirrorReport,
  mirrorStep,
  type ReviewReport,
  reviewStep,
} from "#engine/outbound/review/slack.js";
import { addMinutes } from "#engine/outbound/time.js";

export interface TickReport {
  exec: ExecReport;
  /** Set when another engine holds the lease on this database. */
  locked?: boolean;
  /** Messages that went out without approval, posted in the review channel. */
  mirror: MirrorReport;
  /** Alerts and the daily digest posted in the review channel. */
  notify: NotifyReport;
  plan: PlanReport;
  /** The Slack lane: drafts posted, answers read. Empty without a review lane. */
  review: ReviewReport;
  sync: SyncReport;
}

const LOCK_KEY = "lock:engine";
const LOCK_MINUTES = 10;

/** This process's name on the lease: unique per process, so two machines never share it. */
const OWNER = `${process.pid}:${randomUUID()}`;

/**
 * Takes the engine's lease on this database, or renews it if this process holds it.
 *
 * @remarks
 * One engine per database: caps and pacing assume it. The lease is a row in `outbound_kv` taken with
 * one conditional upsert, and it lapses after ten minutes if its holder dies mid-tick. A
 * `pg_try_advisory_lock` would not hold here: on PGlite it is re-entrant inside the one session, and
 * on a pooled Postgres (postgres-js, Neon's pooler) a session lock stays on whichever connection took
 * it, so the unlock can miss it.
 */
const acquire = async (deps: Deps): Promise<boolean> => {
  const now = deps.now();
  const value = JSON.stringify({
    owner: OWNER,
    until: addMinutes(now, LOCK_MINUTES).toISOString(),
  });
  const result = await deps.db.execute(sql`
    INSERT INTO outbound_kv (key, value) VALUES (${LOCK_KEY}, ${value})
    ON CONFLICT (key) DO UPDATE SET value = excluded.value
    WHERE (outbound_kv.value::jsonb ->> 'until')::timestamptz < ${now.toISOString()}::timestamptz
       OR outbound_kv.value::jsonb ->> 'owner' = ${OWNER}
    RETURNING key`);
  return rowsOf(result).length === 1;
};

const releaseLock = async (deps: Deps): Promise<void> => {
  await deps.db.execute(
    sql`DELETE FROM outbound_kv WHERE key = ${LOCK_KEY} AND value::jsonb ->> 'owner' = ${OWNER}`
  );
};

/**
 * One pass: read what happened, plan what's next, ask people about it in Slack, send what's due, post
 * what went out without approval, then post alerts and the daily digest.
 *
 * @remarks
 * If a sender's sync failed, a reply to them may be sitting unread, so the tick sends nothing from them,
 * nor to anyone they are also talking to; the other senders go on. A Slack failure
 * doesn't hold sends: what was approved earlier still goes out. Alerts run last, so they see what
 * this pass did.
 *
 * @param deps - Engine dependencies.
 * @param opts - `forceSync` reads every source now.
 * @returns What each step did.
 */
export const tick = async (
  deps: Deps,
  opts: { forceSync?: boolean } = {}
): Promise<TickReport> => {
  await ensureOutboundSchema(deps.db);
  if (!(await acquire(deps))) {
    deps.log(
      "another engine holds the lease on this database; skipping this tick"
    );
    return {
      exec: emptyExecReport(),
      locked: true,
      mirror: { errors: [], posted: 0 },
      notify: emptyNotifyReport(),
      plan: { finished: 0, planned: 0 },
      review: emptyReviewReport(),
      sync: emptySyncReport(),
    };
  }
  try {
    const sync = await syncAll(deps, { force: opts.forceSync });
    const plan = await planTouches(deps);
    const review = await reviewStep(deps);
    const exec = await executeDue(deps, { unread: sync.failed });
    const mirror = await mirrorStep(deps);
    const notify = await notifyStep(deps, [
      { messages: sync.errors, where: "sync" },
      { messages: [...review.errors, ...mirror.errors], where: "Slack review" },
    ]);
    return { exec, mirror, notify, plan, review, sync };
  } finally {
    await releaseLock(deps);
  }
};
