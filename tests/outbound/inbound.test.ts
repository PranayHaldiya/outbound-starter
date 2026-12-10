import { eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import {
  eventTable,
  inboundTable,
  kvGet,
  kvSet,
  personTable,
  rowsOf,
  touchTable,
} from "#engine/outbound/db.js";
import {
  inboundWaiting,
  LINKEDIN_HOOKS_SINCE,
  webhooksCover,
} from "#engine/outbound/engine/inbound.js";
import { tick } from "#engine/outbound/engine/tick.js";
import { enroll } from "#engine/outbound/enroll.js";
import { importCsv } from "#engine/outbound/importer.js";
import { hasUnhandledReply } from "#engine/outbound/replies.js";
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

/** One connection who got DM 1 from Alex's LinkedIn. */
const setup = async (makeDb: () => Promise<AgentDb>) => {
  const w = await world(makeDb);
  w.deps.drafter = new FakeDrafter();
  w.deps.sorter = new FakeSorter();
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
  return w;
};

/** What the public receiver does: the one function its database role may run. */
const ingest = async (
  w: World,
  e: {
    account?: string;
    chat?: string | null;
    counterpart?: string | null;
    id: string;
    payload?: Record<string, unknown>;
    source?: string;
    type?: string;
  }
): Promise<string> => {
  const result = await w.db.execute(
    sql`SELECT outbound_ingest(${e.source ?? "unipile"}, ${e.id}, ${e.type ?? "message.new"}, ${e.account ?? ACCOUNT}, ${e.chat ?? null}, ${e.counterpart ?? null}, ${JSON.stringify(e.payload ?? {})}::jsonb) AS r`
  );
  return rowsOf<{ r: string }>(result)[0]?.r ?? "";
};

const message = (
  w: World,
  id: string,
  extra: Record<string, unknown> = {},
  seconds = 0
) => ({
  chat: "chat_ACo1",
  counterpart: "ACo1",
  id: `evt_${id}`,
  payload: {
    chat_id: "chat_ACo1",
    id,
    is_sender: false,
    sender_id: "ACo1",
    text: "sounds interesting, tell me more",
    timestamp: new Date(w.clock.now.getTime() + seconds * 1000).toISOString(),
    ...extra,
  },
});

const replies = (w: World) =>
  w.db
    .select()
    .from(eventTable)
    .where(eq(eventTable.type, "message.reply"))
    .orderBy(eventTable.id);

const rows = (w: World) => w.db.select().from(inboundTable);

/** LinkedIn read calls, which a webhook reply shouldn't need. */
const refuseReads = (w: World) => {
  const limited = () => Promise.reject(new Error("The app answered 429."));
  w.linkedin.listRecentChats = limited;
  w.linkedin.listMessages = limited;
};

describe.each(drivers)("webhook events (%s)", (_name, makeDb) => {
  it("keeps only events about the sender's own leads, once each", async () => {
    const w = await setup(makeDb);
    expect(await ingest(w, message(w, "m1"))).toBe("stored");
    expect(await ingest(w, message(w, "m1"))).toBe("duplicate");
    expect(
      await ingest(w, {
        ...message(w, "m2"),
        chat: "chat_friend",
        counterpart: "ACoFriend",
      })
    ).toBe("not_a_lead");
    expect(await ingest(w, { ...message(w, "m3"), account: "acc_other" })).toBe(
      "unknown_account"
    );
    expect(
      await ingest(w, {
        id: "evt_status",
        payload: { status: "errored" },
        type: "account.status.errored",
      })
    ).toBe("stored");
    // Someone else's lead on another sender is not this sender's.
    await addLinkedInSender(w.db, "sam", {}, { account: "acc_sam" });
    expect(await ingest(w, { ...message(w, "m4"), account: "acc_sam" })).toBe(
      "not_a_lead"
    );
    expect(await rows(w)).toHaveLength(2);
  });

  it("stops and drafts from a reply event, without reading the chat, even at night", async () => {
    const w = await setup(makeDb);
    w.clock.now = new Date("2026-10-31T02:00:00Z");
    refuseReads(w);
    await ingest(w, message(w, "m1"));
    expect(await inboundWaiting(w.deps)).toBe(true);
    await tick(w.deps);
    expect(await inboundWaiting(w.deps)).toBe(false);
    const [event, ...more] = await replies(w);
    expect(more).toHaveLength(0);
    expect(event).toMatchObject({
      dedupeKey: "li-msg:m1",
      payload: { chat_id: "chat_ACo1", sender: "alex", via: "webhook" },
    });
    expect(await enrollmentState(w.db, 1)).toBe("replied");
    const [answer] = await touches(w.db, "reply");
    expect(answer?.state).toBe("planned");
    const drafter = w.deps.drafter as FakeDrafter;
    expect(drafter.asked.at(-1)?.thread?.at(-1)).toMatchObject({
      fromThem: true,
      text: "sounds interesting, tell me more",
    });
  });

  it("makes one reply when an event and a poll both see the message", async () => {
    const w = await setup(makeDb);
    w.linkedin.theyWrite("ACo1", "hello there", w.clock.now);
    const id = w.linkedin.chats.at(-1)?.messages.at(-1)?.id ?? "";
    w.advance(1);
    await ingest(w, message(w, id, { text: "hello there" }, -60));
    await settle(w, 2);
    expect(await replies(w)).toHaveLength(1);
    expect(await touches(w.db, "reply")).toHaveLength(1);
  });

  it("holds every send to a person whose message is still in the queue", async () => {
    const w = await setup(makeDb);
    expect(await hasUnhandledReply(w.deps, 1)).toBe(false);
    await ingest(w, message(w, "m1"));
    expect(await hasUnhandledReply(w.deps, 1)).toBe(true);
    await tick(w.deps);
    expect(await hasUnhandledReply(w.deps, 1)).toBe(false);
  });

  it("drops a drafted answer when the sender writes by hand, not when the engine does", async () => {
    const w = await setup(makeDb);
    await ingest(w, message(w, "m1"));
    await settle(w);
    const [answer] = await touches(w.db, "reply");
    // The engine's own DM 1, reported late, changes nothing.
    const [dm1] = await touches(w.db, "dm1");
    await ingest(
      w,
      message(w, "ours0", {
        is_sender: true,
        sender_id: "me",
        timestamp: dm1?.doneAt?.toISOString(),
      })
    );
    await settle(w);
    expect((await touches(w.db, "reply"))[0]?.state).toBe("planned");
    w.advance(30);
    await ingest(
      w,
      message(w, "ours1", { is_sender: true, sender_id: "me", text: "hi!" })
    );
    await settle(w);
    const [after] = await w.db
      .select()
      .from(touchTable)
      .where(eq(touchTable.id, answer?.id ?? 0));
    expect(after).toMatchObject({
      error: "someone already answered them in the chat",
      state: "skipped",
    });
    expect(await replies(w)).toHaveLength(1);
  });

  it("keeps an approved answer waiting on sends that timed out, and marks them sent by event", async () => {
    const w = await setup(makeDb);
    await w.db
      .update(touchTable)
      .set({ claimedAt: w.clock.now, doneAt: w.clock.now, state: "unknown" })
      .where(eq(touchTable.kind, "dm1"));
    await ingest(
      w,
      message(w, "ours", { is_sender: true, sender_id: "me" }, 5)
    );
    refuseReads(w);
    await tick(w.deps);
    expect((await touches(w.db, "dm1"))[0]?.state).toBe("sent");
  });

  it("ignores deleted and system messages, and anything before the sequence", async () => {
    const w = await setup(makeDb);
    await ingest(w, message(w, "m1", { is_event: true }));
    await ingest(w, message(w, "m2", { is_deleted: true }));
    await ingest(
      w,
      message(w, "m3", { timestamp: "2026-01-01T00:00:00.000Z" })
    );
    await tick(w.deps);
    expect(await replies(w)).toHaveLength(0);
    expect(await inboundWaiting(w.deps)).toBe(false);
  });

  it("checks the account again at once when its status changes", async () => {
    const w = await setup(makeDb);
    await kvSet(
      w.db,
      "alert:account:alex",
      JSON.stringify({
        checkedAt: w.clock.now.toISOString(),
        status: "running",
      })
    );
    await ingest(w, { id: "evt_s", type: "account.status.errored" });
    await tick(w.deps);
    const memo = JSON.parse(
      (await kvGet(w.db, "alert:account:alex")) ?? "{}"
    ) as { checkedAt?: string };
    expect(memo.checkedAt?.startsWith("1970")).toBe(true);
  });

  it("tries a failing event again later, then gives it up", async () => {
    const w = await setup(makeDb);
    const reader = new FakeXChatReader();
    w.deps.xchat = reader;
    reader.error = new Error("reader is down");
    await addXSender(w.db, "sam-x", { x_user_id: "x_me" });
    await w.db
      .update(personTable)
      .set({ xHandle: "person_1", xUserId: "u1" })
      .where(eq(personTable.id, 1));
    await w.db.execute(
      sql`INSERT INTO outbound_enrollment (person_id, channel, sender_id, state, created_at, updated_at) VALUES (1, 'x', 'sam-x', 'dm1_sent', ${w.clock.now.toISOString()}, ${w.clock.now.toISOString()})`
    );
    w.x.inChat("u1", {
      at: new Date(w.clock.now.getTime() + 1000).toISOString(),
      from: "u1",
      id: "m1",
      kind: "text",
      text: "hi",
    });
    const event = {
      account: "x_me",
      counterpart: "u1",
      source: "x",
      type: "chat.received",
    };
    expect(await ingest(w, { ...event, id: "e1" })).toBe("stored");
    expect(await ingest(w, { ...event, id: "e2" })).toBe("stored");
    w.advance(1);
    await tick(w.deps);
    expect(await hasUnhandledReply(w.deps, 1)).toBe(true);
    const [first] = (await rows(w)).filter((r) => r.source === "x");
    expect(first).toMatchObject({ attempts: 1, error: "reader is down" });
    // Not again until its wait is over.
    expect(await inboundWaiting(w.deps)).toBe(false);
    w.advance(2);
    expect(await inboundWaiting(w.deps)).toBe(true);
    reader.error = undefined;
    w.x.calls.length = 0;
    await tick(w.deps);
    // Both events of the conversation are handled by one read of it.
    expect(await inboundWaiting(w.deps)).toBe(false);
    const [reply] = await w.db
      .select()
      .from(eventTable)
      .where(eq(eventTable.type, "x.reply"));
    expect(reply?.payload).toMatchObject({ text: "hi" });

    reader.error = new Error("reader is down");
    await ingest(w, { ...event, id: "e3" });
    await repeat(8, async () => {
      await tick(w.deps);
      w.advance(70);
    });
    const [last] = (await rows(w)).filter((r) => r.eventId === "e3");
    expect(last?.attempts).toBe(8);
    expect(last?.processedAt).not.toBeNull();
    expect(await hasUnhandledReply(w.deps, 1)).toBe(false);
  });
});

describe.each(drivers)("webhook cover (%s)", (_name, makeDb) => {
  const cover = async (
    makeHealth: () => { enabled: boolean; failed: number }
  ) => {
    const w = await setup(makeDb);
    w.deps.webhook = () => Promise.resolve(makeHealth());
    await ingest(w, message(w, "m1"));
    await settle(w);
    await kvSet(
      w.db,
      LINKEDIN_HOOKS_SINCE,
      new Date(w.clock.now.getTime() - 60_000).toISOString()
    );
    return w;
  };
  const healthy = () => ({ enabled: true, failed: 0 });
  const alex = { channel: "linkedin", id: "alex" } as const;

  it("starts only after one full chat pass since the webhook began", async () => {
    const w = await cover(healthy);
    expect(await webhooksCover(w.deps, alex)).toBe(false);
    await settle(w);
    expect(await webhooksCover(w.deps, alex)).toBe(true);
    w.deps.webhook = undefined;
    expect(await webhooksCover(w.deps, alex)).toBe(false);
  });

  it("ends when deliveries fail, the endpoint is off, or an event is stuck", async () => {
    let health = healthy();
    const w = await cover(() => health);
    await settle(w);
    expect(await webhooksCover(w.deps, alex)).toBe(true);
    health = { enabled: true, failed: 2 };
    w.advance(11);
    expect(await webhooksCover(w.deps, alex)).toBe(false);
    health = { enabled: false, failed: 0 };
    w.advance(11);
    expect(await webhooksCover(w.deps, alex)).toBe(false);
    health = healthy();
    w.advance(11);
    expect(await webhooksCover(w.deps, alex)).toBe(true);
    await ingest(w, message(w, "m9"));
    await w.db
      .update(inboundTable)
      .set({ attempts: 1, error: "x" })
      .where(eq(inboundTable.eventId, "evt_m9"));
    expect(await webhooksCover(w.deps, alex)).toBe(false);
  });

  it("sends an approved answer through a 429 on reads, and still holds it on a new message", async () => {
    const w = await cover(healthy);
    await settle(w);
    await approve(w.db, w.deps.templates, { kind: "reply" }, w.clock.now);
    refuseReads(w);
    w.advance(30);
    await ingest(w, message(w, "m2", { text: "wait, one more thing" }));
    // The new message is handled first: its draft replaces the approved answer.
    await settle(w);
    expect(w.linkedin.ops("sendMessage")).toHaveLength(0);
    await approve(w.db, w.deps.templates, { kind: "reply" }, w.clock.now);
    await settle(w, 2);
    expect(w.linkedin.ops("sendMessage")).toHaveLength(1);
  });

  it("without cover, a 429 on reads holds the sender as before", async () => {
    const w = await cover(healthy);
    w.deps.webhook = undefined;
    await approve(w.db, w.deps.templates, { kind: "reply" }, w.clock.now);
    refuseReads(w);
    await settle(w, 2);
    expect(w.linkedin.ops("sendMessage")).toHaveLength(0);
  });
});
