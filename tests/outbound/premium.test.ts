import { sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import {
  enrollmentTable,
  eventTable,
  kvGet,
  personTable,
  senderTable,
} from "#engine/outbound/db.js";
import { tick } from "#engine/outbound/engine/tick.js";
import { enroll } from "#engine/outbound/enroll.js";
import { importCsv } from "#engine/outbound/importer.js";
import { approve } from "#engine/outbound/review.js";
import type { AgentDb } from "#lib/grants/config.js";
import {
  addLinkedInSender,
  closeServer,
  csvFile,
  drivers,
  enrollmentState,
  exec,
  FakeDrafter,
  FakeSlack,
  person,
  repeat,
  sender,
  touches,
  type World,
  world,
} from "./helpers.js";

afterAll(closeServer);

interface Lead {
  readonly canInmail?: boolean;
  readonly network?: string;
  readonly open?: boolean;
  readonly tier?: string;
}

const setup = async (
  makeDb: () => Promise<AgentDb>,
  lead: Lead = {},
  opts: { drafter?: boolean; premium?: boolean } = {}
): Promise<World> => {
  const w = await world(makeDb);
  if (opts.drafter) {
    w.deps.drafter = new FakeDrafter();
  }
  await addLinkedInSender(w.db);
  if (opts.premium === false) {
    await exec(w.db, "UPDATE outbound_sender SET premium = false");
  }
  await importCsv(
    w.db,
    csvFile([person(1, { tier: lead.tier ?? "A-just-raised" })]),
    w.clock.now
  );
  w.linkedin.profiles.set("person-1", {
    canSendInmail: lead.canInmail ?? false,
    firstName: "Person",
    isOpenProfile: lead.open ?? false,
    networkDistance: lead.network ?? "THIRD_DEGREE",
    providerId: "ACo1",
  });
  await enroll(w.db, { limit: 5, sender: await sender(w) }, w.clock.now);
  return w;
};

const settle = (w: World, ticks = 2) =>
  repeat(ticks, async () => {
    await tick(w.deps, { forceSync: true });
    w.advance(13);
  });

/** Moves the clock to a weekday noon `days` after Wednesday 2026-10-28. */
const dayAfter = (w: World, days: number) => {
  w.clock.now = new Date(Date.UTC(2026, 9, 28 + days, 12));
};

const inmailAt = async (w: World) => {
  const [row] = await w.db
    .select({ at: enrollmentTable.inmailAt })
    .from(enrollmentTable);
  return row?.at ?? null;
};

describe.each(drivers)("Premium (%s)", (_name, makeDb) => {
  it("sends an Open Profile a free InMail instead of an invite, then follows up with a connection request", async () => {
    const w = await setup(makeDb, { canInmail: true, open: true });
    await settle(w);
    expect(await touches(w.db, "invite")).toHaveLength(0);
    const [inmail] = await touches(w.db, "inmail");
    expect(inmail?.state).toBe("planned");

    await approve(w.db, w.deps.templates, { kind: "inmail" }, w.clock.now);
    await settle(w, 1);
    expect(w.linkedin.ops("startInmail")).toHaveLength(1);
    expect(w.linkedin.ops("inmailCredits")).toHaveLength(0);
    expect(await enrollmentState(w.db, 1)).toBe("dm1_sent");
    expect(await inmailAt(w)).not.toBeNull();

    // LinkedIn takes no second message in an InMail thread, so the follow-up is a connection request.
    dayAfter(w, 5);
    await settle(w, 1);
    expect(await touches(w.db, "dm2")).toHaveLength(0);
    const [invite] = await touches(w.db, "invite");
    expect(invite?.state).toBe("planned");

    await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
    await settle(w, 1);
    expect(w.linkedin.ops("invite")).toHaveLength(1);
    expect(await enrollmentState(w.db, 1)).toBe("invited");

    // They accept: the follow-up message is due four days on, in a new chat with a connection.
    w.linkedin.pending.clear();
    w.linkedin.profiles.set("person-1", {
      networkDistance: "FIRST_DEGREE",
      providerId: "ACo1",
    });
    await settle(w, 1);
    expect(await enrollmentState(w.db, 1)).toBe("dm1_sent");
    dayAfter(w, 12);
    await settle(w, 1);
    const [dm2] = await touches(w.db, "dm2");
    expect(dm2?.state).toBe("planned");
    await approve(w.db, w.deps.templates, { kind: "dm2" }, w.clock.now);
    await settle(w, 1);
    expect(w.linkedin.ops("sendMessage")).toHaveLength(0);
    expect(w.linkedin.ops("startChat")).toHaveLength(1);
    expect(await enrollmentState(w.db, 1)).toBe("dm2_sent");
  });

  it("invites an Open Profile when the account has no Premium", async () => {
    const w = await setup(
      makeDb,
      { canInmail: true, open: true },
      { premium: false }
    );
    await settle(w);
    expect(await touches(w.db, "inmail")).toHaveLength(0);
    expect(await touches(w.db, "invite")).toHaveLength(1);
  });

  it("sends an A-tier lead one paid InMail after ten days unaccepted, and withdraws at day 21", async () => {
    const w = await setup(makeDb, { canInmail: true });
    await settle(w);
    await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
    await settle(w, 1);
    expect(await enrollmentState(w.db, 1)).toBe("invited");

    dayAfter(w, 9);
    await settle(w, 1);
    expect(await touches(w.db, "inmail_paid")).toHaveLength(0);

    dayAfter(w, 12);
    await settle(w, 1);
    const [paid] = await touches(w.db, "inmail_paid");
    expect(paid?.state).toBe("planned");
    await approve(w.db, w.deps.templates, { kind: "inmail_paid" }, w.clock.now);
    await settle(w, 1);
    expect(w.linkedin.ops("inmailCredits")).toHaveLength(1);
    expect(w.linkedin.ops("startInmail")).toHaveLength(1);
    expect(await enrollmentState(w.db, 1)).toBe("invited");

    dayAfter(w, 22);
    await settle(w, 1);
    const [withdraw] = await touches(w.db, "withdraw");
    expect(withdraw).toBeDefined();
    await settle(w, 1);
    expect(await enrollmentState(w.db, 1)).toBe("withdrawn");
  });

  it("keeps a reserve of InMail credits", async () => {
    const w = await setup(makeDb, { canInmail: true });
    w.linkedin.credits = 3;
    await settle(w);
    await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
    await settle(w, 1);
    dayAfter(w, 12);
    await settle(w, 1);
    await approve(w.db, w.deps.templates, { kind: "inmail_paid" }, w.clock.now);
    await settle(w, 1);
    expect(w.linkedin.ops("startInmail")).toHaveLength(0);
    const [paid] = await touches(w.db, "inmail_paid");
    expect(paid?.state).toBe("skipped");
    expect(paid?.error).toContain("reserve");
    expect(await enrollmentState(w.db, 1)).toBe("invited");
  });

  it("gives tier C no paid InMail", async () => {
    const w = await setup(makeDb, { canInmail: true, tier: "C-it-owner" });
    await settle(w);
    await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
    await settle(w, 1);
    dayAfter(w, 12);
    await settle(w, 1);
    expect(await touches(w.db, "inmail_paid")).toHaveLength(0);
  });

  it("moves to the follow-up when they accept after a paid InMail", async () => {
    const w = await setup(makeDb, { canInmail: true });
    await settle(w);
    await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
    await settle(w, 1);
    dayAfter(w, 12);
    await settle(w, 1);
    await approve(w.db, w.deps.templates, { kind: "inmail_paid" }, w.clock.now);
    await settle(w, 1);
    w.linkedin.pending.clear();
    w.linkedin.profiles.set("person-1", {
      networkDistance: "FIRST_DEGREE",
      providerId: "ACo1",
    });
    dayAfter(w, 13);
    await settle(w, 1);
    expect(await enrollmentState(w.db, 1)).toBe("dm1_sent");
    expect(await touches(w.db, "dm1")).toHaveLength(0);
  });

  it("drafts a note for an A-tier invite and none for tier C", async () => {
    const a = await setup(makeDb, {}, { drafter: true });
    await settle(a);
    const [noted] = await touches(a.db, "invite");
    expect(noted?.body).toBe("invite draft for Person");
    expect(noted?.bodySource).toBe("ai");

    const c = await setup(makeDb, { tier: "C-it-owner" }, { drafter: true });
    await settle(c);
    const [bare] = await touches(c.db, "invite");
    expect(bare?.body).toBeNull();
  });

  it("waits a tick instead of using worse text when the drafter fails", async () => {
    const w = await setup(
      makeDb,
      { network: "FIRST_DEGREE" },
      { drafter: true }
    );
    (w.deps.drafter as FakeDrafter).failures = 1;
    await settle(w);
    expect(await touches(w.db, "dm1")).toHaveLength(0);
    await settle(w, 1);
    const [dm1] = await touches(w.db, "dm1");
    expect(dm1?.body).toBe("dm1_existing draft for Person");
  });
});

describe.each(drivers)("Account checks (%s)", (_name, makeDb) => {
  it("leaves someone the sender already talks to out of the sequence", async () => {
    const w = await setup(makeDb, { network: "FIRST_DEGREE" });
    w.linkedin.theyWrite(
      "ACo1",
      "Good catching up last month",
      new Date("2026-09-20T10:00:00Z")
    );
    await settle(w);
    expect(await enrollmentState(w.db, 1)).toBe("stopped");
    expect(await touches(w.db, "dm1")).toHaveLength(0);
    const [history] = await w.db
      .select()
      .from(eventTable)
      .where(sql`${eventTable.type} = 'linkedin.history'`);
    expect(history).toBeDefined();
  });

  it("holds a follow-up when they wrote back since the last sync, then stops", async () => {
    const w = await setup(makeDb, { network: "FIRST_DEGREE" });
    await settle(w);
    await approve(w.db, w.deps.templates, { kind: "dm1" }, w.clock.now);
    await settle(w, 1);
    expect(await enrollmentState(w.db, 1)).toBe("dm1_sent");

    dayAfter(w, 5);
    await tick(w.deps);
    await approve(w.db, w.deps.templates, { kind: "dm2" }, w.clock.now);
    w.linkedin.theyWrite("ACo1", "Sure, send me times", w.clock.now);
    await exec(w.db, "DELETE FROM outbound_kv WHERE key LIKE 'sync:%'");
    await exec(
      w.db,
      `INSERT INTO outbound_kv (key, value) VALUES ('sync:chats:alex', '${w.clock.now.toISOString()}'), ('sync:invites:alex', '${w.clock.now.toISOString()}')`
    );
    await tick(w.deps);
    expect(w.linkedin.ops("sendMessage")).toHaveLength(0);
    const [dm2] = await touches(w.db, "dm2");
    expect(dm2?.error).toContain("wrote back");

    await settle(w, 2);
    expect(w.linkedin.ops("sendMessage")).toHaveLength(0);
    expect(await enrollmentState(w.db, 1)).toBe("replied");
  });

  it("sends a planned note-carrying invite without its note once Premium is gone", async () => {
    const w = await setup(makeDb, {}, { drafter: true });
    await settle(w);
    const [planned] = await touches(w.db, "invite");
    expect(planned?.body).toBe("invite draft for Person");
    await exec(w.db, "UPDATE outbound_sender SET premium = false");
    await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
    await settle(w, 2);
    expect(w.linkedin.ops("invite")).toEqual([
      { args: ["ACo1", undefined], op: "invite" },
    ]);
    const [sentInvite] = await touches(w.db, "invite");
    expect(sentInvite?.state).toBe("sent");
    expect(sentInvite?.body).toBeNull();
  });

  it("swaps a planned free InMail for an invite once Premium is gone", async () => {
    const w = await setup(makeDb, { canInmail: true, open: true });
    await settle(w);
    const [inmail] = await touches(w.db, "inmail");
    expect(inmail?.state).toBe("planned");
    await exec(w.db, "UPDATE outbound_sender SET premium = false");
    await approve(w.db, w.deps.templates, { kind: "inmail" }, w.clock.now);
    await settle(w, 2);
    expect(w.linkedin.ops("startInmail")).toHaveLength(0);
    const [skipped] = await touches(w.db, "inmail");
    expect(skipped?.state).toBe("skipped");
    expect(await enrollmentState(w.db, 1)).toBe("resolved");
    expect(await touches(w.db, "invite")).toHaveLength(1);
  });

  it("reads each sender's own profile once a day and follows LinkedIn's Premium flag", async () => {
    const w = await setup(makeDb);
    const slack = new FakeSlack();
    w.deps.review = { approvers: new Set(["USAM"]), channel: "COUT", slack };
    w.linkedin.profiles.set("me", {
      isPremium: false,
      providerId: "ACoSELF",
    });
    await settle(w, 1);
    const [row] = await w.db.select().from(senderTable);
    expect(row?.premium).toBe(false);
    expect(
      slack.posts().filter((p) => p.text.includes("no longer has Premium"))
    ).toHaveLength(1);
    const reads = () =>
      w.linkedin.ops("getProfile").filter((c) => c.args[0] === "me").length;
    expect(reads()).toBe(1);
    await settle(w, 3);
    expect(reads()).toBe(1);

    w.linkedin.profiles.set("me", { isPremium: true, providerId: "ACoSELF" });
    w.advance(25 * 60);
    await settle(w, 1);
    const [again] = await w.db.select().from(senderTable);
    expect(again?.premium).toBe(true);
    expect(
      slack.posts().filter((p) => p.text.includes("now has Premium"))
    ).toHaveLength(1);
  });
  it("reads InMail credits and profile views every six hours, keeping only our leads", async () => {
    const w = await setup(makeDb);
    w.deps.review = {
      approvers: new Set(["USAM"]),
      channel: "COUT",
      slack: new FakeSlack(),
    };
    w.linkedin.credits = 7;
    w.linkedin.views = {
      total: 12,
      viewers: [
        {
          providerId: null,
          publicId: "person-1",
          seenAt: new Date("2026-10-27T12:00:00Z"),
        },
        { providerId: "ACoStranger", publicId: "someone-else", seenAt: null },
      ],
    };
    const stats = async () =>
      JSON.parse((await kvGet(w.db, "stats:alex")) ?? "{}");
    const [lead] = await w.db.select({ id: personTable.id }).from(personTable);

    await settle(w, 1);
    const first = await stats();
    expect(first.inmail.credits).toBe(7);
    expect(first.views.total).toBe(12);
    expect(first.views.leads).toEqual([
      { personId: lead?.id, seenAt: "2026-10-27T12:00:00.000Z" },
    ]);
    const reads = () => w.linkedin.ops("profileViews").length;
    expect(reads()).toBe(1);

    await settle(w, 3);
    expect(reads()).toBe(1);

    w.advance(7 * 60);
    w.linkedin.credits = 6;
    w.linkedin.fail.profileViews = new Error("LinkedIn timed out");
    await settle(w, 1);
    const later = await stats();
    expect(reads()).toBe(2);
    expect(later.inmail.credits).toBe(6);
    expect(later.views.total).toBe(12);
  });
});
