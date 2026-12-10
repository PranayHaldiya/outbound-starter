import { afterAll, describe, expect, it } from "vitest";
import { enrollmentTable, personTable } from "#engine/outbound/db.js";
import { enroll } from "#engine/outbound/enroll.js";
import { importCsv } from "#engine/outbound/importer.js";
import type { ResearchNote } from "#engine/outbound/research.js";
import { screenPeople, screenReason } from "#engine/outbound/screen.js";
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

const note = (angle: string): ResearchNote =>
  ({
    ai_signals: null,
    angle,
    confidence: "high",
    email_first_line: "x",
    hiring: null,
    recent_news: [],
    researched_at: "2026-11-01T00:00:00Z",
    role_scope: "x",
    security_or_compliance: null,
    sources: [],
    what_they_do: "x",
  }) as ResearchNote;

describe("screenReason", () => {
  it("catches team inboxes by name or address, and weak fits from research", () => {
    expect(
      screenReason({ email: null, fullName: "It Helpdesk", research: null })
    ).toContain("shared mailbox");
    expect(
      screenReason({
        email: "support@acme.com",
        fullName: "Acme Support Team",
        research: null,
      })
    ).toContain("shared mailbox");
    expect(
      screenReason({
        email: "info@acme.com",
        fullName: "Sam Lee",
        research: null,
      })
    ).toContain("email: info@acme.com");
    expect(
      screenReason({
        email: "sam@acme.com",
        fullName: "Sam Lee",
        research: note(
          "Weak fit. After the Mercor acquisition, IT sits with Mercor."
        ),
      })
    ).toContain("Weak fit");
    expect(
      screenReason({
        email: "sam@acme.com",
        fullName: "Sam Lee",
        research: note("Deeptune was acquired by Mercor in 2026."),
      })
    ).toContain("was acquired");
  });

  it("leaves real people and good notes alone", () => {
    expect(
      screenReason({
        email: "jason@teleskope.ai",
        fullName: "Jason Shaev",
        research: note(
          "New VP Eng scaling hiring after the Series A; offer the demo."
        ),
      })
    ).toBeUndefined();
    expect(
      screenReason({
        email: "it.lee@x.com",
        fullName: "Ita Lee",
        research: null,
      })
    ).toBeUndefined();
  });
});

describe.each(drivers)("screening before enroll (%s)", (_name, makeDb) => {
  it("flags once, keeps an existing note, and enroll skips the flagged", async () => {
    const w = await world(makeDb);
    await addLinkedInSender(w.db);
    await importCsv(
      w.db,
      csvFile([
        person(1),
        person(2, { full_name: "It Helpdesk" }),
        person(3, { review_note: "possible competitor" }),
      ]),
      w.clock.now
    );
    await enroll(w.db, { limit: 10, sender: await sender(w) }, w.clock.now);
    const rows = await w.db.select().from(personTable).orderBy(personTable.id);
    expect(rows.map((r) => r.data.review_note ?? "")).toEqual([
      "",
      "screened: shared mailbox (name: It Helpdesk)",
      "possible competitor",
    ]);
    expect(await screenPeople(w.db, { dryRun: true })).toEqual([]);
    const enrolled = await w.db
      .select({ personId: enrollmentTable.personId })
      .from(enrollmentTable);
    expect(enrolled.map((e) => e.personId)).toEqual([rows[0]?.id]);
  });
});
