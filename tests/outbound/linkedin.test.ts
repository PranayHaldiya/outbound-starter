import { sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { eventTable } from "#engine/outbound/db.js";
import { tick } from "#engine/outbound/engine/tick.js";
import { enroll, enrollCapacity } from "#engine/outbound/enroll.js";
import { importCsv } from "#engine/outbound/importer.js";
import { approve } from "#engine/outbound/review.js";
import type { AgentDb } from "#lib/grants/config.js";
import {
  addEmailSender,
  addLinkedInSender,
  closeServer,
  csvFile,
  drivers,
  enrollmentState,
  exec,
  pausedUntil,
  person,
  repeat,
  sender,
  touches,
  type World,
  world,
} from "./helpers.js";

afterAll(closeServer);

const setup = async (
  makeDb: () => Promise<AgentDb>,
  opts: Parameters<typeof world>[1] = {}
) => {
  const w = await world(makeDb, opts);
  await addLinkedInSender(w.db);
  await importCsv(w.db, csvFile([person(1)]), w.clock.now);
  w.linkedin.profiles.set("person-1", {
    firstName: "Person",
    networkDistance: "THIRD_DEGREE",
    providerId: "ACo1",
  });
  await enroll(w.db, { limit: 5, sender: await sender(w) }, w.clock.now);
  return w;
};

/** Ticks until nothing is left to do now, moving the clock past pacing gaps. */
const settle = (w: World, ticks = 6) =>
  repeat(ticks, async () => {
    await tick(w.deps, { forceSync: true });
    w.advance(13);
  });

const REVIEWED_ERROR = /reviewed/;

describe.each(drivers)("LinkedIn lane (%s)", (_name, makeDb) => {
  it("resolves, waits for approval, invites, sees the accept, then DMs", async () => {
    const w = await setup(makeDb);

    await settle(w, 2);
    expect(w.linkedin.ops("getProfile")).toHaveLength(1);
    expect(await enrollmentState(w.db, 1)).toBe("resolved");
    const [invite] = await touches(w.db, "invite");
    expect(invite?.state).toBe("planned");
    expect(w.linkedin.ops("invite")).toHaveLength(0);

    await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
    await settle(w, 1);
    expect(w.linkedin.ops("invite")).toEqual([
      { args: ["ACo1", undefined], op: "invite" },
    ]);
    expect(await enrollmentState(w.db, 1)).toBe("invited");

    w.linkedin.pending.clear();
    w.linkedin.profiles.set("person-1", {
      networkDistance: "FIRST_DEGREE",
      providerId: "ACo1",
    });
    await settle(w, 1);
    expect(await enrollmentState(w.db, 1)).toBe("connected");
    const [accepted] = await w.db
      .select({ n: sql<number>`count(*)::int` })
      .from(eventTable)
      .where(sql`${eventTable.type} = 'relation.accepted'`);
    expect(Number(accepted?.n)).toBe(1);

    // DM 1 is planned on the same tick that sees the accept, not hours later.
    const [dm1] = await touches(w.db, "dm1");
    expect(dm1?.state).toBe("planned");
    expect(dm1?.body).toBe(
      "hi person, thanks for connecting. question about company 1."
    );

    await approve(w.db, w.deps.templates, { ids: [dm1?.id ?? 0] }, w.clock.now);
    await settle(w, 1);
    expect(w.linkedin.ops("startChat")[0]?.args.slice(0, 2)).toEqual([
      "CLASSIC_PRIMARY",
      "ACo1",
    ]);
    expect(await enrollmentState(w.db, 1)).toBe("dm1_sent");
  });

  it("sends nothing in a dry run, and leaves the approved touch in place", async () => {
    const w = await setup(makeDb, { live: false });
    await settle(w, 2);
    await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
    await settle(w, 3);
    expect(w.linkedin.ops("invite")).toHaveLength(0);
    expect((await touches(w.db, "invite"))[0]?.state).toBe("approved");
    expect(
      w.logs.some(
        (l) => l.startsWith("DRY RUN would send") && l.includes("invite")
      )
    ).toBe(true);
    expect(await enrollmentState(w.db, 1)).toBe("resolved");
  });

  it("refuses to approve template text while the templates are still drafts", async () => {
    const w = await setup(makeDb, {
      templates: {
        dm1: "x",
        dm2: "y",
        invite_note: "Hi {{first_name}}",
        reviewed: false,
      },
    });
    await settle(w, 2);
    await expect(
      approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now)
    ).rejects.toThrow(REVIEWED_ERROR);
  });

  it("approves an invite with no note while the templates are still drafts", async () => {
    const w = await setup(makeDb, {
      templates: { dm1: "x", dm2: "y", invite_note: null, reviewed: false },
    });
    await settle(w, 2);
    const ids = await approve(
      w.db,
      w.deps.templates,
      { kind: "invite" },
      w.clock.now
    );
    expect(ids).toHaveLength(1);
  });

  it("never resends an invite that timed out, and reconciles it from the pending list", async () => {
    const w = await setup(makeDb);
    await settle(w, 2);
    await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
    w.linkedin.fail.invite = new Error("socket hang up");
    w.linkedin.pending.set("ACo1", { providerId: "ACo1", requestId: "req_x" });
    await tick(w.deps);
    expect((await touches(w.db, "invite"))[0]?.state).toBe("unknown");

    w.advance(70);
    await settle(w, 4);
    expect(w.linkedin.ops("invite")).toHaveLength(1);
    expect((await touches(w.db, "invite"))[0]?.state).toBe("sent");
    expect(await enrollmentState(w.db, 1)).toBe("invited");
  });

  it("pauses the sender on a LinkedIn limit, a day then a week", async () => {
    const w = await setup(makeDb);
    await settle(w, 2);
    await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
    w.linkedin.fail.invite = Object.assign(new Error("Too many requests"), {
      status: 429,
    });
    await tick(w.deps);
    const first = await pausedUntil(w);
    expect((first?.getTime() ?? 0) - w.clock.now.getTime()).toBe(
      24 * 3_600_000
    );
    expect((await touches(w.db, "invite"))[0]?.state).toBe("approved");

    w.advance(25 * 60);
    w.linkedin.fail.invite = Object.assign(new Error("Too many requests"), {
      status: 429,
    });
    await tick(w.deps);
    const second = await pausedUntil(w);
    expect((second?.getTime() ?? 0) - w.clock.now.getTime()).toBe(
      7 * 24 * 3_600_000
    );
  });

  it("stays inside the daily invite cap and working hours", async () => {
    const w = await world(makeDb);
    w.clock.now = new Date("2026-10-28T09:30:00Z");
    await addLinkedInSender(w.db);
    const rows = Array.from({ length: 8 }, (_, i) => person(i + 1));
    await importCsv(w.db, csvFile(rows), w.clock.now);
    for (const [i] of rows.entries()) {
      w.linkedin.profiles.set(`person-${i + 1}`, {
        networkDistance: "SECOND_DEGREE",
        providerId: `ACo${i + 1}`,
      });
    }
    await enroll(w.db, { limit: 8, sender: await sender(w) }, w.clock.now);
    await settle(w, 12);
    await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
    await settle(w, 20);
    expect(w.linkedin.ops("invite")).toHaveLength(5);

    w.clock.now = new Date("2026-10-31T12:00:00Z");
    await settle(w, 5);
    expect(w.linkedin.ops("invite")).toHaveLength(5);
  });

  it("stops LinkedIn and Instantly when the person replies on LinkedIn", async () => {
    const w = await setup(makeDb);
    await addEmailSender(w.db);
    await enroll(
      w.db,
      { limit: 5, sender: await sender(w, "sam-email") },
      w.clock.now
    );
    await exec(
      w.db,
      "UPDATE outbound_enrollment SET state = 'enrolled' WHERE channel = 'email'"
    );

    await settle(w, 2);
    await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
    await settle(w, 1);
    w.linkedin.pending.clear();
    w.linkedin.profiles.set("person-1", {
      networkDistance: "FIRST_DEGREE",
      providerId: "ACo1",
    });
    w.linkedin.chats.push({
      chatId: "chat_ACo1",
      messages: [
        {
          at: new Date(w.clock.now.getTime() + 60_000).toISOString(),
          fromThem: true,
          id: "their1",
          text: "hi",
        },
      ],
      providerId: "ACo1",
    });
    w.advance(5);
    await settle(w, 3);

    expect(await enrollmentState(w.db, 1)).toBe("replied");
    expect(await enrollmentState(w.db, 1, "email")).toBe("replied");
    expect(w.email.blocked).toEqual(["p1@company1.com"]);
    w.advance(20 * 60);
    await settle(w, 3);
    expect(await touches(w.db, "dm1")).toHaveLength(0);
  });

  it("withdraws an invite nobody accepted in 21 days", async () => {
    const w = await setup(makeDb);
    await settle(w, 2);
    await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
    await settle(w, 1);
    w.clock.now = new Date("2026-11-19T12:00:00Z");
    await settle(w, 2);
    expect(w.linkedin.ops("cancelInvite")).toHaveLength(1);
    expect(await enrollmentState(w.db, 1)).toBe("withdrawn");
  });

  it("does nothing at all with the kill switch on", async () => {
    const w = await setup(makeDb);
    w.deps.config.enabled = false;
    await settle(w, 2);
    expect(w.linkedin.ops("getProfile")).toHaveLength(0);
  });
});

describe.each(drivers)("enroll capacity (%s)", (_name, makeDb) => {
  it("enrolls only what a new sender can invite this week, less who is already waiting", async () => {
    const w = await world(makeDb);
    await addLinkedInSender(w.db);
    await importCsv(
      w.db,
      csvFile(Array.from({ length: 40 }, (_, i) => person(i + 1))),
      w.clock.now
    );
    const s = await sender(w);
    expect(await enrollCapacity(w.db, s, w.clock.now)).toBe(35);
    await enroll(w.db, { limit: 10, sender: s }, w.clock.now);
    expect(await enrollCapacity(w.db, s, w.clock.now)).toBe(25);
  });
});
