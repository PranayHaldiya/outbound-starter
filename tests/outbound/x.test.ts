import { eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { scriptFor, xCalls } from "#engine/outbound/channels/calls.js";
import { draftProblem, draftPrompt } from "#engine/outbound/copy/draft.js";
import {
  eventTable,
  getSender,
  personTable,
  senderTable,
} from "#engine/outbound/db.js";
import { tick } from "#engine/outbound/engine/tick.js";
import { enroll } from "#engine/outbound/enroll.js";
import { importCsv, xHandle } from "#engine/outbound/importer.js";
import { approve } from "#engine/outbound/review.js";
import type { AgentDb } from "#lib/grants/config.js";
import {
  addLinkedInSender,
  addXSender,
  closeServer,
  csvFile,
  drivers,
  enrollmentState,
  FakeDrafter,
  FakeSlack,
  FakeSorter,
  repeat,
  sender,
  touches,
  type World,
  world,
} from "./helpers.js";

afterAll(closeServer);

const DAY = 24 * 60;
/** From the Wednesday the world starts on, five days later is a Monday inside the send window. */

const daysAgo = (w: World, days: number): string =>
  new Date(w.clock.now.getTime() - days * DAY * 60_000).toISOString();

const lead = (i: number, extra: Record<string, string> = {}) => ({
  company: `Build ${i}`,
  domain: `build${i}.dev`,
  full_name: `Founder ${i}`,
  job_title: "Founder",
  segment: "founders",
  tier: "A",
  x_handle: `@Founder_${i}`,
  ...extra,
});

/** One X lead with the given profile, enrolled on Sam's X account. */
const setup = async (
  makeDb: () => Promise<AgentDb>,
  profile: { dmOpen?: boolean; lastPostDaysAgo?: number; postDaysAgo?: number },
  opts: Parameters<typeof world>[1] & {
    sender?: Parameters<typeof addXSender>[2];
  } = {}
) => {
  const w = await world(makeDb, opts);
  w.deps.drafter = new FakeDrafter();
  await addXSender(w.db, "sam-x", opts.sender);
  await importCsv(w.db, csvFile([lead(1)]), w.clock.now);
  w.x.users.set("founder_1", {
    dmOpen: profile.dmOpen,
    id: "u1",
    lastPostAt: daysAgo(w, profile.lastPostDaysAgo ?? 2),
    username: "Founder_1",
  });
  w.x.posts.set("u1", [
    {
      at: daysAgo(w, profile.postDaysAgo ?? 3),
      id: "p1",
      text: "shipped our agent memory layer today",
    },
  ]);
  await enroll(
    w.db,
    { limit: 5, sender: await sender(w, "sam-x") },
    w.clock.now
  );
  return w;
};

const settle = (w: World, ticks = 3) =>
  repeat(ticks, async () => {
    await tick(w.deps, { forceSync: true });
    w.advance(13);
  });

const approveKind = (w: World, kind: string) =>
  approve(w.db, w.deps.templates, { kind }, w.clock.now);

const LINK_ERROR = /link/;
const SS_FIRST =
  "hey founder, saw you're building something new! are you raising soon? would love to hear what you're working on";

describe.each(drivers)("X lane (%s)", (_name, makeDb) => {
  it("reads the profile, DMs after approval, follows up a week later", async () => {
    const w = await setup(makeDb, { dmOpen: true });
    await settle(w, 2);
    expect(w.x.ops("user")).toEqual([{ args: ["founder_1"], op: "user" }]);
    expect(await enrollmentState(w.db, 1, "x")).toBe("resolved");
    const [dm1] = await touches(w.db, "x_dm1");
    expect(dm1?.state).toBe("planned");
    expect(dm1?.body).toBe(SS_FIRST);
    expect(dm1?.bodySource).toBe("fixed");
    const drafter = w.deps.drafter as FakeDrafter;
    expect(drafter.asked).toHaveLength(0);
    expect(w.x.ops("sendDm")).toHaveLength(0);

    await approveKind(w, "x_dm1");
    await settle(w, 1);
    expect(w.x.ops("sendDm")).toEqual([
      { args: ["u1", SS_FIRST], op: "sendDm" },
    ]);
    expect(await enrollmentState(w.db, 1, "x")).toBe("dm1_sent");
    const [sentDm] = await touches(w.db, "x_dm1");
    expect(sentDm?.result).toMatchObject({
      id: "conv_u1",
      x_api: ["directMessages.sendToParticipant"],
      x_cents: 1.5,
    });
    const [resolve] = await touches(w.db, "resolve");
    expect(resolve?.result).toMatchObject({ dm_open: true, route: "dm" });

    w.advance(5 * DAY);
    await settle(w, 1);
    // The founders segment waits a week for the follow-up, not four days.
    expect(await touches(w.db, "x_dm2")).toEqual([]);
    w.advance(3 * DAY);
    await settle(w, 1);
    const [dm2] = await touches(w.db, "x_dm2");
    expect(dm2?.state).toBe("planned");
    expect(drafter.asked[0]?.profile?.xPosts?.[0]?.id).toBe("p1");
    expect(drafter.asked[0]?.thread?.[0]?.text).toBe(SS_FIRST);
    await approveKind(w, "x_dm2");
    await settle(w, 1);
    expect(w.x.ops("sendDm")).toHaveLength(2);
    expect(await enrollmentState(w.db, 1, "x")).toBe("dm2_sent");

    w.advance(8 * DAY);
    await settle(w, 1);
    expect(await enrollmentState(w.db, 1, "x")).toBe("done");
  });

  it("pauses DM reads for a while after X says 429, instead of asking on every tick", async () => {
    const w = await setup(makeDb, { dmOpen: true });
    await settle(w, 2);
    await approveKind(w, "x_dm1");
    await settle(w, 1);
    w.advance(5 * 60);
    w.x.fail.dmEvents = new Error("The app answered 429 Too Many Requests.");
    const before = w.x.ops("dmEvents").length;
    await tick(w.deps, { forceSync: true });
    expect(w.x.ops("dmEvents").length).toBe(before + 1);
    w.advance(5);
    await tick(w.deps, { forceSync: true });
    expect(w.x.ops("dmEvents").length).toBe(before + 1);
    w.advance(20);
    await tick(w.deps, { forceSync: true });
    expect(w.x.ops("dmEvents").length).toBe(before + 2);
  });

  it("suggests a comment by hand when their DMs are closed: no X call, one card, no follow-up", async () => {
    const w = await setup(makeDb, { dmOpen: false });
    const slack = new FakeSlack();
    w.deps.review = { approvers: new Set(["U1"]), channel: "COUT", slack };
    await w.db
      .update(senderTable)
      .set({
        config: sql`${senderTable.config} || '{"slack_channel":"CDEV"}'::jsonb`,
      })
      .where(eq(senderTable.id, "sam-x"));
    await settle(w, 2);
    const [reply] = await touches(w.db, "x_reply");
    expect(reply?.state).toBe("skipped");
    expect(reply?.error).toContain("comment by hand");
    expect(w.x.ops("replyToPost")).toEqual([]);
    expect(w.x.ops("sendDm")).toHaveLength(0);
    const cards = slack
      .posts()
      .filter((p) => p.text.includes("X · comment by hand"));
    expect(cards).toHaveLength(1);
    expect(cards[0]?.channel).toBe("CDEV");
    expect(cards[0]?.text).toContain("https://x.com/");
    expect(cards[0]?.text).not.toContain("React ✅");
    expect(await enrollmentState(w.db, 1, "x")).toBe("post_replied");

    w.advance(8 * DAY);
    await settle(w, 2);
    expect(await enrollmentState(w.db, 1, "x")).toBe("done");
    expect(await touches(w.db, "x_dm2")).toHaveLength(0);
    expect(w.x.ops("replyToPost")).toEqual([]);
  });

  it("posts comment cards once a day from 09:00 in the sender's zone, ten at most", async () => {
    const w = await world(makeDb);
    w.deps.drafter = new FakeDrafter();
    const slack = new FakeSlack();
    w.deps.review = { approvers: new Set(["U1"]), channel: "COUT", slack };
    await addXSender(w.db, "sam-x", { slack_channel: "CDEV" });
    await w.db
      .update(senderTable)
      .set({ timezone: "America/Sao_Paulo" })
      .where(eq(senderTable.id, "sam-x"));
    const leads = Array.from({ length: 12 }, (_, i) => lead(i + 1));
    await importCsv(w.db, csvFile(leads), w.clock.now);
    for (let i = 1; i <= 12; i += 1) {
      w.x.users.set(`founder_${i}`, {
        dmOpen: false,
        id: `u${i}`,
        lastPostAt: daysAgo(w, 1),
        username: `Founder_${i}`,
      });
      w.x.posts.set(`u${i}`, [
        { at: daysAgo(w, 2), id: `p${i}`, text: `shipped v${i} today` },
      ]);
    }
    await enroll(
      w.db,
      { limit: 12, sender: await sender(w, "sam-x") },
      w.clock.now
    );
    const cards = () =>
      slack.posts().filter((p) => p.text.includes("X · comment by hand"));
    // 12:00 UTC is 09:00 in São Paulo: cards wait while profiles are read and hints drafted,
    // then the day's batch goes up together.
    await settle(w, 3);
    expect(cards()).toHaveLength(0);
    await settle(w, 16);
    expect(cards()).toHaveLength(10);
    expect(cards().every((c) => c.channel === "CDEV")).toBe(true);
    w.clock.now = new Date("2026-10-29T13:05:00Z");
    await settle(w, 2);
    expect(cards()).toHaveLength(12);
    expect(w.x.ops("replyToPost")).toEqual([]);
  });

  it("leaves out closed DMs with no post in three weeks, quiet accounts, and missing ones", async () => {
    const closed = await setup(makeDb, { dmOpen: false, postDaysAgo: 30 });
    await settle(closed, 2);
    expect(await enrollmentState(closed.db, 1, "x")).toBe("skipped");
    expect(await touches(closed.db, "x_reply")).toHaveLength(0);

    const quiet = await setup(makeDb, { dmOpen: true, lastPostDaysAgo: 90 });
    await settle(quiet, 2);
    expect(await enrollmentState(quiet.db, 1, "x")).toBe("skipped");
    expect(quiet.x.ops("recentPosts")).toHaveLength(0);

    const gone = await setup(makeDb, { dmOpen: true });
    gone.x.users.clear();
    await settle(gone, 2);
    expect(await enrollmentState(gone.db, 1, "x")).toBe("skipped");
  });

  it("stops at their DM reply and drafts an answer that waits for approval", async () => {
    const w = await setup(
      makeDb,
      { dmOpen: true },
      { sender: { x_answers: "api" } }
    );
    w.deps.sorter = new FakeSorter();
    await settle(w, 2);
    await approveKind(w, "x_dm1");
    await settle(w, 1);
    w.x.theyWrite("u1", "claude code mostly, why?", w.clock.now);
    w.advance(5 * 60);
    await settle(w, 1);

    const [event] = await w.db
      .select()
      .from(eventTable)
      .where(eq(eventTable.type, "x.reply"));
    expect(event?.payload).toMatchObject({
      participant: "u1",
      text: "claude code mostly, why?",
    });
    expect(await enrollmentState(w.db, 1, "x")).toBe("replied");
    const [answer] = await touches(w.db, "x_answer");
    expect(answer?.state).toBe("planned");
    const drafter = w.deps.drafter as FakeDrafter;
    expect(drafter.asked.at(-1)?.thread?.at(-1)).toMatchObject({
      fromThem: true,
      text: "claude code mostly, why?",
    });

    w.advance(5 * DAY);
    await settle(w, 1);
    expect(await touches(w.db, "x_dm2")).toHaveLength(0);
    await approveKind(w, "x_answer");
    w.advance(16 * 60);
    await settle(w, 2);
    expect(w.x.ops("sendDm")).toHaveLength(2);
  });

  it("drops an approved answer when someone already answered them on X", async () => {
    const w = await setup(
      makeDb,
      { dmOpen: true },
      { sender: { x_answers: "api" } }
    );
    w.deps.sorter = new FakeSorter();
    await settle(w, 2);
    await approveKind(w, "x_dm1");
    await settle(w, 1);
    w.x.theyWrite("u1", "claude code mostly, why?", w.clock.now);
    w.advance(5 * 60);
    await settle(w, 1);
    w.x.dms.set("u1", [
      ...(w.x.dms.get("u1") ?? []),
      {
        at: new Date(w.clock.now.getTime() + 60_000).toISOString(),
        conversationId: "conv_u1",
        id: "ours_by_hand",
        senderId: "me",
        text: "mostly claude code here too",
      },
    ]);
    w.advance(2);
    await approveKind(w, "x_answer");
    w.advance(16 * 60);
    await settle(w, 2);
    expect(w.x.ops("sendDm")).toHaveLength(1);
    const [answer] = await touches(w.db, "x_answer");
    expect(answer).toMatchObject({
      error: "someone already answered them on X",
      state: "skipped",
    });
  });

  it("holds the follow-up when they answered since the last sync", async () => {
    const w = await setup(makeDb, { dmOpen: true });
    await settle(w, 2);
    await approveKind(w, "x_dm1");
    await settle(w, 1);
    w.advance(8 * DAY);
    await settle(w, 1);
    await approveKind(w, "x_dm2");
    w.x.theyWrite("u1", "hey!", w.clock.now);
    await tick(w.deps);
    expect(w.x.ops("sendDm")).toHaveLength(1);
    const [stored] = await w.db
      .select({ n: sql<number>`count(*)::int` })
      .from(eventTable)
      .where(eq(eventTable.type, "x.reply"));
    expect(Number(stored?.n)).toBe(1);
  });

  it("sends nothing in a dry run", async () => {
    const w = await setup(makeDb, { dmOpen: true }, { live: false });
    await settle(w, 2);
    await approveKind(w, "x_dm1");
    await settle(w, 2);
    expect(w.x.ops("sendDm")).toHaveLength(0);
    expect(w.logs.some((l) => l.includes("DRY RUN would send"))).toBe(true);
  });

  it("keeps people in a running LinkedIn sequence off X unless asked", async () => {
    const w = await world(makeDb);
    await addLinkedInSender(w.db);
    await addXSender(w.db);
    await importCsv(
      w.db,
      csvFile([
        lead(1, { linkedin_url: "https://www.linkedin.com/in/founder-1/" }),
      ]),
      w.clock.now
    );
    await enroll(w.db, { limit: 5, sender: await sender(w) }, w.clock.now);
    const x = await sender(w, "sam-x");
    expect(await enroll(w.db, { limit: 5, sender: x }, w.clock.now)).toEqual(
      []
    );
    expect(
      await enroll(
        w.db,
        { crossChannel: true, limit: 5, sender: x },
        w.clock.now
      )
    ).toHaveLength(1);
  });
});

describe.each(drivers)("X import (%s)", (_name, makeDb) => {
  it("takes the handle from any of the lists' columns and keeps earlier data", async () => {
    const w = await world(makeDb);
    await importCsv(
      w.db,
      csvFile([
        lead(1, {
          email: "f1@build1.dev",
          x_handle: "",
          x_url: "https://x.com/Founder_One",
        }),
      ]),
      w.clock.now
    );
    await importCsv(
      w.db,
      csvFile([{ handle: "solo_dev", name: "Solo Sam" }]),
      w.clock.now
    );
    await w.db
      .update(personTable)
      .set({ data: sql`${personTable.data} || '{"segment":"gtm"}'::jsonb` })
      .where(eq(personTable.email, "f1@build1.dev"));
    await importCsv(
      w.db,
      csvFile([{ email: "f1@build1.dev", full_name: "Founder 1", note: "v3" }]),
      w.clock.now
    );
    const rows = await w.db.select().from(personTable);
    const one = rows.find((r) => r.email === "f1@build1.dev");
    expect(one?.xHandle).toBe("founder_one");
    expect(one?.data).toMatchObject({ note: "v3", segment: "gtm" });
    expect(rows.find((r) => r.xHandle === "solo_dev")?.fullName).toBe(
      "Solo Sam"
    );
  });
});

describe("X copy and calls", () => {
  it("reads handles and URLs, not other x.com paths", () => {
    expect(xHandle("@Jane_Doe")).toBe("jane_doe");
    expect(xHandle("https://twitter.com/jane?s=21")).toBe("jane");
    expect(xHandle("x.com/home")).toBeNull();
    expect(xHandle("not a handle")).toBeNull();
  });

  it("sends the connection as the script's second argument", () => {
    expect(scriptFor(xCalls.sendDm("Account 3", "u1", "hey"))).toBe(
      'return await corsair.twitter.api.directMessages.sendToParticipant({"participant_id":"u1","text":"hey"}, {"as":"Account 3"});'
    );
  });

  it("writes X drafts as X, with the post a public reply answers", async () => {
    const w = await world(drivers[0][1]);
    await addXSender(w.db);
    const s = await getSender(w.db, "sam-x");
    if (!s) {
      throw new Error("no sender");
    }
    const { prompt, system } = draftPrompt({
      company: undefined,
      kind: "x_reply",
      person: {
        companyId: null,
        createdAt: w.clock.now,
        data: { segment: "founders" },
        email: null,
        firstName: "Jane",
        fullName: "Jane Doe",
        id: 1,
        linkedinSlug: null,
        linkedinUrl: null,
        providerId: null,
        repliedAt: null,
        research: null,
        source: null,
        stoppedAt: null,
        stopReason: null,
        tier: "A",
        timezone: null,
        timezoneSource: null,
        title: null,
        xHandle: "jane",
        xUserId: "u9",
      },
      profile: {
        xPost: { at: "2026-10-27T10:00:00Z", id: "p9", text: "v2 is live" },
      },
      sender: s,
    });
    expect(system).toContain("X (Twitter) DMs and replies");
    expect(prompt).toContain(
      "REPLYING TO (their post, 2026-10-27): v2 is live"
    );

    expect(prompt).toContain("Don't write a comment");
    expect(draftProblem("congrats! try acme.com", 200, "x_reply")).toMatch(
      LINK_ERROR
    );
    expect(draftProblem("congrats on v2!", 200, "x_reply")).toBeUndefined();
  });
});
