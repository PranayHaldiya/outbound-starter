import { COMPANY, VOICES } from "#engine/outbound/company.js";

/**
 * The id a sender writes as: its `writes_as` when set (an X sender `me-x` writes as `me`), else its own
 * id. Tone notes and lowercase are looked up by this id.
 *
 * @param sender - The sender.
 * @returns The id.
 */
export const writerId = (sender: {
  readonly config: { readonly writes_as?: string };
  readonly id: string;
}): string => sender.config.writes_as ?? sender.id;

/**
 * The tone notes for one sender, from `config/voices.json`. A sender with no entry gets the shared
 * rules alone.
 *
 * @param senderId - The sender's id.
 * @returns The notes, or an empty string.
 */
export const voiceNotes = (senderId: string): string =>
  VOICES[senderId]?.voice ?? "";

const ESCAPE = /[.*+?^${}()|[\]\\]/g;

/** Words that keep their capitals in a lowercase sender's message: codes people type in. */
const KEEP_CASE = COMPANY.keep_case?.length
  ? new RegExp(
      `\\b(?:${COMPANY.keep_case.map((w) => w.replace(ESCAPE, "\\$&")).join("|")})\\b`,
      "gi"
    )
  : undefined;

/**
 * A message as this sender would type it: all lowercase when their voice says so (lowercase reads like
 * a person typing, not a template), with `keep_case` words kept in capitals.
 *
 * @param senderId - The sender's id.
 * @param body - The message text.
 * @returns The text to send.
 */
export const inSenderCase = (senderId: string, body: string): string => {
  if (!VOICES[senderId]?.lowercase) {
    return body;
  }
  const lower = body.toLowerCase();
  return KEEP_CASE
    ? lower.replace(KEEP_CASE, (word) => word.toUpperCase())
    : lower;
};
