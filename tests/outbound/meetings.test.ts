import { eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import {
  ensureOutboundSchema,
  eventTable,
  inboundTable,
  type MeetingRow,
  meetingTable,
  personTable,
  rowsOf,
  type SenderConfig,
  touchTable,
} from "#engine/outbound/db.js";
import { executeDue } from "#engine/outbound/engine/execute.js";
import {
  applyBooking,
  callWith,
  dropMeeting,
  freeTimesFor,
  leadsBooked,
  stillFree,
} from "#engine/outbound/engine/meetings.js";
import { tick } from "#engine/outbound/engine/tick.js";
import { enroll } from "#engine/outbound/enroll.js";
import { importCsv } from "#engine/outbound/importer.js";
import { buildDigest } from "#engine/outbound/review/alerts.js";
import { approve, editBody } from "#engine/outbound/review.js";
import type { AgentDb } from "#lib/grants/config.js";
import {
  addLinkedInSender,
  closeServer,
  csvFile,
  drivers,
  enrollmentState,
  exec,
  FakeCal,
  FakeDrafter,
  FakeSlack,
  FakeSorter,
  person,
  repeat,
  sender,
  touches,
  type World,
  world,
} from "./helpers.js";

afterAll(closeServer);

const CAL: SenderConfig["cal"] = {
  event: "15min",
  user_id: "77",
  username: "sam-lee",
};
const LINK = "cal.com/sam-lee/15min";
/** When the fake calendar's bookings were made, unless a test says otherwise. */
const BOOKED = "2026-10-28T15:00:00.000Z";
const START = "2026-10-30T15:00:00.000Z";

interface Setup extends World {
  cal: FakeCal;
  drafter: FakeDrafter;
  slack: FakeSlack;
}

/** Alex's LinkedIn has sent DM 1 to each person given; Sam has the calendar. Now 14:00 on 28 October. */
const setup = async (
  makeDb: () => Promise<AgentDb>,
  people: Record<string, string>[] = [person(1)]
): Promise<Setup> => {
  const w = await world(makeDb);
  const cal = new FakeCal();
  const drafter = new FakeDrafter();
  const slack = new FakeSlack();
  w.deps.cal = cal;
  w.deps.drafter = drafter;
  w.deps.sorter = new FakeSorter();
  await addLinkedInSender(w.db, "alex", { slack_channel: "C_ALEX" });
  await addLinkedInSender(
    w.db,
    "sam",
    { cal: CAL, slack_channel: "C_DEV" },
    { account: "acc_sam" }
  );
  await exec(
    w.db,
    "UPDATE outbound_sender SET owner = 'Sam Lee' WHERE id = 'sam'"
  );
  await importCsv(w.db, csvFile(people), w.clock.now);
  for (const i of people.keys()) {
    w.linkedin.profiles.set(`person-${i + 1}`, {
      firstName: "Person",
      networkDistance: "FIRST_DEGREE",
      providerId: `ACo${i + 1}`,
    });
  }
  await enroll(w.db, { limit: 5, sender: await sender(w) }, w.clock.now);
  await repeat(2 * people.length, async () => {
    await tick(w.deps, { forceSync: true });
    w.advance(13);
  });
  await approve(w.db, w.deps.templates, { kind: "dm1" }, w.clock.now);
  await repeat(people.length, async () => {
    await tick(w.deps, { forceSync: true });
    w.advance(13);
  });
  w.clock.now = new Date("2026-10-28T14:00:00Z");
  // Posts only from here on.
  w.deps.review = {
    approvers: ["USAM"],
    channel: "C_ALL",
    slack,
  };
  return { ...w, cal, drafter, slack };
};

/** Puts the second lead at the first one's company. */
const sameCompany = (w: World) =>
  exec(w.db, "UPDATE outbound_person SET company_id = 1 WHERE id = 2");

const meetings = (w: World): Promise<MeetingRow[]> =>
  w.db.select().from(meetingTable).orderBy(meetingTable.id);

const callEvents = async (w: World) =>
  (
    await w.db
      .select()
      .from(eventTable)
      .where(sql`${eventTable.type} LIKE 'meeting.%'`)
      .orderBy(eventTable.id)
  ).map((e) => e.type);

const callPosts = (w: Setup) =>
  [...w.slack.messages.values()]
    .filter((m) => m.text.includes("· call*"))
    .map((m) => ({ channel: m.channel, text: m.text }));

/** Reads the calendar as the next tick would. */
const look = async (w: Setup, at = "2026-10-28T16:00:00Z") => {
  w.clock.now = new Date(at);
  await tick(w.deps, { forceSync: true });
};

/** Our side wrote them this, on 28 October at 14:30 unless told. */
const weWrote = (
  w: World,
  text: string,
  opts: { at?: string; personId?: number; sender?: string } = {}
) =>
  exec(
    w.db,
    `INSERT INTO outbound_message (channel, sender_id, person_id, message_id, from_them, text, sent_at, seen_at, via)
     VALUES ('linkedin', '${opts.sender ?? "alex"}', ${opts.personId ?? 1}, 'm${Math.random()}', false, '${text}', '${opts.at ?? "2026-10-28T14:30:00Z"}', now(), 'read')`
  );

describe.each(drivers)("calls leads book (%s)", (_name, makeDb) => {
  it("stops a lead who booked, by their email, and tells their sender's channel", async () => {
    const w = await setup(makeDb);
    expect(await enrollmentState(w.db, 1)).toBe("dm1_sent");
    w.cal.put({
      attendees: [{ email: "p1@company1.com", name: "Someone <!channel>" }],
      bookedAt: BOOKED,
      uid: "u1",
    });
    await look(w);

    const [meeting] = await meetings(w);
    expect(meeting).toMatchObject({
      hostId: "sam",
      matchedBy: "email",
      personId: 1,
      senderId: "alex",
      status: "booked",
      uid: "u1",
    });
    expect(meeting?.startAt.toISOString()).toBe(START);
    // Done, not replied: what they write later is still seen and answered.
    expect(await enrollmentState(w.db, 1)).toBe("done");
    const [lead] = await w.db.select().from(personTable);
    expect(lead).toMatchObject({
      repliedAt: null,
      stopReason: "meeting_booked",
    });
    const [post, ...more] = callPosts(w);
    expect(more).toHaveLength(0);
    expect(post?.channel).toBe("C_ALEX");
    expect(post?.text).toContain("booked a call with Sam");
    expect(post?.text).toContain("<!date^1793372400^");
    expect(post?.text).not.toContain("<!channel>");
    expect(post?.text).not.toContain("Not them?");

    // The same booking again changes and says nothing.
    await look(w, "2026-10-28T18:00:00Z");
    expect(await meetings(w)).toHaveLength(1);
    expect(await callEvents(w)).toEqual(["meeting.booked"]);
    expect(callPosts(w)).toHaveLength(1);
  });

  it("sends nothing more, but answers what they write afterwards knowing of the call", async () => {
    const w = await setup(makeDb);
    w.cal.put({
      attendees: [{ email: "p1@company1.com" }],
      bookedAt: BOOKED,
      uid: "u1",
    });
    await look(w);
    w.clock.now = new Date("2026-11-03T16:00:00Z");
    await tick(w.deps, { forceSync: true });
    expect(await touches(w.db, "dm2")).toHaveLength(0);

    w.clock.now = new Date("2026-10-29T10:00:00Z");
    w.linkedin.theyWrite("ACo1", "just booked, see you then", w.clock.now);
    w.advance(30);
    await tick(w.deps, { forceSync: true });
    expect(await enrollmentState(w.db, 1)).toBe("replied");
    expect(await touches(w.db, "reply")).toHaveLength(1);
    expect(w.drafter.asked.at(-1)).toMatchObject({
      call: {
        host: "Sam Lee",
        state: "booked",
        when: "Fri, Oct 30 at 11:00 AM New York time",
      },
      kind: "reply",
    });
    expect(w.drafter.asked.at(-1)?.free).toBeUndefined();
  });

  it("stops the rest of their company", async () => {
    const w = await setup(makeDb, [person(1), person(2)]);
    await sameCompany(w);
    w.cal.put({
      attendees: [{ email: "p1@company1.com" }],
      bookedAt: BOOKED,
      uid: "u1",
    });
    await look(w);
    expect(await enrollmentState(w.db, 1)).toBe("done");
    expect(await enrollmentState(w.db, 2)).toBe("stopped");
  });

  it("writes a waiting answer again, knowing of the call", async () => {
    const w = await setup(makeDb);
    w.linkedin.theyWrite("ACo1", "sounds fun", w.clock.now);
    w.drafter.next = { body: `want to grab 15 min? ${LINK}` };
    w.advance(13);
    await tick(w.deps, { forceSync: true });
    const [answer] = await touches(w.db, "reply");
    expect(answer?.state).toBe("planned");
    w.drafter.next = { body: "see you friday" };
    w.cal.put({
      attendees: [{ email: "p1@company1.com" }],
      bookedAt: BOOKED,
      uid: "u1",
    });
    await look(w);
    expect(await touches(w.db, "reply")).toMatchObject([
      { error: "they booked a call", state: "skipped" },
      { body: "see you friday", state: "planned" },
    ]);
    expect(w.drafter.asked.at(-1)?.call?.state).toBe("booked");
    expect(await enrollmentState(w.db, 1)).toBe("replied");
    expect(callPosts(w)[0]?.text).toContain(
      `The waiting answer (#${answer?.id}) is written again, knowing of the call.`
    );
  });

  it.each([
    ["closes", `15 min? ${LINK}`, "skipped"],
    ["keeps", "what are you building?", "planned"],
  ])(
    "%s a person's own waiting answer that says %s",
    async (_, body, state) => {
      const w = await setup(makeDb);
      w.linkedin.theyWrite("ACo1", "sounds fun", w.clock.now);
      w.advance(13);
      await tick(w.deps, { forceSync: true });
      const [answer] = await touches(w.db, "reply");
      await editBody(w.db, answer?.id ?? 0, body);
      w.cal.put({
        attendees: [{ email: "p1@company1.com" }],
        bookedAt: BOOKED,
        uid: "u1",
      });
      await look(w);
      expect(await touches(w.db, "reply")).toMatchObject([{ body, state }]);
      const note = `Closed the waiting answer with a booking link (#${answer?.id}).`;
      expect(callPosts(w)[0]?.text.includes(note)).toBe(state === "skipped");
    }
  );

  it("stores nothing about a booking that is nobody's", async () => {
    const w = await setup(makeDb);
    w.cal.put({ bookedAt: BOOKED, uid: "friend" });
    w.cal.put({
      attendees: [{ email: "sam@acme.com", name: "Person 1 Example" }],
      bookedAt: BOOKED,
      uid: "ours",
    });
    w.cal.put({
      attendees: [{ email: "p1@company1.com" }],
      bookedAt: BOOKED,
      status: "cancelled",
      uid: "gone",
    });
    w.cal.put({
      attendees: [{ email: "p1@company1.com" }],
      bookedAt: BOOKED,
      status: "pending",
      uid: "asked",
    });
    await look(w);
    expect(await meetings(w)).toHaveLength(0);
    expect(await callEvents(w)).toEqual([]);
    expect(await enrollmentState(w.db, 1)).toBe("dm1_sent");
  });

  it("matches by company domain: the only one written to there, or the one with that name", async () => {
    const w = await setup(makeDb, [
      person(1, { full_name: "Ana Silva" }),
      person(2, { full_name: "Bob Stone" }),
    ]);
    await sameCompany(w);
    const at = (email: string, name: string, uid: string) =>
      w.cal.put({ attendees: [{ email, name }], bookedAt: BOOKED, uid });
    // Two were written to and neither has this name.
    at("zed@company1.com", "Zed Kay", "u0");
    expect(
      (await leadsBooked(w.deps, await sender(w, "sam"), new Date(0))).leads
    ).toEqual([]);
    at("bobby@company1.com", "Bob", "u1");
    await look(w);
    expect(await meetings(w)).toMatchObject([
      { matchedBy: "company domain", personId: 2, uid: "u1" },
    ]);
    expect(callPosts(w)[0]?.text).toContain(
      `Booked as "Bob" with an email at their company. Not them? Run: outbound meetings drop `
    );
  });

  it("says a colleague booked when only their company matches, and never goes by a shared domain alone", async () => {
    const w = await setup(makeDb, [
      person(1, { full_name: "Ana Silva" }),
      person(2, { domain: "berkeley.edu", full_name: "Bob Stone" }),
    ]);
    w.cal.put({
      attendees: [{ email: "zed@company1.com", name: "Zed Kay" }],
      bookedAt: BOOKED,
      uid: "u1",
    });
    w.cal.put({
      attendees: [{ email: "amy@berkeley.edu", name: "Amy Wu" }],
      bookedAt: BOOKED,
      uid: "u2",
    });
    await look(w);
    expect(await meetings(w)).toMatchObject([{ personId: 1, uid: "u1" }]);
    expect(
      await callWith(w.deps, { fullName: "Ana Silva", id: 1 }, "UTC")
    ).toMatchObject({ colleague: true, state: "booked" });
  });

  it("matches a full name only for someone written to, and only when there is one", async () => {
    const w = await setup(makeDb, [
      person(1, { full_name: "José María Pérez" }),
      person(2, { full_name: "Sam Lee" }),
      person(3, { full_name: "Sam Lee" }),
    ]);
    const host = await sender(w, "sam");
    const who = async (name: string) => {
      w.cal.all.clear();
      w.cal.put({
        attendees: [{ email: "x@gmail.com", name }],
        bookedAt: BOOKED,
        uid: "u",
      });
      const { leads } = await leadsBooked(w.deps, host, new Date(0));
      return leads.map((l) => `${l.personId} ${l.by}`);
    };
    expect(await who("Jose Perez")).toEqual(["1 full name"]);
    expect(await who("Jose Gomez")).toEqual([]);
    expect(await who("Sam Lee")).toEqual([]);
    expect(await who("Jose")).toEqual([]);
    // A lead nobody has written to yet.
    await exec(w.db, "UPDATE outbound_touch SET state = 'planned'");
    await exec(w.db, "DELETE FROM outbound_message");
    expect(await who("Jose Perez")).toEqual([]);
  });

  it("matches a first name only for the one lead who was just sent the link", async () => {
    const w = await setup(makeDb, [
      person(1, { full_name: "Nehemia Kaaya" }),
      person(2, { full_name: "Vir S." }),
      person(3, { full_name: "Ana Silva" }),
    ]);
    const host = await sender(w, "sam");
    const who = async (name: string, bookedAt = BOOKED) => {
      w.cal.all.clear();
      w.cal.put({
        attendees: [{ email: "x@gmail.com", name }],
        bookedAt,
        uid: "u",
      });
      const { leads } = await leadsBooked(w.deps, host, new Date(0));
      return leads.map((l) => `${l.personId} ${l.by}`);
    };
    expect(await who("Nehemia")).toEqual([]);
    await weWrote(w, `grab 15 min with dev? ${LINK}`);
    await weWrote(w, `or ${LINK.toUpperCase()}`, { personId: 2 });
    expect(await who("nehemia")).toEqual(["1 first name"]);
    expect(await who("Vir Sharma")).toEqual(["2 first name"]);
    expect(await who("Vir Rao")).toEqual([]);
    expect(await who("Ana")).toEqual([]);
    // Booked before the link went out, or long after.
    expect(await who("Nehemia", "2026-10-28T14:29:00.000Z")).toEqual([]);
    expect(await who("Nehemia", "2026-11-12T00:00:00.000Z")).toEqual([]);
    // Two people by that name were sent it.
    await exec(
      w.db,
      "UPDATE outbound_person SET full_name = 'Nehemia O' WHERE id = 3"
    );
    await weWrote(w, LINK, { personId: 3 });
    expect(await who("Nehemia")).toEqual([]);
  });

  it("goes to the sender who sent the link, and says how it was matched", async () => {
    const w = await setup(makeDb, [person(1, { full_name: "Nehemia Kaaya" })]);
    await addLinkedInSender(
      w.db,
      "jo",
      { slack_channel: "C_JO" },
      { account: "acc_y" }
    );
    await weWrote(w, `talk to dev? ${LINK}`, { sender: "jo" });
    await weWrote(w, "hi again", { at: "2026-10-28T14:50:00Z" });
    w.cal.put({
      attendees: [{ email: "x@gmail.com", name: "Nehemia" }],
      bookedAt: BOOKED,
      uid: "u1",
    });
    await look(w);
    expect(await meetings(w)).toMatchObject([
      { matchedBy: "first name", senderId: "jo" },
    ]);
    const [post] = callPosts(w);
    expect(post?.channel).toBe("C_JO");
    expect(post?.text).toContain('Matched by first name: booked as "Nehemia"');
  });

  it("follows a moved call through every move, and a cancelled one", async () => {
    const w = await setup(makeDb);
    w.cal.put({
      attendees: [{ email: "p1@company1.com" }],
      bookedAt: BOOKED,
      uid: "a",
    });
    await look(w);
    w.cal.put({ movedTo: "b", status: "cancelled", uid: "a" });
    w.cal.put({
      attendees: [{ email: "p1@company1.com" }],
      bookedAt: "2026-10-28T16:30:00.000Z",
      movedFrom: "a",
      movedTo: "c",
      status: "cancelled",
      uid: "b",
    });
    w.cal.put({
      attendees: [{ email: "p1@company1.com" }],
      bookedAt: "2026-10-28T17:00:00.000Z",
      changedBy: "guest",
      end: "2026-11-02T18:15:00.000Z",
      movedFrom: "b",
      start: "2026-11-02T18:00:00.000Z",
      uid: "c",
    });
    await look(w, "2026-10-28T18:00:00Z");
    const [moved, ...more] = await meetings(w);
    expect(more).toHaveLength(0);
    expect(moved).toMatchObject({ status: "booked", uid: "c" });
    expect(moved?.startAt.toISOString()).toBe("2026-11-02T18:00:00.000Z");
    expect(callPosts(w).at(-1)?.text).toContain("moved their call with Sam to");
    // An old event about a booking it replaced changes nothing.
    await look(w, "2026-10-28T19:00:00Z");
    expect(await callEvents(w)).toEqual(["meeting.booked", "meeting.moved"]);

    w.cal.put({ changedBy: "host", status: "cancelled", uid: "c" });
    await look(w, "2026-10-28T20:00:00Z");
    expect((await meetings(w))[0]?.status).toBe("cancelled");
    expect(callPosts(w).at(-1)?.text).toContain("Sam cancelled the call with");
    const lead = { fullName: "Person 1 Example", id: 1 };
    expect((await callWith(w.deps, lead, "UTC"))?.state).toBe("cancelled");
    await look(w, "2026-10-28T21:00:00Z");
    expect(await callEvents(w)).toHaveLength(3);
  });

  it("stores a call from before the calendar was first read without a note", async () => {
    const w = await setup(makeDb);
    w.cal.put({
      attendees: [{ email: "p1@company1.com" }],
      bookedAt: "2026-10-20T11:00:00.000Z",
      end: "2026-10-21T11:15:00.000Z",
      start: "2026-10-21T11:00:00.000Z",
      uid: "old",
    });
    await look(w);
    expect(await meetings(w)).toMatchObject([{ senderId: null, uid: "old" }]);
    expect(callPosts(w)).toHaveLength(0);
    expect(await enrollmentState(w.db, 1)).toBe("done");
    const lead = { fullName: "Person 1 Example", id: 1 };
    expect((await callWith(w.deps, lead, "UTC"))?.state).toBe("past");
  });

  it("forgets a call a person says isn't theirs, and takes another lead by hand", async () => {
    const w = await setup(makeDb, [person(1), person(2)]);
    const booking = w.cal.put({
      attendees: [{ email: "p1@company1.com", name: "Friend" }],
      bookedAt: BOOKED,
      uid: "u1",
    });
    await look(w);
    const [first] = await meetings(w);
    expect(await dropMeeting(w.deps, first?.id ?? 0)).toBe(true);
    expect(await dropMeeting(w.deps, 999)).toBe(false);
    const lead = { fullName: "Person 1 Example", id: 1 };
    expect(await callWith(w.deps, lead, "UTC")).toBeUndefined();
    w.cal.put({ status: "cancelled", uid: "u1" });
    await look(w, "2026-10-28T17:00:00Z");
    expect((await meetings(w))[0]?.status).toBe("wrong");
    expect(callPosts(w)).toHaveLength(1);

    await applyBooking(
      w.deps,
      await sender(w, "sam"),
      { ...booking, status: "accepted" },
      2
    );
    expect(await meetings(w)).toMatchObject([
      { matchedBy: "hand", personId: 2, status: "booked", uid: "u1" },
    ]);
    expect(await enrollmentState(w.db, 2)).toBe("done");
  });

  it("never holds sends because the calendar can't be read, and tries again", async () => {
    const w = await setup(makeDb);
    w.cal.error = new Error("Cal is down");
    w.clock.now = new Date("2026-10-28T16:00:00Z");
    const report = await tick(w.deps);
    expect(report.sync.errors).toEqual(["calendar of sam: Cal is down"]);
    expect(report.sync.failed).toEqual([]);
    w.cal.error = undefined;
    w.cal.put({
      attendees: [{ email: "p1@company1.com" }],
      bookedAt: BOOKED,
      uid: "u1",
    });
    w.advance(5);
    await tick(w.deps);
    expect(await meetings(w)).toHaveLength(1);
  });

  it("reads the calendar every 15 minutes, hourly once the webhook works", async () => {
    const w = await setup(makeDb);
    const reads = () =>
      w.cal.reads.filter((r) => r.startsWith("changed since")).length;
    await tick(w.deps, { forceSync: true });
    const start = reads();
    w.advance(14);
    await tick(w.deps);
    expect(reads()).toBe(start);
    w.advance(1);
    await tick(w.deps);
    expect(reads()).toBe(start + 1);
    // Each read begins an hour before the last one.
    expect(w.cal.reads.at(-1)).toBe("changed since 2026-10-28T13:00:00.000Z");

    await ingest(w, { id: "e1", uid: "friend" });
    w.advance(16);
    await tick(w.deps);
    expect(reads()).toBe(start + 1);
    w.advance(45);
    await tick(w.deps);
    expect(reads()).toBe(start + 2);
  });

  it("offers free times in the lead's own day, and only when their zone is known", async () => {
    const w = await setup(makeDb);
    w.cal.free = [
      "2026-10-28T20:00:00.000Z",
      "2026-10-29T11:30:00.000Z",
      "2026-10-29T13:00:00.000Z",
      "2026-10-29T13:15:00.000Z",
      "2026-10-30T23:30:00.000Z",
      "2026-10-31T00:30:00.000Z",
    ];
    const from = await sender(w);
    const lead = { timezone: "America/New_York" };
    expect(
      await freeTimesFor(w.deps, { timezone: null }, from)
    ).toBeUndefined();
    const free = await freeTimesFor(w.deps, lead, from);
    expect(free).toEqual({
      host: "Sam Lee",
      link: LINK,
      times: [
        { at: "2026-10-29T13:00:00.000Z", day: "Thu, Oct 29", time: "9:00 AM" },
        { at: "2026-10-30T23:30:00.000Z", day: "Fri, Oct 30", time: "7:30 PM" },
      ],
      zone: "New York",
    });
    w.cal.error = new Error("Cal is down");
    expect(await freeTimesFor(w.deps, lead, from)).toBeUndefined();
    // The link still shows what is free, so a calendar that is down doesn't stop an answer.
    expect(await stillFree(w.deps, ["2026-10-29T13:00:00.000Z"], "alex")).toBe(
      true
    );
  });

  it("writes an answer again when a time it names is taken by the time it goes out", async () => {
    const w = await setup(makeDb);
    await exec(
      w.db,
      "UPDATE outbound_person SET timezone = 'America/New_York'"
    );
    w.cal.free = ["2026-10-30T14:00:00.000Z", "2026-10-30T15:00:00.000Z"];
    w.drafter.next = {
      body: `friday 11am new york time? ${LINK}`,
      times: ["2026-10-30T15:00:00.000Z"],
    };
    w.linkedin.theyWrite("ACo1", "sure, when?", w.clock.now);
    w.advance(13);
    await tick(w.deps, { forceSync: true });
    expect(w.drafter.asked.at(-1)?.free?.times).toHaveLength(2);
    const [answer] = await touches(w.db, "reply");
    expect(answer?.times).toEqual(["2026-10-30T15:00:00.000Z"]);
    await approve(
      w.db,
      w.deps.templates,
      { ids: [answer?.id ?? 0] },
      w.clock.now
    );
    w.cal.free = ["2026-10-30T14:00:00.000Z"];
    w.drafter.next = {
      body: `friday 10am new york time? ${LINK}`,
      times: ["2026-10-30T14:00:00.000Z"],
    };
    w.advance(13);
    const report = await executeDue(w.deps);
    expect(report).toMatchObject({ sent: 0, skipped: 1 });
    expect((await touches(w.db, "reply"))[0]).toMatchObject({
      error: "a time it names is taken",
      state: "skipped",
    });
    await tick(w.deps, { forceSync: true });
    const answers = await touches(w.db, "reply");
    expect(answers).toHaveLength(2);
    expect(answers[1]).toMatchObject({
      state: "planned",
      times: ["2026-10-30T14:00:00.000Z"],
    });
    // Still free this time, so it goes.
    await approve(
      w.db,
      w.deps.templates,
      { ids: [answers[1]?.id ?? 0] },
      w.clock.now
    );
    w.advance(13);
    expect(await executeDue(w.deps)).toMatchObject({ sent: 1 });
  });

  it("sends a person's own text whatever times it names", async () => {
    const w = await setup(makeDb);
    w.cal.free = ["2026-10-30T15:00:00.000Z"];
    w.drafter.next = { times: ["2026-10-30T15:00:00.000Z"] };
    w.linkedin.theyWrite("ACo1", "sure, when?", w.clock.now);
    w.advance(13);
    await tick(w.deps, { forceSync: true });
    const [answer] = await touches(w.db, "reply");
    const id = answer?.id ?? 0;
    await editBody(w.db, id, "friday 11? i moved something");
    await approve(w.db, w.deps.templates, { ids: [id] }, w.clock.now);
    w.cal.free = [];
    w.advance(13);
    expect(await executeDue(w.deps)).toMatchObject({ sent: 1, skipped: 0 });
  });

  it("puts calls in the digest", async () => {
    const w = await setup(makeDb);
    const digest = async () =>
      w.deps.review ? await buildDigest(w.deps, w.deps.review) : "";
    expect(await digest()).not.toContain("Calls:");
    w.cal.put({
      attendees: [{ email: "p1@company1.com" }],
      bookedAt: BOOKED,
      uid: "u1",
    });
    await look(w);
    expect(await digest()).toContain(
      "Calls: 1 booked · next: Person 1 Example with Sam <!date^1793372400^"
    );
    const [meeting] = await meetings(w);
    await dropMeeting(w.deps, meeting?.id ?? 0);
    expect(await digest()).not.toContain("Calls:");
  });

  /** What the public receiver does with a signed Cal event. */
  const ingest = async (
    w: World,
    e: { account?: string; id: string; uid: string }
  ): Promise<string> => {
    const result = await w.db.execute(
      sql`SELECT outbound_ingest('cal', ${e.id}, 'booking.created', ${e.account ?? "77"}, NULL, NULL, ${JSON.stringify({ uid: e.uid })}::jsonb) AS r`
    );
    return rowsOf<{ r: string }>(result)[0]?.r ?? "";
  };

  it("acts on a webhook event at once, and forgets one about nobody's booking", async () => {
    const w = await setup(makeDb);
    await tick(w.deps, { forceSync: true });
    w.advance(1);
    w.cal.put({
      attendees: [{ email: "p1@company1.com" }],
      bookedAt: BOOKED,
      uid: "u1",
    });
    w.cal.put({ bookedAt: BOOKED, uid: "friend" });
    expect(await ingest(w, { account: "78", id: "e0", uid: "u1" })).toBe(
      "unknown_account"
    );
    expect(await ingest(w, { id: "e1", uid: "u1" })).toBe("stored");
    expect(await ingest(w, { id: "e1", uid: "u1" })).toBe("duplicate");
    expect(await ingest(w, { id: "e2", uid: "friend" })).toBe("stored");
    expect(await ingest(w, { id: "e3", uid: "deleted" })).toBe("stored");
    await tick(w.deps);
    expect(await meetings(w)).toMatchObject([{ personId: 1, uid: "u1" }]);
    const kept = await w.db.select().from(inboundTable);
    expect(kept).toMatchObject([
      { eventId: "e1", payload: { uid: "u1" }, personId: null },
    ]);
    expect(kept[0]?.processedAt).not.toBeNull();
  });

  it("keeps a webhook event until the calendar can be read", async () => {
    const w = await setup(makeDb);
    await tick(w.deps, { forceSync: true });
    w.cal.put({
      attendees: [{ email: "p1@company1.com" }],
      bookedAt: BOOKED,
      uid: "u1",
    });
    w.cal.error = new Error("Cal is down");
    await ingest(w, { id: "e1", uid: "u1" });
    await tick(w.deps);
    expect((await w.db.select().from(inboundTable))[0]).toMatchObject({
      attempts: 1,
      processedAt: null,
    });
    w.cal.error = undefined;
    w.advance(2);
    await tick(w.deps);
    expect(await meetings(w)).toHaveLength(1);
  });

  it("widens the event table of a database made before Cal", async () => {
    const w = await setup(makeDb);
    await exec(
      w.db,
      "ALTER TABLE outbound_inbound DROP CONSTRAINT outbound_inbound_source_check"
    );
    await exec(
      w.db,
      "ALTER TABLE outbound_inbound ADD CONSTRAINT outbound_inbound_source_check CHECK (source IN ('unipile', 'x'))"
    );
    // The schema step runs once per handle.
    await repeat(2, () => ensureOutboundSchema(Object.create(w.db)));
    expect(await ingest(w, { id: "e1", uid: "u1" })).toBe("stored");
    const [touch] = await w.db
      .select({ times: touchTable.times })
      .from(touchTable)
      .where(eq(touchTable.id, 1));
    expect(touch?.times).toBeNull();
  });
});
