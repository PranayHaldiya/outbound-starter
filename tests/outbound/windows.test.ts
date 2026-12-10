import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { senderTable } from "#engine/outbound/db.js";
import { executeDue } from "#engine/outbound/engine/execute.js";
import { planTouches } from "#engine/outbound/engine/plan.js";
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
  exec,
  person,
  repeat,
  sender,
  type World,
  world,
} from "./helpers.js";

afterAll(closeServer);

const EAST = "New York, New York, United States";
const WEST = "Seattle, Washington, United States";
const EUROPE = "Berlin, Berlin, Germany";

/**
 * Three leads (New York, Seattle, Berlin) with approved invites, worked by a sender in India whose
 * window is read in each lead's own time zone.
 */
const threeLeads = async (
  makeDb: () => Promise<AgentDb>,
  opts: {
    caps?: { invites?: number };
    live?: boolean;
    locations?: string[];
  } = {}
): Promise<World> => {
  const w = await world(makeDb, { live: opts.live ?? false });
  await addLinkedInSender(
    w.db,
    "alex",
    { caps: opts.caps, window: { mode: "lead" } },
    { timezone: "Asia/Kolkata" }
  );
  const locations = opts.locations ?? [EAST, WEST, EUROPE];
  await importCsv(
    w.db,
    csvFile(locations.map((loc, i) => person(i + 1, { person_location: loc }))),
    w.clock.now
  );
  await enroll(w.db, { limit: 10, sender: await sender(w) }, w.clock.now);
  await exec(w.db, "UPDATE outbound_person SET provider_id = 'ACo' || id");
  await exec(w.db, "UPDATE outbound_enrollment SET state = 'resolved'");
  await planTouches(w.deps);
  await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
  return w;
};

const NAME = /→ (Person \d)/;

/** Who a dry run would invite at one moment. */
const wouldInvite = async (w: World, iso: string) => {
  w.clock.now = new Date(iso);
  const r = await executeDue(w.deps);
  return {
    names: r.dryRun.map((l) => NAME.exec(l)?.[1]),
    waiting: r.waiting,
  };
};

describe.each(drivers)("send windows (%s)", (_name, makeDb) => {
  it("sends each invite inside its lead's own working hours", async () => {
    const w = await threeLeads(makeDb);
    expect(await wouldInvite(w, "2026-10-28T14:00:00Z")).toEqual({
      names: ["Person 1", "Person 3"],
      waiting: 1,
    });
    expect(await wouldInvite(w, "2026-10-28T17:00:00Z")).toEqual({
      names: ["Person 1", "Person 2"],
      waiting: 1,
    });
    expect(await wouldInvite(w, "2026-10-28T23:00:00Z")).toEqual({
      names: ["Person 2"],
      waiting: 2,
    });
    expect(await wouldInvite(w, "2026-10-29T07:30:00Z")).toEqual({
      names: [],
      waiting: 3,
    });
  });

  it("reads the lead's weekday, not the sender's", async () => {
    const w = await threeLeads(makeDb);
    expect((await wouldInvite(w, "2026-10-30T23:00:00Z")).names).toEqual([
      "Person 2",
    ]);
    expect((await wouldInvite(w, "2026-10-31T16:00:00Z")).names).toEqual([]);
  });

  it("sends an approved answer to a lead's reply at any hour, weekends too", async () => {
    const w = await threeLeads(makeDb);
    await exec(
      w.db,
      "UPDATE outbound_touch SET kind = 'reply', body = 'thanks!' WHERE enrollment_id = (SELECT min(id) FROM outbound_enrollment)"
    );
    // Saturday 16:00 UTC: no lead's working day is on, so invites wait and the answer goes.
    expect(await wouldInvite(w, "2026-10-31T16:00:00Z")).toEqual({
      names: ["Person 1"],
      waiting: 2,
    });
  });

  it("reads the sender's own hours in sender mode", async () => {
    const w = await threeLeads(makeDb);
    await w.db
      .update(senderTable)
      .set({
        config: { window: { hours: [9, 17], mode: "sender" } },
        timezone: "UTC",
      })
      .where(eq(senderTable.id, "alex"));
    expect((await wouldInvite(w, "2026-10-28T14:00:00Z")).names).toEqual([
      "Person 1",
      "Person 2",
      "Person 3",
    ]);
    expect((await wouldInvite(w, "2026-10-29T07:30:00Z")).names).toEqual([]);
  });

  it("sends live only to leads inside their window, and Berlin the next morning", async () => {
    const w = await threeLeads(makeDb, { live: true });
    w.clock.now = new Date("2026-10-28T17:00:00Z");
    await repeat(6, async () => {
      await tick(w.deps);
      w.advance(13);
    });
    expect(w.linkedin.ops("invite").map((c) => c.args[0])).toEqual([
      "ACo1",
      "ACo2",
    ]);
    w.clock.now = new Date("2026-10-29T09:00:00Z");
    await tick(w.deps);
    expect(w.linkedin.ops("invite").map((c) => c.args[0])).toEqual([
      "ACo1",
      "ACo2",
      "ACo3",
    ]);
  });

  it("counts the daily cap on the sender's own day", async () => {
    const w = await threeLeads(makeDb, {
      caps: { invites: 1 },
      live: true,
      locations: [EAST, EAST, EAST],
    });
    w.clock.now = new Date("2026-10-28T17:00:00Z");
    await repeat(3, async () => {
      await tick(w.deps);
      w.advance(13);
    });
    expect(w.linkedin.ops("invite")).toHaveLength(1);
    w.clock.now = new Date("2026-10-28T19:00:00Z");
    await tick(w.deps);
    expect(w.linkedin.ops("invite")).toHaveLength(2);
  });

  it("reads LinkedIn only while a watched lead's working day is on", async () => {
    const w = await threeLeads(makeDb, { live: true, locations: [EUROPE] });
    await exec(
      w.db,
      "UPDATE outbound_enrollment SET state = 'invited', invited_at = '2026-10-27T10:00:00Z'"
    );
    w.clock.now = new Date("2026-10-28T20:00:00Z");
    await tick(w.deps);
    expect(w.linkedin.ops("listSentInvites")).toHaveLength(0);
    w.clock.now = new Date("2026-10-29T10:00:00Z");
    await tick(w.deps);
    expect(w.linkedin.ops("listSentInvites")).toHaveLength(1);
  });
});
