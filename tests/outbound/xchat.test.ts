import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { CorsairCallError } from "#engine/outbound/channels/errors.js";
import { xchatSigner } from "#engine/outbound/channels/xchat.js";
import { eventTable, kvGet, kvSet, touchTable } from "#engine/outbound/db.js";
import { tick } from "#engine/outbound/engine/tick.js";
import { rereadSealed } from "#engine/outbound/engine/xinbox.js";
import { enroll } from "#engine/outbound/enroll.js";
import { importCsv } from "#engine/outbound/importer.js";
import { approve } from "#engine/outbound/review.js";
import type { AgentDb } from "#lib/grants/config.js";
import {
  addXSender,
  closeServer,
  csvFile,
  drivers,
  enrollmentState,
  FakeDrafter,
  FakeSlack,
  FakeSorter,
  FakeXChatReader,
  FakeXChatSigner,
  repeat,
  sender,
  touches,
  type World,
  world,
} from "./helpers.js";

afterAll(closeServer);

/** One X lead who was sent DM 1, on an account whose X Chat is read here. */
const setup = async (
  makeDb: () => Promise<AgentDb>,
  opts: {
    config?: Parameters<typeof addXSender>[2];
    readable?: boolean;
  } = {}
) => {
  const w = await world(makeDb);
  const reader = new FakeXChatReader(opts.readable ?? true);
  const slack = new FakeSlack();
  w.deps.drafter = new FakeDrafter();
  w.deps.sorter = new FakeSorter();
  w.deps.xchat = reader;
  w.deps.review = {
    approvers: new Set(["USAM"]),
    channel: "CDEV",
    slack,
  };
  await addXSender(w.db, "sam-x", { x_user_id: "x_me", ...opts.config });
  await importCsv(
    w.db,
    csvFile([
      {
        company: "Build 1",
        domain: "build1.dev",
        full_name: "Founder 1",
        job_title: "Founder",
        segment: "founders",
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
  return { reader, slack, w };
};

const settle = (w: World, ticks = 1) =>
  repeat(ticks, async () => {
    await tick(w.deps, { forceSync: true });
    w.advance(13);
  });

const at = (w: World, seconds = 0): string =>
  new Date(w.clock.now.getTime() + seconds * 1000).toISOString();

/** They accept the request and write: X's key change, the accept, then their message. */
const theyAnswer = (w: World, text: string) => {
  w.x.inChat("u1", { at: at(w), from: "u1", id: "k1", kind: "key" });
  w.x.inChat("u1", { at: at(w, 1), from: "u1", id: "a1", kind: "accept" });
  w.x.inChat("u1", {
    at: at(w, 20),
    from: "u1",
    id: "m1",
    kind: "text",
    text,
  });
  w.advance(1);
};

const replies = (w: World) =>
  w.db
    .select()
    .from(eventTable)
    .where(eq(eventTable.type, "x.reply"))
    .orderBy(eventTable.id);

describe.each(drivers)("X Chat (%s)", (_name, makeDb) => {
  it("reads an encrypted reply, stops the sequence and suggests an answer", async () => {
    const { reader, slack, w } = await setup(makeDb);
    expect(await enrollmentState(w.db, 1, "x")).toBe("dm1_sent");
    theyAnswer(w, "claude code mostly, why?");
    await settle(w);

    const [event, ...more] = await replies(w);
    expect(more).toHaveLength(0);
    expect(event?.payload).toMatchObject({
      participant: "u1",
      sender: "sam-x",
      text: "claude code mostly, why?",
    });
    expect(reader.accounts).toContain("sam-x");
    expect(await enrollmentState(w.db, 1, "x")).toBe("replied");
    expect((await touches(w.db, "x_answer"))[0]?.state).toBe("planned");
    const drafter = w.deps.drafter as FakeDrafter;
    expect(drafter.asked.at(-1)?.thread?.at(-1)).toMatchObject({
      fromThem: true,
      text: "claude code mostly, why?",
    });
    const card = slack
      .posts()
      .find((p) => p.text.includes("answer to their reply"));
    expect(card?.text).toContain("Nothing is sent for you");
    expect(card?.text).not.toContain("approved on its own");
  });

  it("never sends an X answer itself, approved or timed, unless the sender says so", async () => {
    const { slack, w } = await setup(makeDb, {
      config: { answer_after_minutes: 60 },
    });
    theyAnswer(w, "claude code mostly, why?");
    await settle(w);
    const card = slack
      .posts()
      .find((p) => p.text.includes("answer to their reply"));
    expect(card?.text).not.toContain("approved on its own");
    w.advance(3 * 60);
    await settle(w, 2);
    expect((await touches(w.db, "x_answer"))[0]?.state).toBe("planned");
    await approve(w.db, w.deps.templates, { kind: "x_answer" }, w.clock.now);
    w.advance(16 * 60 + 30);
    await settle(w, 2);
    expect(w.x.ops("sendDm")).toHaveLength(1);
  });

  it("marks the answer sent by hand on a ✅", async () => {
    const { slack, w } = await setup(makeDb);
    theyAnswer(w, "claude code mostly, why?");
    await settle(w);
    const card = slack
      .posts()
      .find((p) => p.text.includes("answer to their reply"));
    slack.react(card?.ts ?? "", "white_check_mark", "USAM");
    await settle(w, 2);
    expect((await touches(w.db, "x_answer"))[0]).toMatchObject({
      approvedBy: "slack:USAM",
      result: { by: "hand" },
      state: "sent",
    });
    expect(slack.messages.get(card?.ts ?? "")?.text).toContain(
      "sent by hand in X (marked by <@USAM>)"
    );
    expect(w.x.ops("sendDm")).toHaveLength(1);
  });

  it("closes the suggested answer when the sender writes to them in X", async () => {
    const { w } = await setup(makeDb);
    theyAnswer(w, "claude code mostly, why?");
    await settle(w);
    w.x.inChat("u1", {
      at: at(w, 5),
      from: "x_me",
      id: "ours",
      kind: "text",
      text: "same here",
    });
    w.advance(5);
    await settle(w);
    expect((await touches(w.db, "x_answer"))[0]).toMatchObject({
      error: "answered by hand in X",
      state: "skipped",
    });
  });

  it("writes no draft and no note for a reply the sender already answered", async () => {
    const { slack, w } = await setup(makeDb);
    theyAnswer(w, "claude code mostly, why?");
    w.x.inChat("u1", {
      at: at(w, 5),
      from: "x_me",
      id: "ours",
      kind: "text",
      text: "same here",
    });
    w.advance(5);
    const before = slack.posts().length;
    await settle(w, 2);
    expect(await enrollmentState(w.db, 1, "x")).toBe("replied");
    expect(await touches(w.db, "x_answer")).toHaveLength(0);
    expect(slack.posts()).toHaveLength(before);
  });

  it("without the key, stops on an encrypted message and says it can't be read", async () => {
    const { slack, w } = await setup(makeDb, { readable: false });
    theyAnswer(w, "claude code mostly, why?");
    await settle(w);
    const events = await replies(w);
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({
      encrypted: true,
      message_id: "m1",
    });
    expect(events[0]?.payload.text).toBeUndefined();
    expect(await enrollmentState(w.db, 1, "x")).toBe("replied");
    expect(await touches(w.db, "x_answer")).toHaveLength(0);
    const note = slack.posts().find((p) => p.text.includes("replied on X"));
    expect(note?.text).toContain("encrypted");
    expect(note?.text).toContain("https://x.com/founder_1");
  });

  it("suggests an answer to what couldn't be read, once the key is saved", async () => {
    const { reader, slack, w } = await setup(makeDb, { readable: false });
    theyAnswer(w, "claude code mostly, why?");
    await settle(w, 2);
    expect(await touches(w.db, "x_answer")).toHaveLength(0);

    reader.readable = true;
    const dev = await sender(w, "sam-x");
    expect(await rereadSealed(w.deps, dev)).toEqual({ read: 1, sealed: 0 });
    const notes = () =>
      slack.posts().filter((p) => p.text.includes("replied on X")).length;
    const before = notes();
    await settle(w, 2);
    const [event, ...more] = await replies(w);
    expect(more).toHaveLength(0);
    expect(event?.payload).toMatchObject({ text: "claude code mostly, why?" });
    expect(event?.payload.encrypted).toBeUndefined();
    expect(event?.processedAt).not.toBeNull();
    expect((await touches(w.db, "x_answer"))[0]?.state).toBe("planned");
    expect(notes()).toBe(before);
    // Nothing left to open.
    expect(await rereadSealed(w.deps, dev)).toEqual({ read: 0, sealed: 0 });
  });

  it("only fills in the text of an unread reply that was answered since", async () => {
    const { reader, w } = await setup(makeDb, { readable: false });
    theyAnswer(w, "claude code mostly, why?");
    await settle(w, 2);
    w.x.inChat("u1", {
      at: at(w, 5),
      from: "x_me",
      id: "ours",
      kind: "text",
      text: "same here",
    });
    w.advance(5);
    reader.readable = true;
    await rereadSealed(w.deps, await sender(w, "sam-x"));
    await settle(w, 2);
    const [event] = await replies(w);
    expect(event?.payload).toMatchObject({
      answered: true,
      text: "claude code mostly, why?",
    });
    expect(await touches(w.db, "x_answer")).toHaveLength(0);
  });

  it("without the key, accepting the request and reading it is not a reply", async () => {
    const { w } = await setup(makeDb, { readable: false });
    w.x.inChat("u1", { at: at(w), from: "u1", id: "k1", kind: "key" });
    w.x.inChat("u1", { at: at(w, 1), from: "u1", id: "a1", kind: "accept" });
    w.x.inChat("u1", { at: at(w, 30), from: "u1", id: "r1", kind: "read" });
    w.advance(2);
    await settle(w);
    expect(await replies(w)).toHaveLength(0);
    expect(await enrollmentState(w.db, 1, "x")).toBe("dm1_sent");
  });

  it("drafts once for several messages, to the last one", async () => {
    const { w } = await setup(makeDb);
    theyAnswer(w, "claude code mostly, why?");
    w.x.inChat("u1", {
      at: at(w, 3),
      from: "u1",
      id: "m2",
      kind: "text",
      text: "and cursor sometimes",
    });
    w.advance(1);
    await settle(w);
    expect(await replies(w)).toHaveLength(2);
    expect(await touches(w.db, "x_answer")).toHaveLength(1);
    const drafter = w.deps.drafter as FakeDrafter;
    expect(
      drafter.asked
        .filter((a) => a.kind === "x_answer")
        .at(-1)
        ?.thread?.at(-1)
    ).toMatchObject({ fromThem: true, text: "and cursor sometimes" });
  });

  it("holds the follow-up on an encrypted reply the hourly read hasn't seen", async () => {
    const { w } = await setup(makeDb, { readable: false });
    w.advance(8 * 24 * 60);
    await settle(w);
    await approve(w.db, w.deps.templates, { kind: "x_dm2" }, w.clock.now);
    // The sweep is paused, so only the read right before the send can see it.
    await kvSet(
      w.db,
      "sync:xchats:pause:sam-x",
      new Date(w.clock.now.getTime() + 3_600_000 * 24).toISOString()
    );
    theyAnswer(w, "hey!");
    await tick(w.deps);
    const [dm2] = await touches(w.db, "x_dm2");
    expect(dm2?.state).toBe("approved");
    expect(dm2?.error).toContain("they wrote back on X");
    expect(w.x.ops("sendDm")).toHaveLength(1);
    expect(await replies(w)).toHaveLength(1);
  });

  it("pauses quietly on a 429 and reads each changed chat once", async () => {
    const { w } = await setup(makeDb);
    theyAnswer(w, "hello");
    w.x.fail.changedChats = new Error("The app answered 429.");
    await tick(w.deps, { forceSync: true });
    expect(await kvGet(w.db, "sync:xchats:pause:sam-x")).toBeTruthy();
    const read = () => w.x.ops("chatEvents").length;
    const before = read();
    w.advance(10);
    await tick(w.deps, { forceSync: true });
    expect(read()).toBe(before);
    w.advance(10);
    await settle(w);
    expect(await replies(w)).toHaveLength(1);
    const after = read();
    await settle(w);
    expect(read()).toBe(after);
  });

  it("falls back to plain DMs when there is no X Chat with them, or no reader", async () => {
    const { w } = await setup(makeDb);
    w.deps.xchat = undefined;
    w.x.theyWrite("u1", "plain hello", w.clock.now);
    w.advance(5 * 60);
    await settle(w);
    expect((await replies(w))[0]?.payload).toMatchObject({
      text: "plain hello",
    });
    const rows = await w.db
      .select()
      .from(touchTable)
      .where(eq(touchTable.kind, "x_answer"));
    expect(rows).toHaveLength(1);
  });
});

/** A lead who answered in an encrypted chat, on an account that may send its approved answers. */
const answering = async (
  makeDb: () => Promise<AgentDb>,
  config: Parameters<typeof addXSender>[2] = {}
) => {
  const s = await setup(makeDb, { config: { x_answers: "api", ...config } });
  const signer = new FakeXChatSigner();
  s.w.deps.xchatSigner = signer;
  theyAnswer(s.w, "claude code mostly, why?");
  await settle(s.w);
  const card = s.slack
    .posts()
    .find((p) => p.text.includes("answer to their reply"));
  return { ...s, card, signer };
};

/** To the middle of the next working day. */
const NEXT_DAY = 23 * 60;

/** Approves the drafted answer and lets the lane's hours come round. */
const sendAnswer = async (w: World, ticks = 2) => {
  await approve(w.db, w.deps.templates, { kind: "x_answer" }, w.clock.now);
  w.advance(NEXT_DAY);
  await settle(w, ticks);
};

const answerTouch = async (w: World) => (await touches(w.db, "x_answer"))[0];

const inThread = (slack: FakeSlack, ts: string | undefined) =>
  [...slack.messages.values()].filter((m) => ts && m.thread === ts);

describe.each(drivers)("X Chat answers (%s)", (_name, makeDb) => {
  it("seals an approved answer and sends it once in their encrypted chat", async () => {
    const { signer, w } = await answering(makeDb);
    const dms = w.x.ops("sendDm").length;
    const body = (await answerTouch(w))?.body;
    await sendAnswer(w);

    expect(signer.asked).toHaveLength(1);
    expect(signer.asked[0]).toMatchObject({
      account: "sam-x",
      me: "x_me",
      publicKeys: { u1: [{ user_id: "u1" }], x_me: [{ user_id: "x_me" }] },
      text: body,
      to: "u1",
    });
    const kinds = signer.asked[0]?.events.map(
      (e) => (JSON.parse(e) as { kind: string }).kind
    );
    expect(kinds).toEqual(["plain", "key", "accept", "text"]);
    expect(w.x.ops("sendChat")).toEqual([
      {
        args: [
          "u1",
          {
            event: JSON.stringify({ text: body }),
            messageId: "msg1",
            signature: "signed",
            xdkVersion: "0.7.7",
          },
        ],
        op: "sendChat",
      },
    ]);
    expect(w.x.ops("sendDm")).toHaveLength(dms);
    expect(await answerTouch(w)).toMatchObject({ error: null, state: "sent" });

    w.advance(60);
    await settle(w, 3);
    expect(w.x.ops("sendChat")).toHaveLength(1);
    expect(await touches(w.db, "x_answer")).toHaveLength(1);
    expect(await enrollmentState(w.db, 1, "x")).toBe("replied");
    expect(await replies(w)).toHaveLength(1);
  });

  it("sends it on its own when nobody objects, and not after a ❌", async () => {
    const timed = await answering(makeDb, { answer_after_minutes: 60 });
    expect(timed.card?.text).toContain("approved on its own");
    timed.w.advance(24 * 60);
    await settle(timed.w, 3);
    expect(timed.w.x.ops("sendChat")).toHaveLength(1);

    const dropped = await answering(makeDb, { answer_after_minutes: 60 });
    dropped.slack.react(dropped.card?.ts ?? "", "x", "USAM");
    dropped.w.advance(24 * 60);
    await settle(dropped.w, 3);
    expect(dropped.signer.asked).toHaveLength(0);
    expect((await answerTouch(dropped.w))?.state).toBe("skipped");
    expect(await enrollmentState(dropped.w.db, 1, "x")).toBe("replied");
  });

  it("leaves an answer it may not seal to a person, and their lane as it was", async () => {
    const { card, signer, slack, w } = await answering(makeDb);
    signer.refuse = { later: false, reason: "their key changed" };
    slack.react(card?.ts ?? "", "white_check_mark", "USAM");
    await settle(w, 1);
    w.advance(NEXT_DAY);
    await settle(w, 3);
    expect(w.x.ops("sendChat")).toHaveLength(0);
    expect(await answerTouch(w)).toMatchObject({
      error: "their key changed; send it in the X app",
      state: "failed",
    });
    expect(await enrollmentState(w.db, 1, "x")).toBe("replied");
    expect(inThread(slack, card?.ts).map((m) => m.text)).toEqual([
      "<@USAM> This answer was not sent: their key changed; send it in the X app.",
    ]);
    expect(signer.asked).toHaveLength(1);
  });

  it("leaves it to a person when no sending key is saved here", async () => {
    const { w } = await answering(makeDb);
    w.deps.xchatSigner = undefined;
    await sendAnswer(w);
    expect(await answerTouch(w)).toMatchObject({
      error: expect.stringContaining("no sending key is saved"),
      state: "failed",
    });
    expect(await enrollmentState(w.db, 1, "x")).toBe("replied");
    expect(w.x.ops("sendChat")).toHaveLength(0);
  });

  it("tries again when the signer says later or can't be reached", async () => {
    const { signer, w } = await answering(makeDb);
    signer.refuse = { later: true, reason: "30 answers went out today" };
    await sendAnswer(w, 1);
    expect(await answerTouch(w)).toMatchObject({ state: "approved" });
    signer.refuse = undefined;
    const { seal } = signer;
    signer.seal = () => Promise.reject(new Error("ECONNREFUSED"));
    w.advance(60);
    await settle(w, 1);
    expect(await answerTouch(w)).toMatchObject({ state: "approved" });
    expect(w.x.ops("sendChat")).toHaveLength(0);
    signer.seal = seal;
    w.advance(60);
    await settle(w, 2);
    expect(w.x.ops("sendChat")).toHaveLength(1);
    expect((await answerTouch(w))?.state).toBe("sent");
  });

  it("leaves it to a person when X refuses it", async () => {
    const { w } = await answering(makeDb);
    w.x.fail.sendChat = new CorsairCallError(
      "The app answered 403. message-request-not-supported",
      undefined,
      403
    );
    await sendAnswer(w, 3);
    expect(w.x.ops("sendChat")).toHaveLength(1);
    expect(await answerTouch(w)).toMatchObject({
      error: expect.stringContaining("send it in the X app"),
      state: "failed",
    });
    expect(await enrollmentState(w.db, 1, "x")).toBe("replied");
  });

  it("never seals a second copy when X didn't say whether the first went out", async () => {
    const { signer, w } = await answering(makeDb);
    w.x.fail.sendChat = Object.assign(new Error("socket hang up"), {
      lost: true,
    });
    await sendAnswer(w, 1);
    expect((await answerTouch(w))?.state).toBe("unknown");
    w.advance(90);
    await settle(w, 3);
    expect(signer.asked).toHaveLength(1);
    expect(w.x.ops("sendChat")).toHaveLength(1);
    expect((await answerTouch(w))?.state).toBe("sent");
    expect(await enrollmentState(w.db, 1, "x")).toBe("replied");
  });

  it("holds the answer when they write again before it goes out", async () => {
    const { signer, w } = await answering(makeDb);
    await approve(w.db, w.deps.templates, { kind: "x_answer" }, w.clock.now);
    w.x.inChat("u1", {
      at: at(w, 30),
      from: "u1",
      id: "m2",
      kind: "text",
      text: "also, is it free?",
    });
    w.advance(NEXT_DAY);
    await settle(w, 1);
    expect(
      signer.asked.filter(
        (a) => !a.events.some((e) => e.includes("is it free"))
      )
    ).toHaveLength(0);
    expect(w.x.ops("sendChat")).toHaveLength(0);
  });

  it("answers by plain DM when nothing in their chat is encrypted", async () => {
    const s = await setup(makeDb, { config: { x_answers: "api" } });
    const signer = new FakeXChatSigner();
    s.w.deps.xchatSigner = signer;
    s.w.x.theyWrite("u1", "plain hello", s.w.clock.now);
    s.w.advance(1);
    await settle(s.w);
    const dms = s.w.x.ops("sendDm").length;
    await sendAnswer(s.w);
    expect(signer.asked).toHaveLength(0);
    expect(s.w.x.ops("sendDm")).toHaveLength(dms + 1);
  });
});

describe("the X Chat signer's client", () => {
  const withService = async (
    answer: unknown,
    run: (path: string, asked: Record<string, unknown>[]) => Promise<void>
  ) => {
    const dir = await mkdtemp(join(tmpdir(), "xs-"));
    const path = join(dir, "s.sock");
    const asked: Record<string, unknown>[] = [];
    const server = createServer((socket) => {
      socket.on("data", (d) => {
        asked.push(JSON.parse(String(d)) as Record<string, unknown>);
        socket.end(`${JSON.stringify(answer)}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
      await run(path, asked);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true });
    }
  };
  const input = {
    account: "sam-x",
    events: ["e1"],
    keyEvents: ["k1"],
    me: "1230042",
    publicKeys: {},
    text: "hey",
    to: "9",
  };

  it("asks X which format the sender's bucket takes, once, and passes it on", async () => {
    const urls: string[] = [];
    const fetcher = ((url: string) => {
      urls.push(url);
      return Promise.resolve(Response.json({ features: { v1_send: true } }));
    }) as unknown as typeof fetch;
    const answer = {
      event: "E",
      message_id: "M",
      ok: true,
      signature: "S",
      xdk_version: "0.7.7",
    };
    await withService(answer, async (path, asked) => {
      const signer = xchatSigner(path, fetcher);
      expect(await signer.seal(input)).toEqual({
        sealed: {
          event: "E",
          messageId: "M",
          signature: "S",
          xdkVersion: "0.7.7",
        },
      });
      await signer.seal(input);
      expect(urls).toEqual(["https://api.x.com/2/chat/features?bucket=42"]);
      expect(asked[0]).toEqual({
        account: "sam-x",
        events: ["e1"],
        key_events: ["k1"],
        me: "1230042",
        public_keys: {},
        text: "hey",
        to: "9",
        v1: true,
      });
    });
  });

  it("uses the older format when X doesn't say, and passes refusals on", async () => {
    const fetcher = (() =>
      Promise.reject(new Error("offline"))) as unknown as typeof fetch;
    await withService(
      { code: "daily_limit", error: "30 today", ok: false },
      async (path, asked) => {
        expect(await xchatSigner(path, fetcher).seal(input)).toEqual({
          refused: { later: true, reason: "30 today" },
        });
        expect(asked[0]?.v1).toBe(false);
      }
    );
    await withService(
      { code: "key_replaced", error: "the saved key is old", ok: false },
      async (path) => {
        expect(await xchatSigner(path, fetcher).seal(input)).toEqual({
          refused: { later: false, reason: "the saved key is old" },
        });
      }
    );
  });

  it("throws on an incomplete answer, so nothing is sent", async () => {
    await withService({ event: "E", ok: true }, async (path) => {
      await expect(
        xchatSigner(path, (() =>
          Promise.reject(
            new Error("offline")
          )) as unknown as typeof fetch).seal(input)
      ).rejects.toThrow("incomplete");
    });
  });
});
