import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Rules the team taught the drafts by changing and rejecting them in Slack.
 *
 * @remarks
 * Every edit and ❌ in the review channels is stored as a `draft.edited` or `draft.rejected` event.
 * You (or an agent) read them and write what they teach as one bullet each in a markdown file: each
 * edit or reject becomes a written rule the drafts follow. Every draft and every rewrite reads the
 * bullets, so a correction made once is not needed again. The file is `config/learned-rules.md`
 * (or `OUTBOUND_RULES_FILE`) and is read again whenever it changes, with no restart.
 */

/** Where the rules file is unless `OUTBOUND_RULES_FILE` says otherwise. */
export const DEFAULT_RULES_FILE = fileURLToPath(
  new URL("../../../config/learned-rules.md", import.meta.url)
);

/** The most rule text a prompt carries; older rules past this are left out, newest kept. */
export const LEARNED_RULES_MAX = 6000;

const BULLET = /^\s*[-*]\s+(\S.*)$/;

/**
 * The rules in a rules file: its bullet lines, newest (last) kept when they run past the limit.
 *
 * @param text - The file.
 * @returns One rule per line, or an empty string.
 */
export const learnedRulesFrom = (text: string): string => {
  const rules = text
    .split("\n")
    .map((line) => BULLET.exec(line)?.[1]?.trim())
    .filter((r): r is string => Boolean(r));
  const kept: string[] = [];
  let size = 0;
  for (const rule of rules.reverse()) {
    size += rule.length + 3;
    if (size > LEARNED_RULES_MAX) {
      break;
    }
    kept.unshift(`- ${rule}`);
  }
  return kept.join("\n");
};

/**
 * A reader for the rules file that reads it again only when it changed. A missing or unreadable file
 * gives no rules.
 *
 * @param path - The file.
 * @returns A function that returns the current rules.
 */
export const learnedRulesReader = (path: string): (() => string) => {
  let seen = -1;
  let rules = "";
  return () => {
    try {
      const mtime = statSync(path).mtimeMs;
      if (mtime !== seen) {
        rules = learnedRulesFrom(readFileSync(path, "utf8"));
        seen = mtime;
      }
    } catch {
      seen = -1;
      rules = "";
    }
    return rules;
  };
};

/**
 * A system prompt with the learned rules after it.
 *
 * @param system - The prompt.
 * @param rules - The rules, one bullet per line.
 * @returns The prompt, unchanged when there are none.
 */
export const withLearnedRules = (system: string, rules?: string): string =>
  rules
    ? `${system}\n\n# What the team taught you by changing and rejecting earlier drafts\nEach rule says where it applies. Follow them as you follow the rules above; when two of these disagree, the later one wins.\n${rules}`
    : system;
