import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { enrollmentTable, senderTable } from "#engine/outbound/db.js";
import { enrollAcrossSenders } from "#engine/outbound/enroll.js";
import { importCsv } from "#engine/outbound/importer.js";
import { personaOf, routeLeads } from "#engine/outbound/route.js";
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

describe("personaOf", () => {
  it("reads the role from a job title, founders first", () => {
    expect(personaOf("Co-Founder & CEO")).toBe("founder");
    expect(personaOf("Co-founder and CTO")).toBe("founder");
    expect(personaOf("Chief Technology Officer")).toBe("engineering");
    expect(personaOf("VP of Engineering")).toBe("engineering");
    expect(personaOf("Director Of It")).toBe("security");
    expect(personaOf("CISO")).toBe("security");
    expect(personaOf("Chief Operating Officer")).toBe("ops");
    expect(personaOf("Head of Product")).toBe("product");
    expect(personaOf("VP Sales")).toBe("gtm");
    expect(personaOf("Board Member")).toBe("other");
    expect(personaOf("President")).toBe("founder");
    expect(personaOf("President & COO")).toBe("founder");
  });

  it("doesn't read a vice president as a founder", () => {
    expect(personaOf("Vice President Of Engineering")).toBe("engineering");
    expect(personaOf("Senior Vice-President, Operations")).toBe("ops");
    expect(personaOf("Vice President Sales")).toBe("gtm");
    expect(personaOf("Vice President")).toBe("other");
    expect(personaOf(null)).toBe("other");
  });
});

describe("routeLeads", () => {
  const senders = [
    { config: { personas: ["founder", "ops"] }, id: "sam" },
    { config: { personas: ["engineering", "security"] }, id: "alex" },
    { config: { personas: ["engineering", "security"] }, id: "jo" },
  ];

  it("sends each lead to a peer, balancing the engineers by room", () => {
    const split = routeLeads(
      [
        { id: 1, title: "CEO" },
        { id: 2, title: "CTO" },
        { id: 3, title: "VP Engineering" },
        { id: 4, title: "Chief Operating Officer" },
        { id: 5, title: "Head of Platform" },
      ],
      senders,
      new Map([
        ["sam", 5],
        ["alex", 5],
        ["jo", 4],
      ])
    );
    expect(split.get("sam")).toEqual([1, 4]);
    expect(split.get("alex")).toEqual([2, 3]);
    expect(split.get("jo")).toEqual([5]);
  });

  it("gives a lead to whoever has room when its peers are full, and stops when nobody has", () => {
    const split = routeLeads(
      [
        { id: 1, title: "CEO" },
        { id: 2, title: "Founder" },
        { id: 3, title: "CTO" },
        { id: 4, title: "CEO" },
      ],
      senders,
      new Map([
        ["sam", 1],
        ["alex", 1],
        ["jo", 1],
      ])
    );
    expect(split.get("sam")).toEqual([1]);
    expect([
      ...(split.get("alex") ?? []),
      ...(split.get("jo") ?? []),
    ]).toHaveLength(2);
    const placed = [...split.values()].flat();
    expect(placed).not.toContain(4);
  });
});

describe.each(drivers)("enroll --split (%s)", (_name, makeDb) => {
  it("splits leads across senders by persona, one person per company", async () => {
    const w = await world(makeDb);
    await addLinkedInSender(w.db, "sam", { personas: ["founder"] });
    await addLinkedInSender(
      w.db,
      "alex",
      { personas: ["engineering"] },
      { account: "acc_alex" }
    );
    await importCsv(
      w.db,
      csvFile([
        person(1, { job_title: "CEO" }),
        person(2, { job_title: "CTO" }),
        person(3, { job_title: "Co-Founder" }),
        person(4, { job_title: "VP Engineering" }),
        person(5, {
          company: "Company 1",
          domain: "company1.com",
          job_title: "CTO",
        }),
      ]),
      w.clock.now
    );
    const done = await enrollAcrossSenders(
      w.db,
      { senders: [await sender(w, "sam"), await sender(w, "alex")] },
      w.clock.now
    );
    expect(done.get("sam")).toBe(2);
    expect(done.get("alex")).toBe(2);
    const rows = await w.db.select().from(enrollmentTable);
    const bySender = (id: string) =>
      rows
        .filter((r) => r.senderId === id)
        .map((r) => r.personId)
        .sort();
    expect(bySender("sam")).toEqual([1, 3]);
    expect(bySender("alex")).toEqual([2, 4]);
  });

  it("leaves out a paused sender's share when it isn't passed in", async () => {
    const w = await world(makeDb);
    await addLinkedInSender(w.db, "sam", { personas: ["founder"] });
    await addLinkedInSender(
      w.db,
      "alex",
      { personas: ["engineering"] },
      { account: "acc_alex" }
    );
    await w.db
      .update(senderTable)
      .set({ pausedUntil: new Date("9999-12-31T00:00:00Z") })
      .where(eq(senderTable.id, "alex"));
    await importCsv(
      w.db,
      csvFile([
        person(1, { job_title: "CTO" }),
        person(2, { job_title: "CEO" }),
      ]),
      w.clock.now
    );
    const done = await enrollAcrossSenders(
      w.db,
      { senders: [await sender(w, "sam")] },
      w.clock.now
    );
    expect(done.get("sam")).toBe(2);
  });
});
