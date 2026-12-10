import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { parse } from "csv-parse/sync";
import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import {
  companyTable,
  ensureOutboundSchema,
  personTable,
} from "#engine/outbound/db.js";
import { inSeries, isTimeZone } from "#engine/outbound/time.js";
import { deriveTimezone } from "#engine/outbound/timezone.js";
import type { AgentDb } from "#lib/grants/config.js";

/**
 * CSV to company and person. Rows are matched to existing people by LinkedIn slug, then email, so
 * re-importing a file updates instead of duplicating. Each person's time zone is derived from their
 * location, else their company's HQ; a zone set by hand is kept.
 */

const LINKEDIN_PROFILE = /linkedin\.com\/in\/([^/?#\s]+)/i;
const X_PROFILE = /(?:twitter|x)\.com\/([A-Za-z0-9_]{1,15})(?:[/?#]|$)/i;
const X_HANDLE = /^@?([A-Za-z0-9_]{1,15})$/;
/** Paths on x.com that aren't profiles. */
const X_NOT_PROFILES = new Set([
  "home",
  "i",
  "intent",
  "search",
  "share",
  "hashtag",
  "explore",
]);
const WHITESPACE = /\s+/;
const TIER = /^([A-Z])\b/i;

/**
 * The profile slug in a LinkedIn URL.
 *
 * @param url - Any of the URL shapes the lead CSVs use.
 * @returns The lowercase slug, or null for a non-profile URL.
 */
export const linkedinSlug = (url: string | undefined | null): string | null => {
  const m = LINKEDIN_PROFILE.exec(url ?? "");
  const slug = m?.[1];
  if (!slug) {
    return null;
  }
  try {
    return decodeURIComponent(slug).toLowerCase();
  } catch {
    return slug.toLowerCase();
  }
};

/**
 * An X handle from a handle ("@jane", "jane") or a profile URL (x.com or twitter.com).
 *
 * @param value - The handle or URL.
 * @returns The handle in lowercase without the @, or null when it isn't one.
 */
export const xHandle = (value: string | undefined | null): string | null => {
  const v = value?.trim() ?? "";
  const handle = X_HANDLE.exec(v)?.[1] ?? X_PROFILE.exec(v)?.[1];
  return handle && !X_NOT_PROFILES.has(handle.toLowerCase())
    ? handle.toLowerCase()
    : null;
};

/** The X handle in whichever column a lead list keeps it. */
const xHandleOf = (row: CsvRow): string | null =>
  xHandle(row.x_handle) ??
  xHandle(row.twitter_handle) ??
  xHandle(row.handle) ??
  xHandle(row.x_url) ??
  xHandle(row.twitter_url) ??
  xHandle(row.twitter);

/** One CSV row; a column can be missing from a given file. */
type CsvRow = Readonly<Record<string, string | undefined>>;

const firstName = (full: string): string | null => {
  const [first] = full.trim().split(WHITESPACE);
  return first ? first.charAt(0).toUpperCase() + first.slice(1) : null;
};

/** "A-just-raised" becomes "A". */
const tierLetter = (tier: string | undefined): string | null =>
  TIER.exec(tier?.trim() ?? "")?.[1]?.toUpperCase() ?? null;

export interface ImportResult {
  added: number;
  file: string;
  rows: number;
  skipped: number;
  updated: number;
}

const companyFor = async (
  tx: AgentDb,
  row: CsvRow,
  at: Date
): Promise<number | null> => {
  const domain = row.domain?.trim().toLowerCase() || null;
  if (!domain) {
    return null;
  }
  const [existing] = await tx
    .select({ id: companyTable.id })
    .from(companyTable)
    .where(eq(companyTable.domain, domain));
  if (existing) {
    return existing.id;
  }
  const [created] = await tx
    .insert(companyTable)
    .values({
      createdAt: at,
      domain,
      employees: Number(row.employees) || null,
      name: row.company?.trim() || domain,
    })
    .returning({ id: companyTable.id });
  return created?.id ?? null;
};

/** What a row says about a person, before it meets the database. */
interface ParsedRow {
  readonly email: string | null;
  readonly fullName: string;
  readonly slug: string | null;
  readonly url: string | null;
  readonly xHandle: string | null;
}

const parseRow = (row: CsvRow): ParsedRow | undefined => {
  const handle = xHandleOf(row);
  const fullName = (row.full_name || row.name)?.trim() || handle;
  const email = row.email?.trim().toLowerCase() || null;
  const slug = linkedinSlug(row.linkedin_url);
  if (!(fullName && (email || slug || handle))) {
    return;
  }
  return {
    email,
    fullName,
    slug,
    url: row.linkedin_url || null,
    xHandle: handle,
  };
};

const findExisting = async (tx: AgentDb, parsed: ParsedRow) => {
  const [existing] = await tx
    .select({
      id: personTable.id,
      timezoneSource: personTable.timezoneSource,
      xHandle: personTable.xHandle,
    })
    .from(personTable)
    .where(
      or(
        and(
          isNotNull(personTable.linkedinSlug),
          eq(personTable.linkedinSlug, parsed.slug ?? "")
        ),
        and(
          isNotNull(personTable.email),
          eq(personTable.email, parsed.email ?? "")
        ),
        and(
          isNotNull(personTable.xHandle),
          eq(personTable.xHandle, parsed.xHandle ?? "")
        )
      )
    )
    .limit(1);
  return existing;
};

/** Whether nobody has this X handle yet, so it can go on the row being updated. */
const handleFree = async (
  tx: AgentDb,
  handle: string | null
): Promise<boolean> => {
  if (!handle) {
    return false;
  }
  const [taken] = await tx
    .select({ id: personTable.id })
    .from(personTable)
    .where(eq(personTable.xHandle, handle))
    .limit(1);
  return taken === undefined;
};

const importRow = async (
  tx: AgentDb,
  row: CsvRow,
  ctx: { at: Date; result: ImportResult; source: string }
): Promise<void> => {
  const parsed = parseRow(row);
  if (!parsed) {
    ctx.result.skipped += 1;
    return;
  }
  const derived = deriveTimezone(row);
  const zone = {
    timezone: derived?.timezone ?? null,
    timezoneSource: derived?.source ?? null,
  };
  const data = { ...row, source_file: ctx.source } as Record<string, string>;
  const fields = {
    companyId: await companyFor(tx, row, ctx.at),
    firstName: firstName(parsed.fullName),
    fullName: parsed.fullName,
    tier: tierLetter(row.tier),
    title: row.job_title || null,
  };
  const existing = await findExisting(tx, parsed);
  if (existing) {
    // A newer list adds to what earlier lists and enrollment wrote (the segment, a handle), and wins
    // where both have a value.
    await tx
      .update(personTable)
      .set({
        ...fields,
        data: sql`${personTable.data} || ${JSON.stringify(data)}::jsonb`,
        ...((await handleFree(tx, parsed.xHandle)) && !existing.xHandle
          ? { xHandle: parsed.xHandle }
          : {}),
        ...(parsed.email ? { email: parsed.email } : {}),
        ...(parsed.url ? { linkedinUrl: parsed.url } : {}),
        ...(parsed.slug ? { linkedinSlug: parsed.slug } : {}),
        ...(existing.timezoneSource === "manual" ? {} : zone),
      })
      .where(eq(personTable.id, existing.id));
    ctx.result.updated += 1;
    return;
  }
  await tx.insert(personTable).values({
    ...fields,
    ...zone,
    createdAt: ctx.at,
    data,
    email: parsed.email,
    linkedinSlug: parsed.slug,
    linkedinUrl: parsed.url,
    source: ctx.source,
    xHandle: parsed.xHandle,
  });
  ctx.result.added += 1;
};

/**
 * Adds or updates people from a lead CSV, in one transaction.
 *
 * @param db - The database.
 * @param path - The CSV file.
 * @param at - The current time.
 * @returns Counts of rows added, updated and skipped.
 */
export const importCsv = async (
  db: AgentDb,
  path: string,
  at: Date
): Promise<ImportResult> => {
  await ensureOutboundSchema(db);
  const source = basename(path);
  const rows = parse(readFileSync(path, "utf8"), {
    columns: true,
    skip_empty_lines: true,
    trim: true,
  }) as CsvRow[];
  const result: ImportResult = {
    added: 0,
    file: source,
    rows: rows.length,
    skipped: 0,
    updated: 0,
  };
  await db.transaction(async (tx) => {
    await inSeries(rows, (row) => importRow(tx, row, { at, result, source }));
  });
  return result;
};

/**
 * Sets a person's time zone by hand, or clears it so the next import derives it again.
 *
 * @param db - The database.
 * @param personId - The person.
 * @param timeZone - An IANA zone such as `Europe/Berlin`, or null to clear.
 * @returns False when no such person exists.
 */
export const setPersonTimezone = async (
  db: AgentDb,
  personId: number,
  timeZone: string | null
): Promise<boolean> => {
  await ensureOutboundSchema(db);
  if (timeZone !== null && !isTimeZone(timeZone)) {
    throw new Error(`${timeZone} is not a time zone this runtime knows.`);
  }
  const rows = await db
    .update(personTable)
    .set({
      timezone: timeZone,
      timezoneSource: timeZone === null ? null : "manual",
    })
    .where(eq(personTable.id, personId))
    .returning({ id: personTable.id });
  return rows.length === 1;
};
