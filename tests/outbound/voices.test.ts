import { afterAll, describe, expect, it } from "vitest";
import {
  draftPrompt,
  inPersonMetro,
  schoolTie,
} from "#engine/outbound/copy/draft.js";
import { inSenderCase } from "#engine/outbound/copy/voices.js";
import { getPerson } from "#engine/outbound/db.js";
import { enroll, enrollAcrossSenders } from "#engine/outbound/enroll.js";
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

const DEV_SCHOOL = { name: "State University", region: "Texas" };

afterAll(closeServer);

describe.each(drivers)("sender voices (%s)", (_name, makeDb) => {
  it("gives each sender its own tone notes, and the InMail names the sender, not Sam", async () => {
    const w = await world(makeDb);
    await addLinkedInSender(w.db, "sam");
    await addLinkedInSender(
      w.db,
      "alex",
      { voice: "Alex Kim, engineer at Acme" },
      { account: "acc_alex" }
    );
    await addLinkedInSender(w.db, "nobody", {}, { account: "acc_nobody" });
    await importCsv(w.db, csvFile([person(1)]), w.clock.now);
    const lead = await getPerson(w.db, 1);
    if (!lead) {
      throw new Error("no lead");
    }
    const prompt = async (id: string) =>
      draftPrompt({
        company: undefined,
        kind: "inmail",
        person: lead,
        sender: await sender(w, id),
      });

    const dev = await prompt("sam");
    expect(dev.system).toContain("Acme's co-founder and CEO");

    const alex = await prompt("alex");
    expect(alex.system).toContain("Alex Kim, engineer at Acme");
    expect(alex.system).toContain("friendly and direct");
    expect(alex.system).not.toContain("Acme's co-founder and CEO");
    expect(alex.prompt).not.toContain("Sam, co-founder");

    const nobody = await prompt("nobody");
    expect(nobody.system).not.toContain("tone only");
  });
});

describe.each(drivers)("in-person offers (%s)", (_name, makeDb) => {
  it("lets a sender offer coffee or a visit only to leads in its own metro, in DM 1, a follow-up or a reply", async () => {
    const w = await world(makeDb);
    await addLinkedInSender(w.db, "sam", { home_metro: "NYC" });
    await addLinkedInSender(w.db, "alex", {}, { account: "acc_alex" });
    await importCsv(
      w.db,
      csvFile([person(1, { metro: "nyc " }), person(2, { metro: "Boston" })]),
      w.clock.now
    );
    const nyc = await getPerson(w.db, 1);
    const boston = await getPerson(w.db, 2);
    if (!(nyc && boston)) {
      throw new Error("no leads");
    }
    const prompt = async (
      id: string,
      lead: typeof nyc,
      kind: "dm2" | "reply" | "dm1" | "invite" | "inmail"
    ) =>
      (
        await draftPrompt({
          company: undefined,
          kind,
          person: lead,
          sender: await sender(w, id),
        })
      ).prompt;

    const offers = await Promise.all(
      (["dm1", "dm2", "reply"] as const).map(async (kind) => ({
        boston: await prompt("sam", boston, kind),
        local: await prompt("sam", nyc, kind),
        otherSender: await prompt("alex", nyc, kind),
      }))
    );
    for (const { boston: far, local, otherSender } of offers) {
      expect(local).toContain("IN PERSON: The sender lives in the NYC area");
      expect(local).toContain("coffee");
      expect(far).not.toContain("IN PERSON");
      expect(otherSender).not.toContain("IN PERSON");
    }
    const openers = await Promise.all(
      (["invite", "inmail"] as const).map((kind) => prompt("sam", nyc, kind))
    );
    for (const opener of openers) {
      expect(opener).not.toContain("IN PERSON");
    }
    expect(inPersonMetro({ person: nyc, sender: await sender(w, "sam") })).toBe(
      "NYC"
    );
  });
});

describe("lowercase senders", () => {
  it("writes Sam's, Alex's and Jo's messages in lowercase, and nobody else's", () => {
    for (const id of ["sam", "alex", "jo"]) {
      expect(inSenderCase(id, "Hey Ada, Congrats!")).toBe("hey ada, congrats!");
    }
    expect(inSenderCase("someone", "Hey Ada")).toBe("Hey Ada");
  });
});

