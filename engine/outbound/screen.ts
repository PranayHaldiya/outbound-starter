import { eq, sql } from "drizzle-orm";
import { type PersonRow, personTable } from "#engine/outbound/db.js";
import { inSeries } from "#engine/outbound/time.js";
import type { AgentDb } from "#lib/grants/config.js";

/**
 * Leaves out leads no message should go to, before anyone enrolls them.
 *
 * @remarks
 * Two kinds: a shared mailbox imported as a person ("It Helpdesk", info@, support@), and a lead whose
 * research note says the company is a weak fit, was acquired or shut down. A flagged lead gets a
 * `review_note` in its data, the same field the list builder uses for possible competitors, so
 * `enroll` skips it unless `--include-flagged` is passed, and the reason stays visible. A note that
 * is already there is never replaced.
 */

/** Words that make up a team inbox's name rather than a person's. */
const GENERIC_WORDS = new Set([
  "account",
  "accounts",
  "admin",
  "administrator",
  "billing",
  "careers",
  "contact",
  "customer",
  "department",
  "dept",
  "desk",
  "group",
  "hello",
  "help",
  "helpdesk",
  "hr",
  "info",
  "it",
  "jobs",
  "noreply",
  "office",
  "operations",
  "ops",
  "privacy",
  "sales",
  "security",
  "service",
  "services",
  "support",
  "team",
  "tech",
  "the",
]);

const GENERIC_MAILBOX =
  /^(info|support|help|helpdesk|it|admin|hello|team|office|contact|sales|hr|careers|jobs|security|privacy|billing|accounts|noreply|no-reply)@/i;
const WORDS = /[a-z]+/g;
/** Phrases a research note uses when the company isn't worth writing to. */
const WEAK_FIT =
  /\b(weak|poor|bad|not a) fit\b|\bwas acquired\b|\bacquired by\b|\b(shut|shutting) down\b|\bno longer (operates|operating|exists)\b|\bwind(ing)? down\b/i;

/**
 * Why a lead should be left out, or undefined when they are fine.
 *
 * @param person - The lead.
 * @returns A short reason, e.g. "shared mailbox (name: It Helpdesk)".
 */
export const screenReason = (
  person: Pick<PersonRow, "email" | "fullName" | "research">
): string | undefined => {
  const words = person.fullName.toLowerCase().match(WORDS) ?? [];
  if (words.length && words.every((w) => GENERIC_WORDS.has(w))) {
    return `shared mailbox (name: ${person.fullName})`;
  }
  if (person.email && GENERIC_MAILBOX.test(person.email)) {
    return `shared mailbox (email: ${person.email})`;
  }
  const angle = person.research?.angle ?? "";
  const match = WEAK_FIT.exec(angle);
  if (match) {
    return `research says "${match[0]}": ${angle.slice(0, 160)}`;
  }
};

/** One lead the screen left out. */
export interface Screened {
  readonly id: number;
  readonly name: string;
  readonly reason: string;
}

/**
 * Flags every lead without a `review_note` that `screenReason` would leave out.
 *
 * @param db - The database.
 * @param opts - `dryRun` lists them without writing.
 * @returns The leads flagged on this pass.
 */
export const screenPeople = async (
  db: AgentDb,
  opts: { dryRun?: boolean } = {}
): Promise<Screened[]> => {
  const rows = await db
    .select({
      email: personTable.email,
      fullName: personTable.fullName,
      id: personTable.id,
      research: personTable.research,
    })
    .from(personTable)
    .where(sql`coalesce(${personTable.data} ->> 'review_note', '') = ''`);
  const flagged: Screened[] = [];
  for (const row of rows) {
    const reason = screenReason(row);
    if (reason) {
      flagged.push({ id: row.id, name: row.fullName, reason });
    }
  }
  if (!opts.dryRun) {
    await inSeries(flagged, async (f) => {
      await db
        .update(personTable)
        .set({
          data: sql`${personTable.data} || jsonb_build_object('review_note', ${`screened: ${f.reason}`}::text)`,
        })
        .where(eq(personTable.id, f.id));
    });
  }
  return flagged;
};
