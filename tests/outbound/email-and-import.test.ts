import { asc, eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { enrollmentTable, personTable } from "#engine/outbound/db.js";
import { tick } from "#engine/outbound/engine/tick.js";
import { enroll } from "#engine/outbound/enroll.js";
import { importCsv, linkedinSlug } from "#engine/outbound/importer.js";
import { approve } from "#engine/outbound/review.js";
import { inSeries } from "#engine/outbound/time.js";
import type { AgentDb } from "#lib/grants/config.js";
import {
  addEmailSender,
  addLinkedInSender,
  closeServer,
  csvFile,
  drivers,
  enrollmentState,
  person,
  repeat,
  sender,
  touches,
  world,
} from "./helpers.js";

afterAll(closeServer);

describe("LinkedIn URLs", () => {
  it("reads every LinkedIn URL shape the CSVs use", () => {
    expect(linkedinSlug("https://www.linkedin.com/in/Jane-Doe/")).toBe(
      "jane-doe"
    );
    expect(linkedinSlug("linkedin.com/in/jane-doe")).toBe("jane-doe");
    expect(linkedinSlug("https://ro.linkedin.com/in/jane-doe?trk=x")).toBe(
      "jane-doe"
    );
    expect(linkedinSlug("https://www.linkedin.com/company/acme")).toBeNull();
  });
});

describe.each(drivers)("import and enroll (%s)", (_name, makeDb) => {
  it("updates on re-import instead of duplicating", async () => {
    const w = await world(makeDb);
    const file = csvFile([person(1), person(2)]);
    expect(await importCsv(w.db, file, w.clock.now)).toMatchObject({
      added: 2,
      updated: 0,
    });
    expect(await importCsv(w.db, file, w.clock.now)).toMatchObject({
      added: 0,
      updated: 2,
    });
  });

  it("enrolls one person per company, best tier first, and skips flagged rows", async () => {
    const w = await world(makeDb);
    await addLinkedInSender(w.db);
    await importCsv(
      w.db,
      csvFile([
        person(1, { tier: "C-it-owner" }),
        person(2, { tier: "A-just-raised" }),
        person(3, { domain: "company2.com", tier: "A-just-raised" }),
        person(4, {
          review_note: "possible competitor",
          tier: "D-exec-funded",
        }),
      ]),
      w.clock.now
    );
    await enroll(w.db, { limit: 10, sender: await sender(w) }, w.clock.now);
    const enrolled = await w.db
      .select({ fullName: personTable.fullName })
      .from(enrollmentTable)
      .innerJoin(personTable, eq(personTable.id, enrollmentTable.personId))
      .orderBy(asc(enrollmentTable.id));
    expect(enrolled.map((r) => r.fullName)).toEqual([
      "Person 2 Example",
      "Person 1 Example",
    ]);
  });

  it("lets the same person be on LinkedIn and email", async () => {
    const w = await world(makeDb);
    await addLinkedInSender(w.db);
    await addEmailSender(w.db);
    await importCsv(w.db, csvFile([person(1)]), w.clock.now);
    await inSeries(["alex", "sam-email"], async (id) => {
      expect(
        await enroll(
          w.db,
          { limit: 5, sender: await sender(w, id) },
          w.clock.now
        )
      ).toHaveLength(1);
    });
  });
});

const emailSetup = async (makeDb: () => Promise<AgentDb>, budget?: number) => {
  const w = await world(makeDb, { budget });
  await addEmailSender(w.db);
  await addLinkedInSender(w.db);
  await importCsv(
    w.db,
    csvFile([1, 2, 3, 4].map((i) => person(i))),
    w.clock.now
  );
  for (const i of [1, 2, 3, 4]) {
    w.linkedin.profiles.set(`person-${i}`, {
      networkDistance: "SECOND_DEGREE",
      providerId: `ACo${i}`,
    });
  }
  await inSeries(["sam-email", "alex"], async (id) => {
    await enroll(w.db, { limit: 10, sender: await sender(w, id) }, w.clock.now);
  });
  return w;
};

describe.each(drivers)("email lane (%s)", (_name, makeDb) => {
  it("adds approved leads in one batch and records their lead ids", async () => {
    const w = await emailSetup(makeDb);
    await tick(w.deps);
    expect(
      (await touches(w.db, "email_add")).every((t) => t.state === "planned")
    ).toBe(true);
    await approve(w.db, w.deps.templates, { kind: "email_add" }, w.clock.now);
    await tick(w.deps);
    expect(w.email.added.map((l) => l.email)).toEqual([
      "p1@company1.com",
      "p2@company2.com",
      "p3@company3.com",
      "p4@company4.com",
    ]);
    expect(w.email.added[0]).toMatchObject({
      company_name: "Company 1",
      first_name: "Person",
      website: "company1.com",
    });
    expect(await enrollmentState(w.db, 1, "email")).toBe("enrolled");
  });

  it("never uploads past our Instantly contact budget", async () => {
    const w = await emailSetup(makeDb, 2);
    await tick(w.deps);
    await approve(w.db, w.deps.templates, { kind: "email_add" }, w.clock.now);
    await repeat(3, async () => {
      await tick(w.deps);
      w.advance(15);
    });
    expect(w.email.added).toHaveLength(2);
  });

  it("an email reply stops LinkedIn for that person; an auto-reply does not", async () => {
    const w = await emailSetup(makeDb);
    await tick(w.deps);
    await approve(w.db, w.deps.templates, { kind: "email_add" }, w.clock.now);
    await tick(w.deps);
    w.email.replies = [
      { at: w.clock.now.toISOString(), id: "e1", leadEmail: "p1@company1.com" },
      {
        at: w.clock.now.toISOString(),
        id: "e2",
        isAutoReply: true,
        leadEmail: "p2@company2.com",
      },
    ];
    w.advance(20);
    await tick(w.deps, { forceSync: true });
    expect(await enrollmentState(w.db, 1, "linkedin")).toBe("replied");
    expect(await enrollmentState(w.db, 2, "linkedin")).not.toBe("replied");
    expect(w.email.blocked).toEqual([]);
  });

  it("a bounce drops email but LinkedIn carries on", async () => {
    const w = await emailSetup(makeDb);
    await tick(w.deps);
    await approve(w.db, w.deps.templates, { kind: "email_add" }, w.clock.now);
    await tick(w.deps);
    w.email.statuses = [{ email: "p3@company3.com", status: -1 }];
    w.advance(20);
    await tick(w.deps, { forceSync: true });
    expect(await enrollmentState(w.db, 3, "email")).toBe("bounced");
    expect(await enrollmentState(w.db, 3, "linkedin")).not.toBe("stopped");
  });
});