describe.each(drivers)("school ties (%s)", (_name, makeDb) => {
  it("lets Sam say he went to State University to Texas leads only, and keeps NYC on the coffee line", async () => {
    const w = await world(makeDb);
    await addLinkedInSender(w.db, "sam", {
      home_metro: "NYC",
      school: DEV_SCHOOL,
    });
    await addLinkedInSender(w.db, "alex", {}, { account: "acc_alex" });
    await importCsv(
      w.db,
      csvFile([
        person(1, { metro: "", person_location: "Austin, Texas" }),
        person(2, { metro: "Dallas" }),
        person(3, {
          metro: "Virginia (not DC)",
          person_location: "Arlington, VA",
        }),
        person(4, { metro: "NYC" }),
      ]),
      w.clock.now
    );
    const leads = await Promise.all(
      [1, 2, 3, 4].map((id) => getPerson(w.db, id))
    );
    const [austin, dallas, arlington, nyc] = leads;
    if (!(austin && dallas && arlington && nyc)) {
      throw new Error("no leads");
    }
    const dev = await sender(w, "sam");
    const alex = await sender(w, "alex");
    expect(schoolTie({ person: austin, sender: dev })).toEqual(DEV_SCHOOL);
    expect(schoolTie({ person: dallas, sender: dev })).toEqual(DEV_SCHOOL);
    expect(schoolTie({ person: arlington, sender: dev })).toBeUndefined();
    expect(schoolTie({ person: austin, sender: alex })).toBeUndefined();

    const kinds = ["invite", "dm1", "dm2", "reply", "inmail"] as const;
    const prompts = await Promise.all(
      kinds.map(async (kind) => ({
        far: (
          await draftPrompt({
            company: undefined,
            kind,
            person: arlington,
            sender: dev,
          })
        ).prompt,
        nyc: (
          await draftPrompt({
            company: undefined,
            kind,
            person: nyc,
            sender: dev,
          })
        ).prompt,
        texas: (
          await draftPrompt({
            company: undefined,
            kind,
            person: austin,
            sender: dev,
          })
        ).prompt,
      }))
    );
    for (const p of prompts) {
      expect(p.texas).toContain(
        "TIE: The sender went to State University and the lead is in Texas"
      );
      expect(p.far).not.toContain("TIE:");
      expect(p.nyc).not.toContain("TIE:");
    }
  });
});

describe.each(drivers)("lead segments (%s)", (_name, makeDb) => {
  it("stamps the segment at enrollment and gives each segment its own lines from config", async () => {
    const w = await world(makeDb);
    await addLinkedInSender(w.db, "alex", {}, { account: "acc_alex" });
    await importCsv(
      w.db,
      csvFile([person(1), person(2), person(3)]),
      w.clock.now
    );
    const alex = await sender(w, "alex");
    await enroll(
      w.db,
      { limit: 1, personIds: [1], segment: "gtm", sender: alex },
      w.clock.now
    );
    await enroll(
      w.db,
      { limit: 1, personIds: [2], segment: "founders", sender: alex },
      w.clock.now
    );
    await enroll(w.db, { limit: 1, personIds: [3], sender: alex }, w.clock.now);
    const [gtm, smb, plain] = await Promise.all(
      [1, 2, 3].map((id) => getPerson(w.db, id))
    );
    if (!(gtm && smb && plain)) {
      throw new Error("no leads");
    }
    expect(gtm.data.segment).toBe("gtm");
    expect(smb.data.segment).toBe("founders");
    expect(plain.data.segment).toBeUndefined();

    const prompt = async (lead: typeof gtm, kind: "dm1" | "dm2" | "invite") =>
      (
        await draftPrompt({
          company: undefined,
          kind,
          person: lead,
          sender: alex,
        })
      ).prompt;
    expect(await prompt(gtm, "dm1")).toContain("SEGMENT: go-to-market");
    expect(await prompt(gtm, "invite")).toContain("SEGMENT: go-to-market");
    expect(await prompt(smb, "dm1")).toContain("SEGMENT: founders");
    expect(await prompt(smb, "invite")).not.toContain("SEGMENT:");
    expect(await prompt(plain, "dm1")).not.toContain("SEGMENT:");
  });
});

describe.each(drivers)("split enrollment by id (%s)", (_name, makeDb) => {
  it("enrolls only the ids it was given when splitting across senders", async () => {
    const w = await world(makeDb);
    await addLinkedInSender(w.db, "alex", {}, { account: "acc_alex" });
    await addLinkedInSender(w.db, "jo", {}, { account: "acc_jo" });
    await importCsv(
      w.db,
      csvFile([1, 2, 3, 4, 5, 6].map((n) => person(n))),
      w.clock.now
    );
    const done = await enrollAcrossSenders(
      w.db,
      {
        limit: 10,
        personIds: [4, 5],
        segment: "smb",
        senders: [await sender(w, "alex"), await sender(w, "jo")],
      },
      w.clock.now
    );
    expect([...done.values()].reduce((a, b) => a + b, 0)).toBe(2);
    const people = await Promise.all(
      [1, 4, 5].map((id) => getPerson(w.db, id))
    );
    expect(people.map((p) => p?.data.segment)).toEqual([
      undefined,
      "smb",
      "smb",
    ]);
  });
});
