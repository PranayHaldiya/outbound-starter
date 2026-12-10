import { readFileSync } from "node:fs";

/**
 * Everything about your company and your senders that the drafts use, read once from `config/`.
 *
 * @remarks
 * Edit the files in `config/`, not this module: `brief.md` (what the drafts may say about your product),
 * `company.json` (name, website, codes that keep their capitals), `voices.json` (how each sender
 * writes), `segments.json` (extra lines per segment and message kind) and `first-touch.json` (a fixed
 * first message per segment). `OUTBOUND_CONFIG_DIR` points at another folder, for tests or a second
 * company.
 */

const CONFIG_DIR = process.env.OUTBOUND_CONFIG_DIR
  ? new URL(`file://${process.env.OUTBOUND_CONFIG_DIR.replace(/\/?$/, "/")}`)
  : new URL("../../config/", import.meta.url);

const read = (name: string): string =>
  readFileSync(new URL(name, CONFIG_DIR), "utf8");

const json = <T>(name: string): T => JSON.parse(read(name)) as T;

/** Your company as the drafts name it. */
export interface Company {
  /** Words that keep their capitals in a lowercase sender's message, such as discount codes. */
  readonly keep_case?: readonly string[];
  readonly name: string;
  /** The one link a draft may give, without https. */
  readonly website: string;
}

/** How one sender writes. */
export interface Voice {
  /** Their messages go out in all lowercase, the way people type on their phones. */
  readonly lowercase?: boolean;
  /** Tone notes: greetings, length, punctuation, a few real lines they wrote. Never copied as text. */
  readonly voice: string;
}

export const COMPANY: Company = json<Company>("company.json");

/** What the drafter may say about your product. A claim that isn't in it never goes into a message. */
export const BRIEF: string = read("brief.md");

/** Each sender's voice, by sender id (or by `writes_as`). */
export const VOICES: Readonly<Record<string, Voice>> =
  json<Record<string, Voice>>("voices.json");

/** Extra prompt lines per segment and message kind, by segment id. */
export const SEGMENT_NOTES: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = json<Record<string, Record<string, string>>>("segments.json");

/** The fixed first messages per segment, as `templates.ts` reads them. */
export const FIRST_TOUCH_CONFIG: unknown = json<unknown>("first-touch.json");

const COMPANY_TOKEN = /\{company\}/g;
const WEBSITE_TOKEN = /\{website\}/g;

/**
 * Puts your company's name and website into prompt text written with `{company}` and `{website}`.
 *
 * @param text - Prompt text.
 * @returns The text with the tokens filled in.
 */
export const fill = (text: string): string =>
  text
    .replace(COMPANY_TOKEN, COMPANY.name)
    .replace(WEBSITE_TOKEN, COMPANY.website);
