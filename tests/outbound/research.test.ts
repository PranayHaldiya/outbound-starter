import { afterAll, describe, expect, it } from "vitest";
import { getPerson } from "#engine/outbound/db.js";
import { tick } from "#engine/outbound/engine/tick.js";
import { enroll } from "#engine/outbound/enroll.js";
import { importCsv } from "#engine/outbound/importer.js";
import {
  costOf,
  noteFromText,
  type Researcher,
  type ResearchNote,
} from "#engine/outbound/research.js";
import {
  addLinkedInSender,
  closeServer,
  csvFile,
  drivers,
  FakeDrafter,
  person,
  sender,
  world,
} from "./helpers.js";

afterAll(closeServer);

const NOTE: Omit<ResearchNote, "researched_at"> = {
  ai_signals: "pays for each engineer's AI subscription",
  angle: "AI tools on patient data, team growing fast",
  confidence: "medium",
  email_first_line:
    "Amperos covers whatever AI subscriptions each engineer picks.",
  hiring: "new integrations team",
  recent_news: ["2026-04: $16M Series A"],
  role_scope: "runs engineering",
  security_or_compliance: "SOC 2 Type 2",
  sources: ["https://example.com/a"],
  what_they_do: "agentic AI for denied insurance claims",
};

describe("research parsing and cost", () => {
  it("takes the last fenced JSON object and rejects a broken one", () => {
    const text = `Notes first.\n\`\`\`json\n{"bad": true}\n\`\`\`\nThen:\n\`\`\`json\n${JSON.stringify(NOTE)}\n\`\`\``;
    expect(noteFromText(text)?.angle).toBe(NOTE.angle);
    expect(noteFromText("```json\n{not json}\n```")).toBeUndefined();
    expect(noteFromText("no json here")).toBeUndefined();
  });

  it("prices tokens and searches at Opus 5.5 rates", () => {
    const cost = costOf({
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      input_tokens: 50_000,
      output_tokens: 5000,
      server_tool_use: { web_fetch_requests: 2, web_search_requests: 3 },
    } as never);
    expect(cost.dollars).toBeCloseTo(0.2 + 0.1 + 0.03, 5);
    expect(cost.searches).toBe(3);
  });
});

describe.each(drivers)("research before drafting (%s)", (_name, makeDb) => {
  it("researches a lead once, saves the note, and hands it to the drafter", async () => {
    const w = await world(makeDb);
    const drafter = new FakeDrafter();
    let calls = 0;
    const researcher: Researcher = {
      research: () => {
        calls += 1;
        return Promise.resolve({
          cost: {
            dollars: 0.4,
            fetches: 2,
            inputTokens: 1,
            outputTokens: 1,
            searches: 3,
          },
          note: { ...NOTE, researched_at: "2026-10-30T00:00:00Z" },
        });
      },
    };
    w.deps.drafter = drafter;
    w.deps.researcher = researcher;
    await addLinkedInSender(w.db);
    await importCsv(w.db, csvFile([person(1)]), w.clock.now);
    w.linkedin.profiles.set("person-1", {
      networkDistance: "THIRD_DEGREE",
      providerId: "ACo1",
    });
    await enroll(w.db, { limit: 1, sender: await sender(w) }, w.clock.now);
    await tick(w.deps, { forceSync: true });
    w.advance(13);
    await tick(w.deps, { forceSync: true });
    expect(calls).toBe(1);
    expect((await getPerson(w.db, 1))?.research?.angle).toBe(NOTE.angle);
    expect(drafter.asked.at(-1)?.person.research?.angle).toBe(NOTE.angle);
  });
});
