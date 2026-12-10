import { eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { draftPrompt } from "#engine/outbound/copy/draft.js";
import {
  enrollmentTable,
  eventTable,
  kvSet,
  messageTable,
  type PersonRow,
  personTable,
  rowsOf,
  touchTable,
  usageTable,
} from "#engine/outbound/db.js";
import { conversationOf } from "#engine/outbound/engine/conversation.js";
import { LINKEDIN_HOOKS_SINCE } from "#engine/outbound/engine/inbound.js";
import { tick } from "#engine/outbound/engine/tick.js";
import { enroll } from "#engine/outbound/enroll.js";
import { importCsv } from "#engine/outbound/importer.js";
import { approve } from "#engine/outbound/review.js";
import type { AgentDb } from "#lib/grants/config.js";
import {
  ACCOUNT,
  addLinkedInSender,
  addXSender,
  closeServer,
  csvFile,
  drivers,
  enrollmentState,
  FakeDrafter,
  FakeSlack,
  FakeSorter,
  FakeXChatReader,
  person,
  repeat,
  sender,
  touches,
  type World,
  world,
} from "./helpers.js";

afterAll(closeServer);

const settle = (w: World, ticks = 1) =>
  repeat(ticks, async () => {
    await tick(w.deps, { forceSync: true });
    w.advance(13);
  });

/** One connection who got DM 1 from Alex's LinkedIn; leads are answered after five quiet minutes. */
const setup = async (makeDb: () => Promise<AgentDb>) => {
  const w = await world(makeDb);
  const slack = new FakeSlack();
  const drafter = new FakeDrafter();
  w.deps.config.quietMinutes = 5;
  w.deps.drafter = drafter;
  w.deps.sorter = new FakeSorter();
  w.deps.review = { approvers: new Set(["USAM"]), channel: "CDEV", slack };
  await addLinkedInSender(w.db);
  await importCsv(w.db, csvFile([person(1)]), w.clock.now);
  w.linkedin.profiles.set("person-1", {
    firstName: "Person",
    networkDistance: "FIRST_DEGREE",
    providerId: "ACo1",
  });
  await enroll(w.db, { limit: 5, sender: await sender(w) }, w.clock.now);
  await settle(w, 2);
  await approve(w.db, w.deps.templates, { kind: "dm1" }, w.clock.now);
  await settle(w, 1);
  w.advance(60);
  return { ...w, drafter, sender: await sender(w), slack };
};

type Set = Awaited<ReturnType<typeof setup>>;

/** A LinkedIn message event, as the public receiver stores it. */
const event = async (
  w: World,
  id: string,
  text: string,
  opts: { at?: Date; mine?: boolean } = {}
) => {
  const payload = {
    chat_id: "chat_ACo1",
    id,
    is_sender: opts.mine ?? false,
    sender_id: "ACo1",
    text,
    timestamp: (opts.at ?? w.clock.now).toISOString(),
  };
  const result = await w.db.execute(
    sql`SELECT outbound_ingest('unipile', ${`evt_${id}`}, 'message.new', ${ACCOUNT}, 'chat_ACo1', 'ACo1', ${JSON.stringify(payload)}::jsonb) AS r`
  );
  expect(rowsOf<{ r: string }>(result)[0]?.r).toBe("stored");
};

const lane = async (w: World) => {
  const [row] = await w.db.select().from(enrollmentTable);
  if (!row) {
    throw new Error("no enrollment");
  }
  return row;
};

const texts = async (w: World) =>
  (await conversationOf(w.deps, await lane(w))).map(
    (l) => `${l.fromThem ? "them" : "us"}: ${l.text}`
  );

const cards = (w: Set) =>
  w.slack.posts().filter((p) => p.text.includes("Answer to their reply"));

const chatReads = async (w: World) => {
  const [row] = await w.db
    .select({ n: sql<number>`coalesce(sum(${usageTable.count}), 0)::int` })
    .from(usageTable)
    .where(eq(usageTable.kind, "chatReads"));
  return row?.n ?? 0;
};

/** Webhooks are trusted and one full pass ran since. */
const covered = async (w: World) => {
  w.deps.webhook = () => Promise.resolve({ enabled: true, failed: 0 });
  await kvSet(
    w.db,
    LINKEDIN_HOOKS_SINCE,
    new Date(w.clock.now.getTime() - 60_000).toISOString()
  );
  await settle(w);
};

const refuseReads = (w: World) => {
  const limited = () => Promise.reject(new Error("The app answered 429."));
  w.linkedin.listRecentChats = limited;
  w.linkedin.listMessages = limited;
};

describe.each(drivers)(
  "a lead who writes several messages (%s)",
  (_n, makeDb) => {
    it("stops at the first, and writes one answer to all of them once they are quiet", async () => {
      const w = await setup(makeDb);
      await event(w, "m1", "This time, I will raise a seed round.");
      await tick(w.deps);
      expect(await enrollmentState(w.db, 1)).toBe("replied");
      expect(await touches(w.db, "reply")).toHaveLength(0);
      // No note either: their card will say it.
      expect(w.slack.posts().some((p) => p.text.includes("replied on"))).toBe(
        false
      );

      w.advance(1);
      await event(w, "m2", "I'm building in wearable AI.");
      await event(w, "m3", "Are you raising too?");
      await tick(w.deps);
      w.advance(4);
      await tick(w.deps);
      expect(await touches(w.db, "reply")).toHaveLength(0);

      w.advance(1);
      await tick(w.deps);
      expect(await touches(w.db, "reply")).toHaveLength(1);
      expect(w.drafter.asked.filter((a) => a.kind === "reply")).toHaveLength(1);
      const asked = w.drafter.asked.at(-1);
      expect(asked?.thread?.slice(-3).map((l) => l.text)).toEqual([
        "This time, I will raise a seed round.",
        "I'm building in wearable AI.",
        "Are you raising too?",
      ]);
      expect(asked?.thread?.[0]?.fromThem).toBe(false);
      // Labeled as one reply, not by its last line.
      expect(asked?.intent).toContain("This time, I will raise");
      const [card, ...more] = cards(w);
      expect(more).toHaveLength(0);
      expect(card?.text).toContain("3 messages");
      expect(card?.text).toContain("> This time, I will raise a seed round.");
      expect(card?.text).toContain("> Are you raising too?");
      await settle(w, 2);
      expect(w.slack.posts().some((p) => p.text.includes("replied on"))).toBe(
        false
      );
    });

    it("starts over when they write again after the answer was written", async () => {
      const w = await setup(makeDb);
      await event(w, "m1", "hey");
      await tick(w.deps);
      w.advance(5);
      await tick(w.deps);
      const [first] = await touches(w.db, "reply");
      expect(first?.state).toBe("planned");

      w.advance(10);
      await event(w, "m2", "one more thing, how much is it?");
      await tick(w.deps);
      const closed = (await touches(w.db, "reply")).find(
        (t) => t.id === first?.id
      );
      expect(closed).toMatchObject({
        error: "superseded by a newer message",
        state: "skipped",
      });
      w.advance(5);
      await tick(w.deps);
      const open = (await touches(w.db, "reply")).filter(
        (t) => t.state === "planned"
      );
      expect(open).toHaveLength(1);
      expect(cards(w).at(-1)?.text).toContain("2 messages");
    });

    it("keeps an approved answer when an older message turns up late", async () => {
      const w = await setup(makeDb);
      const early = w.clock.now;
      w.advance(10);
      await event(w, "m2", "I'm building in wearable AI.");
      await tick(w.deps);
      w.advance(5);
      await tick(w.deps);
      const approved = await approve(
        w.db,
        w.deps.templates,
        { kind: "reply" },
        w.clock.now
      );
      expect(approved).toHaveLength(1);

      w.advance(1);
      await event(w, "m1", "Hey, Alex", { at: early });
      await tick(w.deps);
      w.advance(6);
      await settle(w, 2);
      expect(await touches(w.db, "reply")).toMatchObject([{ state: "sent" }]);
      expect(
        w.slack.posts().filter((p) => p.text.includes("found late"))
      ).toHaveLength(1);
    });

    it("answers someone who keeps writing after twenty minutes", async () => {
      const w = await setup(makeDb);
      await repeat(5, async () => {
        await event(w, `m${w.clock.now.getTime()}`, "and another thing");
        await tick(w.deps);
        w.advance(4);
      });
      expect(await touches(w.db, "reply")).toHaveLength(0);
      await tick(w.deps);
      expect(await touches(w.db, "reply")).toHaveLength(1);
    });

    it("finds a message nothing had reported when it reads the chat, and answers it too", async () => {
      const w = await setup(makeDb);
      w.linkedin.theyWrite("ACo1", "Hey, Alex", w.clock.now);
      w.advance(120);
      await event(w, "m2", "This time, I will raise a seed round.");
      w.linkedin.chats.at(-1)?.messages.push({
        at: w.clock.now.toISOString(),
        fromThem: true,
        id: "m2",
        text: "This time, I will raise a seed round.",
      });
      w.linkedin.listRecentChats = () => Promise.resolve([]);
      await tick(w.deps);
      w.advance(5);
      await tick(w.deps);
      expect(
        w.drafter.asked
          .at(-1)
          ?.thread?.slice(-2)
          .map((l) => l.text)
      ).toEqual(["Hey, Alex", "This time, I will raise a seed round."]);
      expect(cards(w)[0]?.text).toContain("> Hey, Alex");
      const events = await w.db
        .select()
        .from(eventTable)
        .where(eq(eventTable.type, "message.reply"));
      expect(events).toHaveLength(2);
      expect(events.every((e) => e.processedAt)).toBe(true);
      await settle(w, 2);
      expect(await touches(w.db, "reply")).toHaveLength(1);
      expect(w.slack.posts().some((p) => p.text.includes("replied on"))).toBe(
        false
      );
    });

    it("tries a failed draft again, then says they replied", async () => {
      const w = await setup(makeDb);
      await event(w, "m1", "hey");
      await tick(w.deps);
      w.drafter.failures = 1;
      w.advance(5);
      await tick(w.deps);
      expect(await touches(w.db, "reply")).toHaveLength(0);
      w.advance(5);
      await tick(w.deps);
      expect(await touches(w.db, "reply")).toHaveLength(1);

      w.drafter.failures = 3;
      await event(w, "m2", "still there?");
      await repeat(4, async () => {
        await tick(w.deps);
        w.advance(6);
      });
      await tick(w.deps);
      expect(w.slack.posts().some((p) => p.text.includes("still there?"))).toBe(
        true
      );
    });
  }
);

describe("the brief for an answer", () => {
  it("says how many messages it answers, and keeps the whole conversation", async () => {
    const w = await setup(drivers[0]?.[1] as () => Promise<AgentDb>);
    const [lead] = await w.db.select().from(personTable);
    const us = { fromThem: false, text: "what are you building?" };
    const them = (text: string) => ({ fromThem: true, text });
    const brief = (thread: { fromThem: boolean; text: string }[]) =>
      draftPrompt({
        company: undefined,
        kind: "reply",
        person: lead as PersonRow,
        sender: w.sender,
        thread,
      }).prompt;
    expect(brief([us, them("a wearable"), them("you?")])).toContain(
      "They wrote 2 messages since the sender last wrote"
    );
    expect(brief([them("hi"), us, them("a wearable")])).not.toContain(
      "since the sender last wrote"
    );
    const long = Array.from({ length: 30 }, (_, i) => them(`line ${i}`));
    expect(brief([us, ...long])).toContain("THEM: line 0\n");
  });
});

describe.each(drivers)("reading chats (%s)", (_n, makeDb) => {
  it("reads a chat's history once while webhooks bring the rest", async () => {
    const w = await setup(makeDb);
    await covered(w);
    const before = await chatReads(w);
    w.linkedin.listRecentChats = () => Promise.resolve([]);
    await event(w, "m1", "hey");
    await tick(w.deps);
    w.advance(5);
    await tick(w.deps);
    const after = await chatReads(w);
    expect(after - before).toBeLessThanOrEqual(1);
    await event(w, "m2", "are you there?");
    await tick(w.deps);
    w.advance(5);
    await tick(w.deps);
    expect(await chatReads(w)).toBe(after);
    expect((await texts(w)).slice(-2)).toEqual([
      "them: hey",
      "them: are you there?",
    ]);
  });

  it("writes from what is stored when reads are refused, says so, and doesn't keep asking", async () => {
    const w = await setup(makeDb);
    let asked = 0;
    refuseReads(w);
    w.linkedin.listMessages = () => {
      asked += 1;
      return Promise.reject(new Error("The app answered 429."));
    };
    await event(w, "m1", "hey");
    await tick(w.deps);
    w.advance(5);
    await tick(w.deps);
    const [answer] = await touches(w.db, "reply");
    expect(answer?.basis).toContain("couldn't be read");
    expect(await texts(w)).toEqual([
      expect.stringContaining("us: "),
      "them: hey",
    ]);
    const before = asked;
    await event(w, "m2", "more");
    await tick(w.deps);
    w.advance(5);
    await tick(w.deps);
    expect(asked).toBe(before);
  });

  it("reads a chat again when its list promises a message its messages don't show", async () => {
    const w = await setup(makeDb);
    const promised = new Date(w.clock.now.getTime() + 1000).toISOString();
    w.linkedin.listRecentChats = () =>
      Promise.resolve([
        { chatId: "chat_ACo1", lastMessageAt: promised, providerId: "ACo1" },
      ]);
    await settle(w);
    w.linkedin.theyWrite("ACo1", "Hey, Alex", new Date(promised));
    await settle(w);
    expect(await enrollmentState(w.db, 1)).toBe("replied");
    const reads = w.linkedin.ops("listMessages").length;
    await settle(w, 2);
    expect(w.linkedin.ops("listMessages").length - reads).toBeLessThanOrEqual(
      1
    );
  });

  it("stops asking after a few reads", async () => {
    const w = await setup(makeDb);
    const promised = new Date(w.clock.now.getTime() + 1000).toISOString();
    w.linkedin.listRecentChats = () =>
      Promise.resolve([
        { chatId: "chat_ACo1", lastMessageAt: promised, providerId: "ACo1" },
      ]);
    const before = w.linkedin.ops("listMessages").length;
    await settle(w, 6);
    expect(w.linkedin.ops("listMessages").length - before).toBe(3);
  });
});

describe.each(drivers)(
  "someone writes to a lead by hand (%s)",
  (_n, makeDb) => {
    const openTouches = (w: World) =>
      w.db
        .select()
        .from(touchTable)
        .where(sql`${touchTable.state} IN ('planned', 'approved')`);

    it("ends a sequence nobody answered, so no follow-up goes out", async () => {
      const w = await setup(makeDb);
      await event(w, "ours", "loved your launch, want to chat?", {
        mine: true,
      });
      await tick(w.deps);
      const e = await lane(w);
      expect(e).toMatchObject({
        state: "done",
        stopReason: "someone wrote to them by hand",
      });
      w.advance(60 * 24 * 6);
      await settle(w, 3);
      expect(await touches(w.db, "dm2")).toHaveLength(0);
      expect(await openTouches(w)).toHaveLength(0);
      expect(await texts(w)).toContain("us: loved your launch, want to chat?");
    });

    it("closes a follow-up that was already approved", async () => {
      const w = await setup(makeDb);
      w.advance(60 * 24 * 5);
      await settle(w, 1);
      await approve(w.db, w.deps.templates, { kind: "dm2" }, w.clock.now);
      await event(w, "ours", "loved your launch, want to chat?", {
        mine: true,
      });
      await settle(w, 2);
      expect(await touches(w.db, "dm2")).toMatchObject([
        { error: "stopped: someone wrote to them by hand", state: "skipped" },
      ]);
      expect(w.linkedin.ops("sendMessage")).toHaveLength(0);
    });

    it("sees it in the chat right before the follow-up too", async () => {
      const w = await setup(makeDb);
      w.advance(60 * 24 * 5);
      await settle(w, 1);
      await approve(w.db, w.deps.templates, { kind: "dm2" }, w.clock.now);
      w.linkedin.chats.at(-1)?.messages.push({
        at: new Date(w.clock.now.getTime() - 60_000).toISOString(),
        fromThem: false,
        id: "typed",
        text: "loved your launch, want to chat?",
      });
      w.linkedin.listRecentChats = () => Promise.resolve([]);
      await settle(w, 1);
      expect(w.linkedin.ops("sendMessage")).toHaveLength(0);
      expect(await touches(w.db, "dm2")).toMatchObject([
        { error: "someone wrote to them by hand", state: "skipped" },
      ]);
      expect(await enrollmentState(w.db, 1)).toBe("done");
    });

    it("is not fooled by the engine's own messages, however late they show up", async () => {
      const w = await setup(makeDb);
      const [dm1] = await touches(w.db, "dm1");
      // As an invite's note does, it shows in the chat hours after it was sent.
      const id = w.linkedin.chats.at(-1)?.messages[0]?.id ?? "";
      await event(w, id, `${dm1?.body ?? ""} `, { mine: true });
      await tick(w.deps);
      expect(await enrollmentState(w.db, 1)).toBe("dm1_sent");
      expect((await texts(w)).filter((t) => t.startsWith("us:"))).toHaveLength(
        1
      );
    });

    it("still answers them when they reply later", async () => {
      const w = await setup(makeDb);
      await event(w, "ours", "loved your launch, want to chat?", {
        mine: true,
      });
      await tick(w.deps);
      w.advance(60);
      await event(w, "m1", "sure!");
      await tick(w.deps);
      expect(await enrollmentState(w.db, 1)).toBe("replied");
      w.advance(5);
      await tick(w.deps);
      await approve(w.db, w.deps.templates, { kind: "reply" }, w.clock.now);
      await settle(w, 2);
      expect(w.linkedin.ops("sendMessage")).toHaveLength(1);
    });

    it("writes no answer when they answered while it waited", async () => {
      const w = await setup(makeDb);
      await event(w, "m1", "hey");
      await tick(w.deps);
      w.advance(2);
      await event(w, "ours", "hey! how's it going?", { mine: true });
      await tick(w.deps);
      w.advance(10);
      await settle(w, 2);
      expect(await touches(w.db, "reply")).toHaveLength(0);
      expect(cards(w)).toHaveLength(0);
      // They write again after it: that gets an answer, with all of it in the thread.
      await event(w, "m2", "good, you?");
      await tick(w.deps);
      w.advance(5);
      await tick(w.deps);
      expect(await touches(w.db, "reply")).toHaveLength(1);
      expect(
        w.drafter.asked
          .at(-1)
          ?.thread?.slice(-3)
          .map((l) => l.text)
      ).toEqual(["hey", "hey! how's it going?", "good, you?"]);
      expect(await enrollmentState(w.db, 1)).toBe("replied");
    });
  }
);

describe.each(drivers)("by hand on X (%s)", (_n, makeDb) => {
  it("ends the sequence, and not for the engine's own DM", async () => {
    const w = await world(makeDb);
    w.deps.drafter = new FakeDrafter();
    w.deps.sorter = new FakeSorter();
    w.deps.xchat = new FakeXChatReader();
    await addXSender(w.db, "sam-x", { x_user_id: "x_me" });
    await importCsv(
      w.db,
      csvFile([
        {
          company: "Build 1",
          domain: "build1.dev",
          full_name: "Founder 1",
          job_title: "Founder",
          tier: "A",
          x_handle: "@Founder_1",
        },
      ]),
      w.clock.now
    );
    w.x.users.set("founder_1", {
      dmOpen: true,
      id: "u1",
      lastPostAt: new Date(w.clock.now.getTime() - 86_400_000).toISOString(),
      username: "Founder_1",
    });
    await enroll(
      w.db,
      { limit: 5, sender: await sender(w, "sam-x") },
      w.clock.now
    );
    await settle(w, 2);
    await approve(w.db, w.deps.templates, { kind: "x_dm1" }, w.clock.now);
    await settle(w, 1);
    w.advance(120);
    await settle(w, 1);
    expect(await enrollmentState(w.db, 1, "x")).toBe("dm1_sent");

    w.x.inChat("u1", {
      at: w.clock.now.toISOString(),
      from: "x_me",
      id: "typed",
      kind: "text",
      text: "saw your demo, so good",
    });
    w.advance(120);
    await settle(w, 1);
    expect(await enrollmentState(w.db, 1, "x")).toBe("done");
    const stored = await w.db
      .select()
      .from(messageTable)
      .where(eq(messageTable.channel, "x"));
    expect(stored.some((m) => m.text === "saw your demo, so good")).toBe(true);
    w.advance(60 * 24 * 5);
    await settle(w, 2);
    expect(await touches(w.db, "x_dm2")).toHaveLength(0);
  });
});
