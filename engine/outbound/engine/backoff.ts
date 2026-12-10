import { kvGet, kvSet } from "#engine/outbound/db.js";
import type { Deps } from "#engine/outbound/engine/deps.js";
import { addMinutes } from "#engine/outbound/time.js";

/**
 * How long a LinkedIn account's reads wait after a 429: this long after the first, doubling up to the
 * most.
 *
 * @remarks
 * On 12-02 the team's and the team's accounts answered 429 to every message read for hours. Asking again on
 * every tick kept the limit up, and a pass that failed half-way started over from its first chat.
 */
const LINKEDIN_BACKOFF_MINUTES = 15;
const LINKEDIN_BACKOFF_MAX_MINUTES = 60;

export const LINKEDIN_BACKING_OFF =
  "LinkedIn refused reads (429); waiting before asking again";

/** The wait a LinkedIn account's reads are in, if any. */
export interface LinkedInBackoff {
  readonly minutes: number;
  readonly until: string;
}

const backoffKey = (senderId: string) => `sync:chats:backoff:${senderId}`;

export const linkedInBackoff = async (
  deps: Pick<Deps, "db">,
  senderId: string
): Promise<LinkedInBackoff | undefined> => {
  const value = await kvGet(deps.db, backoffKey(senderId));
  return value ? (JSON.parse(value) as LinkedInBackoff) : undefined;
};

export const backOffLinkedIn = async (
  deps: Deps,
  senderId: string,
  before: LinkedInBackoff | undefined
): Promise<void> => {
  const minutes = Math.min(
    before ? before.minutes * 2 : LINKEDIN_BACKOFF_MINUTES,
    LINKEDIN_BACKOFF_MAX_MINUTES
  );
  const until = addMinutes(deps.now(), minutes).toISOString();
  await kvSet(
    deps.db,
    backoffKey(senderId),
    JSON.stringify({ minutes, until })
  );
  deps.log(
    `LinkedIn reads for ${senderId} rate limited; next try in ${minutes} min`
  );
};

/** Ends a LinkedIn account's wait after a pass that LinkedIn answered. */
export const clearLinkedInBackoff = (
  deps: Pick<Deps, "db">,
  senderId: string
): Promise<void> => kvSet(deps.db, backoffKey(senderId), "");
