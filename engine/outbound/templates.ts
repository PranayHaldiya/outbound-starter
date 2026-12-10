import { readFileSync } from "node:fs";
import { FIRST_TOUCH_CONFIG } from "#engine/outbound/company.js";
import type { CompanyRow, PersonRow, SenderRow } from "#engine/outbound/db.js";
import messages from "./templates/messages.json" with { type: "json" };

/** The outbound copy. Nothing is approved or sent while `reviewed` is false. */
export interface Templates {
  readonly dm1: string;
  /** DM 1 for someone who was already a connection (no invite was sent). */
  readonly dm1_existing?: string;
  readonly dm2: string;
  /** First message as an InMail; falls back to `dm1_existing`, then `dm1`. */
  readonly inmail?: string;
  readonly invite_note: string | null;
  readonly reviewed: boolean;
}

/**
 * The copy the engine sends.
 *
 * @param path - A JSON file to read instead (`OUTBOUND_TEMPLATES`), for trying new copy locally.
 * @returns `templates/messages.json` as bundled, or the file at `path`.
 */
export const loadTemplates = (
  path = process.env.OUTBOUND_TEMPLATES
): Templates =>
  path
    ? (JSON.parse(readFileSync(path, "utf8")) as Templates)
    : (messages as Templates);

const VARIABLE = /\{\{\s*(\w+)\s*\}\}/g;
const RUNS_OF_SPACE = /[ \t]+/g;

/**
 * Fills a template's `{{variables}}` for one lead.
 *
 * @returns The text, with unknown variables left empty and spaces collapsed.
 */
export const render = (
  template: string,
  person: PersonRow,
  company: CompanyRow | undefined,
  sender: SenderRow
): string => {
  const vars: Record<string, string> = {
    company: company?.name ?? "",
    first_name: person.firstName ?? person.fullName.split(" ")[0] ?? "",
    headcount: company?.employees ? String(company.employees) : "",
    sender_first_name: sender.owner.split(" ")[0] ?? sender.owner,
    title: person.title ?? "",
  };
  const text = template.replace(
    VARIABLE,
    (_, name: string) => vars[name] ?? ""
  );
  return text.replace(RUNS_OF_SPACE, " ").trim();
};

/** LinkedIn caps a connection note at 300 characters (200 on free accounts). */
export const noteLimit = (sender: SenderRow): number =>
  sender.premium ? 300 : 200;

/** A segment's first message, sent word for word instead of a per-lead draft. */
export interface FirstTouch {
  /** The first DM after they accept an invite whose note was older copy, so they aren't asked twice. */
  readonly after_note: string;
  /** The first thing they read from us: an invite note, an InMail, a first DM or a first X DM. */
  readonly first: string;
  /** Days to wait after the last first message (or the accept) before the follow-up; unset, the engine's own timing. */
  readonly follow_up_days?: number;
  /** Let Claude reword the copy lightly per person; the result is checked and the copy itself goes out when it fails. */
  readonly vary?: boolean;
}

const FIRST_TOUCHES = FIRST_TOUCH_CONFIG as Readonly<
  Record<string, FirstTouch>
>;

/**
 * The fixed first message for a segment, from `config/first-touch.json`.
 *
 * @remarks
 * Use it to test one plain message for everyone in a segment and see its hit rate. A segment listed
 * there skips the drafter and research for its first message; follow-ups and answers are still drafted.
 *
 * @param segment - The lead's segment.
 * @returns The copy, or undefined when the segment's first messages are drafted.
 */
export const firstTouchFor = (
  segment: string | undefined
): FirstTouch | undefined => (segment ? FIRST_TOUCHES[segment] : undefined);
