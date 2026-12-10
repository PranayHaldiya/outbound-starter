import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { AskClaude } from "#engine/outbound/claude.js";
import { claudeDrafter } from "#engine/outbound/copy/draft.js";
import {
  LEARNED_RULES_MAX,
  learnedRulesFrom,
  learnedRulesReader,
  withLearnedRules,
} from "#engine/outbound/copy/learned.js";
import { getPerson } from "#engine/outbound/db.js";
import { importCsv } from "#engine/outbound/importer.js";
import {
  addLinkedInSender,
  closeServer,
  csvFile,
  drivers,
  person,
  sender,
  world,
} from "./helpers.js";

afterAll(closeServer);

const FILE = `# Outbound rules

Rules the review bot learned from edits and rejects. One bullet each.

- (answers) never paste the booking link twice in one thread
- (all, jo) no "hope you're well"
not a rule
* (dm1) keep it to two lines
`;

describe("learned rules", () => {
  it("takes the bullet lines only", () => {
    expect(learnedRulesFrom(FILE)).toBe(
      [
        "- (answers) never paste the booking link twice in one thread",
        '- (all, jo) no "hope you\'re well"',
        "- (dm1) keep it to two lines",
      ].join("\n")
    );
    expect(learnedRulesFrom("# nothing yet\n")).toBe("");
  });

  it("keeps the newest rules when there are too many for a prompt", () => {
    const many = Array.from(
      { length: 400 },
      (_, i) => `- rule ${i} ${"x".repeat(40)}`
    ).join("\n");
    const kept = learnedRulesFrom(many);
    expect(kept.length).toBeLessThanOrEqual(LEARNED_RULES_MAX);
    expect(kept.endsWith(`rule 399 ${"x".repeat(40)}`)).toBe(true);
    expect(kept).not.toContain("- rule 0 ");
  });

  it("reads the file again when it changes, and gives nothing when it is gone", () => {
    const dir = mkdtempSync(join(tmpdir(), "rules-"));
    const path = join(dir, "outbound-rules.md");
    const read = learnedRulesReader(path);
    expect(read()).toBe("");
    writeFileSync(path, "- one\n");
    expect(read()).toBe("- one");
    writeFileSync(path, "- one\n- two\n");
    utimesSync(path, new Date(), new Date(Date.now() + 5000));
    expect(read()).toBe("- one\n- two");
  });

  it("adds the rules under their own heading, and nothing when there are none", () => {
    expect(withLearnedRules("SYSTEM", "")).toBe("SYSTEM");
    const out = withLearnedRules("SYSTEM", "- one");
    expect(out.startsWith("SYSTEM\n\n# What the team taught you")).toBe(true);
    expect(out.endsWith("- one")).toBe(true);
  });
});

describe.each(drivers)("drafts follow learned rules (%s)", (_name, makeDb) => {
  it("puts the rules in the prompt for a draft and for a rewrite", async () => {
    const w = await world(makeDb);
    await addLinkedInSender(w.db, "alex");
    await importCsv(w.db, csvFile([person(1)]), w.clock.now);
    const lead = await getPerson(w.db, 1);
    const from = await sender(w, "alex");
    if (!lead) {
      throw new Error("no lead");
    }
    const systems: string[] = [];
    const ask: AskClaude = (req) => {
      systems.push(req.system ?? "");
      return Promise.reject(new Error("stop here"));
    };
    const drafter = claudeDrafter(ask, "", {
      learned: () => "- (answers) say thanks first",
    });
    await expect(
      drafter.draft({
        company: undefined,
        kind: "reply",
        person: lead,
        sender: from,
      })
    ).rejects.toThrow("stop here");
    await expect(
      drafter.revise?.({
        current: "hi",
        kind: "reply",
        lead: "Person",
        note: "shorter",
        sender: from,
      })
    ).rejects.toThrow("stop here");
    expect(systems).toHaveLength(2);
    for (const s of systems) {
      expect(s).toContain("- (answers) say thanks first");
    }
  });
});
