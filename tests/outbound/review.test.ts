import { eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import {
  DraftDeclined,
  type RevisionInput,
  withoutGreeting,
} from "#engine/outbound/copy/draft.js";
import {
  enrollmentTable,
  eventTable,
  personTable,
  reviewTable,
  type SenderConfig,
  senderSlackChannels,
  senderTable,
  suppressionTable,
  touchTable,
} from "#engine/outbound/db.js";
import {
  greetingName,
  isBasicFirstTouch,
  keepsFixedCopy,
  redraftPlanned,
} from "#engine/outbound/engine/plan.js";
import { tick } from "#engine/outbound/engine/tick.js";
import { enroll } from "#engine/outbound/enroll.js";
import { importCsv } from "#engine/outbound/importer.js";
import { redraftAnswers } from "#engine/outbound/replies.js";
import {
  fromSlack,
  refreshPosts,
  retirePosts,
} from "#engine/outbound/review/slack.js";
import { approve, editBody } from "#engine/outbound/review.js";
import type { AgentDb } from "#lib/grants/config.js";
import {
  addLinkedInSender,
  closeServer,
  csvFile,
  drivers,
  enrollmentState,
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

const ALEX = "UALEX";
const SS_FIRST =
  "hey person, saw you're building something new! are you raising soon? would love to hear what you're working on";
const SAM_ID = "USAM";

interface Setup {
  readonly count?: number;
  readonly network?: string;
  readonly tiers?: string[];
}

const setup = async (
  makeDb: () => Promise<AgentDb>,
  opts: Setup = {}
): Promise<
  World & { drafter: FakeDrafter; slack: FakeSlack; sorter: FakeSorter }
> => {
  const w = await world(makeDb);
  const drafter = new FakeDrafter();
  const sorter = new FakeSorter();
  const slack = new FakeSlack();
  w.deps.drafter = drafter;
  w.deps.sorter = sorter;
  w.deps.review = {
    approvers: new Set([ALEX, SAM_ID]),
    channel: "COUT",
    slack,
  };
  await addLinkedInSender(w.db);
  const count = opts.count ?? 1;
  await importCsv(
    w.db,
    csvFile(
      Array.from({ length: count }, (_, i) =>
        person(i + 1, { tier: opts.tiers?.[i] ?? "A-just-raised" })
      )
    ),
    w.clock.now
  );
  for (let i = 1; i <= count; i += 1) {
    w.linkedin.profiles.set(`person-${i}`, {
      firstName: "Person",
      networkDistance: opts.network ?? "THIRD_DEGREE",
      providerId: `ACo${i}`,
    });
  }
  await enroll(w.db, { limit: 10, sender: await sender(w) }, w.clock.now);
  return { ...w, drafter, slack, sorter };
};

const settle = (w: World, ticks = 2) =>
  repeat(ticks, async () => {
    await tick(w.deps, { forceSync: true });
    w.advance(13);
  });

const dayAfter = (w: World, days: number) => {
  w.clock.now = new Date(Date.UTC(2026, 9, 28 + days, 12));
};

describe("fromSlack", () => {
  it("turns Slack link markup and escapes back into plain text", () => {
    expect(
      fromSlack("Try <https://acme.com|acme.com> &amp; tell me &lt;3")
    ).toBe("Try acme.com & tell me <3");
    expect(fromSlack("<https://example.com/a>")).toBe("https://example.com/a");
    expect(fromSlack("<mailto:sam@acme.com|sam@acme.com>")).toBe(
      "sam@acme.com"
    );
  });
});

describe.each(drivers)("Slack review lane (%s)", (_name, makeDb) => {
  it("posts a drafted invite, sends it on an approver's ✅, and reports it", async () => {
    const w = await setup(makeDb);
    await settle(w);
    const [post] = w.slack.posts();
    expect(post?.text).toContain("Invite with a note");
    expect(post?.text).toContain("invite draft for Person");

    w.slack.react(post?.ts ?? "", "white_check_mark", "USOMEONE");
    await settle(w, 1);
    expect(w.linkedin.ops("invite")).toHaveLength(0);

    w.slack.react(post?.ts ?? "", "white_check_mark", SAM_ID);
    await settle(w, 2);
    expect(w.linkedin.ops("invite")).toEqual([
      { args: ["ACo1", "invite draft for Person"], op: "invite" },
    ]);
    const [invite] = await touches(w.db, "invite");
    expect(invite?.approvedBy).toBe(`slack:${SAM_ID}`);
    expect(w.slack.messages.get(post?.ts ?? "")?.text).toContain("→ sent");
  });

  it("posts a sender's drafts in its own channel, titled by network, and reads the ✅ there", async () => {
    const w = await setup(makeDb);
    await w.db
      .update(senderTable)
      .set({
        config: sql`${senderTable.config} || '{"slack_channel":"CALEX"}'::jsonb`,
      })
      .where(eq(senderTable.id, "alex"));
    await settle(w);
    const [post] = w.slack.posts();
    expect(post?.channel).toBe("CALEX");
    expect(post?.text).toContain("LinkedIn · Invite with a note");
    w.slack.react(post?.ts ?? "", "white_check_mark", SAM_ID);
    await settle(w, 2);
    expect(w.slack.reads).toContain("CALEX");
    expect(w.linkedin.ops("invite")).toHaveLength(1);
    const [review] = await w.db.select().from(reviewTable);
    expect(review?.channel).toBe("CALEX");
  });

  it("falls back to the lane's channel for a sender without one", async () => {
    const w = await setup(makeDb);
    await settle(w);
    const [post] = w.slack.posts();
    expect(post?.channel).toBe("COUT");
  });

  it("sends the text an approver wrote in the thread", async () => {
    const w = await setup(makeDb);
    await settle(w);
    const [post] = w.slack.posts();
    w.slack.reply(
      post?.ts ?? "",
      "Hi Person, saw the round. Would be good to connect.",
      ALEX
    );
    await settle(w, 1);
    const [edited] = await touches(w.db, "invite");
    expect(edited?.body).toBe(
      "Hi Person, saw the round. Would be good to connect."
    );
    expect(edited?.bodySource).toBe("human");
    expect(edited?.state).toBe("planned");

    w.slack.react(post?.ts ?? "", "white_check_mark", ALEX);
    await settle(w, 2);
    expect(w.linkedin.ops("invite")[0]?.args[1]).toBe(
      "Hi Person, saw the round. Would be good to connect."
    );
  });

  it("refuses an edit that is too long for an invite note", async () => {
    const w = await setup(makeDb);
    await settle(w);
    const [post] = w.slack.posts();
    w.slack.reply(post?.ts ?? "", "x".repeat(320), ALEX);
    await settle(w, 1);
    const [invite] = await touches(w.db, "invite");
    expect(invite?.body).toBe("invite draft for Person");
    const notes = [...w.slack.messages.values()].filter(
      (m) => m.thread === post?.ts && m.user === "UBOT"
    );
    expect(notes.some((m) => m.text.startsWith("Not used"))).toBe(true);
  });

  it("rewrites the draft from an approver's note and waits for a ✅", async () => {
    const w = await setup(makeDb);
    const notes: string[] = [];
    Object.assign(w.drafter, {
      revise: (input: RevisionInput) => {
        notes.push(input.note);
        return Promise.resolve({
          basis: "second paragraph",
          body: `${input.current} (rewritten)`,
          rewritten: true,
        });
      },
    });
    await settle(w);
    const [post] = w.slack.posts();
    w.slack.reply(post?.ts ?? "", "don't say what Acme does", SAM_ID);
    await settle(w, 1);
    const [invite] = await touches(w.db, "invite");
    expect(invite?.body).toBe("invite draft for Person (rewritten)");
    expect(invite?.state).toBe("planned");
    expect(notes).toEqual(["don't say what Acme does"]);
    const bot = [...w.slack.messages.values()].filter(
      (m) => m.thread === post?.ts && m.user === "UBOT"
    );
    expect(
      bot.some((m) =>
        m.text.startsWith(
          `Rewrote the draft above from <@${SAM_ID}>'s note (second paragraph)`
        )
      )
    ).toBe(true);
    expect(w.linkedin.ops("invite")).toHaveLength(0);
  });

  it("keeps the draft and says so when it can't rewrite from the note", async () => {
    const w = await setup(makeDb);
    Object.assign(w.drafter, {
      revise: () => Promise.reject(new Error("Claude is busy")),
    });
    await settle(w);
    const [post] = w.slack.posts();
    w.slack.reply(post?.ts ?? "", "make it warmer", ALEX);
    await settle(w, 1);
    const [invite] = await touches(w.db, "invite");
    expect(invite?.body).toBe("invite draft for Person");
    const bot = [...w.slack.messages.values()].filter(
      (m) => m.thread === post?.ts && m.user === "UBOT"
    );
    expect(
      bot.some((m) => m.text.startsWith("I couldn't rewrite it from that note"))
    ).toBe(true);
  });

  it("skips a draft on ❌ and ends that sequence", async () => {
    const w = await setup(makeDb);
    await settle(w);
    const [post] = w.slack.posts();
    w.slack.react(post?.ts ?? "", "x", ALEX);
    await settle(w, 2);
    expect(w.linkedin.ops("invite")).toHaveLength(0);
    expect(await enrollmentState(w.db, 1)).toBe("stopped");
  });

  it("batches invites without a note, and drops the ones an approver skips", async () => {
    const w = await setup(makeDb, {
      count: 3,
      tiers: ["C-it", "C-it", "C-it"],
    });
    await settle(w, 4);
    const [batch] = w.slack.posts();
    expect(batch?.text).toContain("3 invites without a note");
    w.slack.reply(batch?.ts ?? "", "skip 2", SAM_ID);
    w.slack.react(batch?.ts ?? "", "white_check_mark", SAM_ID);
    await settle(w, 8);
    const sent = w.linkedin.ops("invite").map((c) => c.args[0]);
    expect(sent.sort()).toEqual(["ACo1", "ACo3"]);
    expect(await enrollmentState(w.db, 2)).toBe("stopped");
  });

  it("posts a note when the sender already talks to the lead", async () => {
    const w = await setup(makeDb, { network: "FIRST_DEGREE" });
    w.linkedin.theyWrite(
      "ACo1",
      "See you at the meetup",
      new Date("2026-09-01T10:00:00Z")
    );
    await settle(w);
    await settle(w);
    const notes = w.slack
      .posts()
      .filter((p) => p.text.includes("already a conversation"));
    expect(notes).toHaveLength(1);
  });
});

const autoApprove = async (w: World, kinds: string[]) => {
  const current = await sender(w);
  const config: SenderConfig = { ...current.config, auto_approve: kinds };
  await w.db
    .update(senderTable)
    .set({ config })
    .where(eq(senderTable.id, current.id));
};

describe("keepsFixedCopy", () => {
  it.each([
    [
      "hey ana, saw you're building something new! raising soon? would love to hear what you're building",
      "ana",
      true,
    ],
    [
      "hey ana, saw you're building something new! would love to hear what you're working on",
      "ana",
      false,
    ],
    [
      "hey there, saw you're building something new! raising soon? what are you working on",
      "ana",
      false,
    ],
    [
      "hey ana, building something new! raising soon? check acme.com, what are you working on",
      "ana",
      false,
    ],
    [
      "hey ana, saw you're building something new — raising soon? what are you working on",
      "ana",
      false,
    ],
  ])("%s → %s", (text, name, ok) => {
    expect(keepsFixedCopy(text, name, 200)).toBe(ok);
  });
});

describe("greetingName", () => {
  it("greets by a plain first name, skipping titles and handle-like names", () => {
    expect(greetingName({ firstName: "Arshia", fullName: "Arshia K" })).toBe(
      "Arshia"
    );
    expect(greetingName({ firstName: "Dr", fullName: "Dr. Jane Doe" })).toBe(
      "Jane"
    );
    expect(greetingName({ firstName: null, fullName: "Prof Ravi Rao" })).toBe(
      "Ravi"
    );
    expect(
      greetingName({
        firstName: "druxamb•base•eth",
        fullName: "druxamb•base•eth",
      })
    ).toBe("");
    expect(
      greetingName({ firstName: "Mary-Jane", fullName: "Mary-Jane O'Neil" })
    ).toBe("Mary-Jane");
  });
});

describe.each(drivers)("auto-approved sends (%s)", (_name, makeDb) => {
  it("sends without a draft post, then posts what went out once", async () => {
    const w = await setup(makeDb);
    await autoApprove(w, ["invite"]);
    await settle(w, 3);
    expect(w.linkedin.ops("invite")).toEqual([
      { args: ["ACo1", "invite draft for Person"], op: "invite" },
    ]);
    const posts = w.slack.posts();
    expect(posts).toHaveLength(1);
    expect(posts[0]?.text).toContain("invite draft for Person");
    expect(posts[0]?.text).toContain("sent on its own");
    expect(posts[0]?.text).not.toContain("React ✅");
    await settle(w, 2);
    expect(w.slack.posts()).toHaveLength(1);
  });

  it("lets a segment's plain first touch through and holds everyone else's", async () => {
    const w = await setup(makeDb);
    await autoApprove(w, ["founders:invite"]);
    await settle(w, 3);
    expect(w.linkedin.ops("invite")).toEqual([]);
    const [held] = await touches(w.db, "invite");
    expect(held?.state).toBe("planned");

    const w2 = await setup(makeDb);
    await autoApprove(w2, ["founders:invite"]);
    await w2.db.update(personTable).set({
      data: sql`${personTable.data} || '{"segment":"founders"}'::jsonb`,
    });
    await settle(w2, 3);
    expect(w2.linkedin.ops("invite")).toEqual([
      { args: ["ACo1", SS_FIRST], op: "invite" },
    ]);
  });

  it("sends the segment's fixed first message as the note, then waits for the follow-up instead of asking again", async () => {
    const w = await setup(makeDb);
    await autoApprove(w, ["founders:invite"]);
    await w.db.update(personTable).set({
      data: sql`${personTable.data} || '{"segment":"founders"}'::jsonb`,
    });
    await settle(w, 3);
    expect(w.linkedin.ops("invite")).toEqual([
      { args: ["ACo1", SS_FIRST], op: "invite" },
    ]);
    const [invite] = await touches(w.db, "invite");
    expect(invite?.bodySource).toBe("fixed");
    expect(w.drafter.asked).toHaveLength(0);

    w.linkedin.pending.clear();
    w.linkedin.profiles.set("person-1", {
      firstName: "Person",
      networkDistance: "FIRST_DEGREE",
      providerId: "ACo1",
    });
    await settle(w, 2);
    expect(await enrollmentState(w.db, 1)).toBe("dm1_sent");
    expect(await touches(w.db, "dm1")).toEqual([]);

    w.advance(8 * 24 * 60);
    await settle(w, 1);
    const [dm2] = await touches(w.db, "dm2");
    expect(dm2?.state).toBe("planned");
    expect(w.drafter.asked.at(-1)?.thread?.[0]?.text).toBe(SS_FIRST);
  });

  it("sends Claude's light rewording when it keeps the copy, and the copy itself when it doesn't", async () => {
    const w = await setup(makeDb, { count: 2 });
    await autoApprove(w, ["founders:invite"]);
    await w.db.update(personTable).set({
      data: sql`${personTable.data} || '{"segment":"founders"}'::jsonb`,
    });
    const variants = [
      "hey person! saw you're building something new, raising soon? would love to hear what you're working on",
      "hey person, congrats on what you're building!",
    ];
    w.drafter.vary = () => Promise.resolve(variants.shift() ?? "");
    await settle(w, 6);
    const notes = (await touches(w.db, "invite")).map((t) => t.body);
    expect(notes).toEqual([
      "hey person! saw you're building something new, raising soon? would love to hear what you're working on",
      SS_FIRST,
    ]);
  });

  it("gives a first DM the fixed copy that fits what the invite carried", async () => {
    const w = await setup(makeDb, { count: 2 });
    await w.db.update(personTable).set({
      data: sql`${personTable.data} || '{"segment":"founders"}'::jsonb`,
    });
    await settle(w, 5);
    const invites = await touches(w.db, "invite");
    expect(invites).toHaveLength(2);
    await w.db
      .update(touchTable)
      .set({
        body: "hey person, saw you're building something new!",
        bodySource: "ai",
      })
      .where(eq(touchTable.id, invites[0]?.id ?? 0));
    await w.db
      .update(touchTable)
      .set({ body: null, bodySource: null })
      .where(eq(touchTable.id, invites[1]?.id ?? 0));
    await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
    await settle(w, 3);
    w.linkedin.pending.clear();
    for (const i of [1, 2]) {
      w.linkedin.profiles.set(`person-${i}`, {
        firstName: "Person",
        networkDistance: "FIRST_DEGREE",
        providerId: `ACo${i}`,
      });
    }
    await settle(w, 2);
    const dms = (await touches(w.db, "dm1")).map((t) => [
      t.enrollmentId,
      t.body,
      t.bodySource,
    ]);
    expect(dms).toEqual(
      expect.arrayContaining([
        [
          invites[0]?.enrollmentId,
          "thanks for connecting person! are you raising soon? would love to hear what you're working on",
          "fixed",
        ],
        [invites[1]?.enrollmentId, SS_FIRST, "fixed"],
      ])
    );
  });

  it("redraft --auto-approved rewrites queued auto-approved openers and leaves human approvals alone", async () => {
    const w = await setup(makeDb, { count: 2 });
    await settle(w, 5);
    const invites = await touches(w.db, "invite");
    expect(invites.map((t) => t.body)).toEqual([
      "invite draft for Person",
      "invite draft for Person",
    ]);
    await w.db
      .update(touchTable)
      .set({ approvedBy: "auto:sender", state: "approved" })
      .where(eq(touchTable.id, invites[0]?.id ?? 0));
    await w.db
      .update(touchTable)
      .set({ approvedBy: "slack:USAM", state: "approved" })
      .where(eq(touchTable.id, invites[1]?.id ?? 0));
    await autoApprove(w, ["founders:invite"]);
    await w.db.update(personTable).set({
      data: sql`${personTable.data} || '{"segment":"founders"}'::jsonb`,
    });

    expect((await redraftPlanned(w.deps, "alex")).approved).toEqual([]);
    const report = await redraftPlanned(w.deps, "alex", {
      autoApproved: true,
    });
    expect(report.approved).toEqual([invites[0]?.id]);
    const after = await touches(w.db, "invite");
    expect(after.map((t) => [t.body, t.state, t.approvedBy])).toEqual([
      [SS_FIRST, "approved", "auto:sender"],
      ["invite draft for Person", "approved", "slack:USAM"],
    ]);
  });

  it("lists the senders' own Slack channels for the bot", async () => {
    const w = await setup(makeDb);
    expect(await senderSlackChannels(w.db)).toEqual([]);
    const current = await sender(w);
    await w.db
      .update(senderTable)
      .set({ config: { ...current.config, slack_channel: "C_OWN" } })
      .where(eq(senderTable.id, current.id));
    expect(await senderSlackChannels(w.db)).toEqual(["C_OWN"]);
  });

  it("keeps replies to people who wrote back on approval", async () => {
    const w = await setup(makeDb, { network: "FIRST_DEGREE" });
    await autoApprove(w, ["invite", "dm1", "dm1_existing", "dm2"]);
    await settle(w, 3);
    w.linkedin.theyWrite("ACo1", "Yes we do, tell me more", w.clock.now);
    w.sorter.labels.set("Yes we do, tell me more", { type: "interested" });
    await settle(w, 3);
    const [reply] = await touches(w.db, "reply");
    expect(reply?.state).toBe("planned");
    expect(reply?.approvedBy).toBeNull();
  });

  it("redrafts planned messages in the new voice, approves them and closes their posts", async () => {
    const w = await setup(makeDb);
    await settle(w);
    const [post] = w.slack.posts();
    expect(post?.text).toContain("React ✅");

    await autoApprove(w, ["invite"]);
    w.drafter.draft = (input) =>
      Promise.resolve({
        basis: "new voice",
        body: `Hey ${input.person.firstName ?? "there"}, congrats! Would love to connect.`,
      });
    const report = await redraftPlanned(w.deps, "alex");
    expect(report.approved).toHaveLength(1);
    const closed = await retirePosts(w.deps, report.approved, "Redrafted.");
    expect(closed).toBe(1);
    expect(w.slack.messages.get(post?.ts ?? "")?.text).toContain(
      "Hey Person, congrats!"
    );
    expect(w.slack.messages.get(post?.ts ?? "")?.text).toContain("Redrafted.");
    expect(await w.db.select().from(reviewTable)).toHaveLength(0);

    await settle(w, 3);
    expect(w.linkedin.ops("invite")).toEqual([
      {
        args: ["ACo1", "Hey Person, congrats! Would love to connect."],
        op: "invite",
      },
    ]);
    const mirrored = w.slack
      .posts()
      .filter((p) => p.text.includes("sent on its own"));
    expect(mirrored).toHaveLength(1);
  });

  it("leaves a message a person wrote alone when redrafting", async () => {
    const w = await setup(makeDb);
    await settle(w);
    const [post] = w.slack.posts();
    w.slack.reply(post?.ts ?? "", "Hi Person, my own words.", ALEX);
    await settle(w, 1);
    await autoApprove(w, ["invite"]);
    const report = await redraftPlanned(w.deps, "alex");
    expect(report.approved).toHaveLength(0);
    const [invite] = await touches(w.db, "invite");
    expect(invite?.body).toBe("Hi Person, my own words.");
    expect(invite?.state).toBe("planned");
  });
});

describe.each(drivers)("replies (%s)", (_name, makeDb) => {
  /** A connected lead who got DM 1. */
  const afterDm1 = async (makeDbFn: () => Promise<AgentDb>) => {
    const w = await setup(makeDbFn, { network: "FIRST_DEGREE" });
    await settle(w);
    await approve(w.db, w.deps.templates, { kind: "dm1" }, w.clock.now);
    await settle(w, 1);
    expect(await enrollmentState(w.db, 1)).toBe("dm1_sent");
    return w;
  };

  it("keeps the sequence going for an out-of-office and moves the follow-up past the return date", async () => {
    const w = await afterDm1(makeDb);
    w.sorter.labels.set("Away until Nov 10", {
      returnDate: "2026-11-10",
      type: "out_of_office",
    });
    dayAfter(w, 1);
    w.linkedin.theyWrite("ACo1", "Away until Nov 10", w.clock.now);
    await settle(w, 1);
    expect(await enrollmentState(w.db, 1)).toBe("dm1_sent");
    const [row] = await w.db
      .select({ due: enrollmentTable.stepDueAt })
      .from(enrollmentTable);
    expect(row?.due?.toISOString()).toBe("2026-11-11T14:00:00.000Z");
    const [ooo] = await w.db
      .select()
      .from(eventTable)
      .where(sql`${eventTable.type} = 'reply.out_of_office'`);
    expect(ooo).toBeDefined();
  });

  it("stops and suppresses someone who asks not to be contacted, with no suggested answer", async () => {
    const w = await afterDm1(makeDb);
    w.sorter.labels.set("Please remove me", {
      type: "not_interested",
      unsubscribe: true,
    });
    dayAfter(w, 1);
    w.linkedin.theyWrite("ACo1", "Please remove me", w.clock.now);
    await settle(w, 1);
    expect(await enrollmentState(w.db, 1)).toBe("replied");
    const suppressed = await w.db.select().from(suppressionTable);
    expect(suppressed.map((r) => r.kind).sort()).toEqual(["email", "linkedin"]);
    expect(await touches(w.db, "reply")).toHaveLength(0);
    expect(w.slack.posts().some((p) => p.text.includes("do-not-contact"))).toBe(
      true
    );
  });

  it("drafts an answer to an interested reply and sends it on ✅", async () => {
    const w = await afterDm1(makeDb);
    dayAfter(w, 1);
    w.linkedin.theyWrite("ACo1", "Sure, how does pricing work?", w.clock.now);
    await settle(w, 1);
    expect(await enrollmentState(w.db, 1)).toBe("replied");
    const [answer] = await touches(w.db, "reply");
    expect(answer?.state).toBe("planned");
    expect(w.drafter.asked.at(-1)?.thread?.at(-1)).toMatchObject({
      fromThem: true,
      text: "Sure, how does pricing work?",
    });
    const post = w.slack
      .posts()
      .find((p) => p.text.includes("Answer to their reply"));
    expect(post?.text).toContain("Sure, how does pricing work?");
    w.slack.react(post?.ts ?? "", "white_check_mark", ALEX);
    await settle(w, 2);
    const sends = w.linkedin.ops("sendMessage");
    expect(sends.at(-1)?.args[1]).toBe("reply draft for Person");
  });

  it("writes no answer when their message only closes the loop", async () => {
    const w = await afterDm1(makeDb);
    w.drafter.draft = () =>
      Promise.reject(new DraftDeclined("not writing: they only said thanks"));
    dayAfter(w, 1);
    w.linkedin.theyWrite("ACo1", "Yeah, thanks!", w.clock.now);
    await settle(w, 2);
    expect(await touches(w.db, "reply")).toEqual([]);
    expect(
      w.slack.posts().some((p) => p.text.includes("Answer to their reply"))
    ).toBe(false);
  });

  it("cuts a greeting from an answer inside a conversation", () => {
    expect(
      withoutGreeting("hey pranshu, of course! see you fri", "Pranshu")
    ).toBe("of course! see you fri");
    expect(withoutGreeting("Hi there! sounds good", "Ann")).toBe("sounds good");
    expect(withoutGreeting("heyday is a great name", "Bo")).toBe(
      "heyday is a great name"
    );
    expect(withoutGreeting("hey akshat,", "Akshat")).toBe("hey akshat,");
  });

  /** A lead who wrote back, with the sender letting untouched answers go out after an hour. */
  const answerWaiting = async (makeDbFn: () => Promise<AgentDb>) => {
    const w = await afterDm1(makeDbFn);
    await w.db
      .update(senderTable)
      .set({
        config: sql`${senderTable.config} || '{"answer_after_minutes": 60}'::jsonb`,
      })
      .where(eq(senderTable.id, "alex"));
    dayAfter(w, 1);
    w.linkedin.theyWrite("ACo1", "Sure, how does pricing work?", w.clock.now);
    await settle(w, 1);
    const post = w.slack
      .posts()
      .find((p) => p.text.includes("Answer to their reply"));
    return { ...w, post };
  };

  it("sends an untouched answer on its own after the sender's wait, and says when in its post", async () => {
    const w = await answerWaiting(makeDb);
    expect(w.post?.text).toContain("approved on its own");
    w.advance(40);
    await settle(w, 1);
    expect(w.linkedin.ops("sendMessage")).toHaveLength(0);
    w.advance(30);
    await settle(w, 2);
    expect(w.linkedin.ops("sendMessage").at(-1)?.args[1]).toBe(
      "reply draft for Person"
    );
    const [answer] = await touches(w.db, "reply");
    expect(answer).toMatchObject({
      approvedBy: "auto:no-objection",
      state: "sent",
    });
    await settle(w, 1);
    expect(w.slack.messages.get(w.post?.ts ?? "")?.text).toContain(
      "on its own: nobody objected in time"
    );
  });

  it("says on the post that an answer is approved, and shows an edit made before it goes out", async () => {
    const w = await answerWaiting(makeDb);
    const card = () => w.slack.messages.get(w.post?.ts ?? "")?.text ?? "";
    w.advance(10 * 60);
    await settle(w, 1);
    const [answer] = await touches(w.db, "reply");
    expect(answer).toMatchObject({
      approvedBy: "auto:no-objection",
      state: "approved",
    });
    expect(card()).not.toContain("React ✅");
    expect(card()).toContain(
      "→ approved; goes out in a few minutes (on its own: nobody objected in time)"
    );

    await editBody(w.db, answer?.id ?? 0, "a corrected answer");
    expect(await refreshPosts(w.deps, [answer?.id ?? 0])).toBe(1);
    expect(card()).toContain("> a corrected answer");
    expect(card()).toContain("→ approved; goes out in a few minutes");
    expect(card()).not.toContain("reply draft for Person");
  });

  /** An answer approved outside the lead's hours, so it waits for the next working day. */
  const approvedOvernight = async (
    makeDbFn: () => Promise<AgentDb>,
    by: "timer" | "✅"
  ) => {
    const w = await answerWaiting(makeDbFn);
    const ts = w.post?.ts ?? "";
    const earlier = w.linkedin.ops("sendMessage").length;
    w.advance(by === "timer" ? 10 * 60 : 8 * 60);
    if (by === "✅") {
      w.slack.react(ts, "white_check_mark", ALEX);
    }
    await settle(w, 1);
    const answer = async () => (await touches(w.db, "reply"))[0];
    expect((await answer())?.state).toBe("approved");
    return {
      ...w,
      answer,
      card: () => w.slack.messages.get(ts)?.text ?? "",
      sent: () =>
        w.linkedin
          .ops("sendMessage")
          .slice(earlier)
          .map((c) => c.args[1]),
      ts,
    };
  };

  it("stops an approved answer on a ❌ until it is sent", async () => {
    const w = await approvedOvernight(makeDb, "timer");
    expect(w.card()).toContain("Until then ❌ stops it");
    w.slack.react(w.ts, "x", ALEX);
    await settle(w, 2);
    expect(await w.answer()).toMatchObject({ state: "skipped" });
    expect(w.card()).toContain(`skipped in Slack by slack:${ALEX}`);
    w.advance(14 * 60);
    await settle(w, 3);
    expect(w.sent()).toEqual([]);
    expect(await enrollmentState(w.db, 1)).toBe("replied");
  });

  it("holds an approved answer on a reply, and sends the new text on a ✅", async () => {
    const w = await approvedOvernight(makeDb, "timer");
    w.slack.reply(w.ts, "pricing is on the site", ALEX);
    await settle(w, 1);
    expect(await w.answer()).toMatchObject({
      approvedBy: null,
      state: "planned",
    });
    expect(w.card()).toContain("React ✅ to send");
    expect(w.card()).not.toContain("approved on its own");
    w.advance(14 * 60);
    await settle(w, 3);
    expect(w.sent()).toEqual([]);
    w.slack.react(w.ts, "white_check_mark", ALEX);
    await settle(w, 2);
    expect(w.sent()).toEqual([(await w.answer())?.body]);
    expect((await w.answer())?.body).not.toBe("reply draft for Person");
  });

  it("puts a changed answer in a new post when the old one already has a ✅", async () => {
    const w = await approvedOvernight(makeDb, "✅");
    const before = w.slack.posts().length;
    w.slack.reply(w.ts, "pricing is on the site", ALEX);
    await settle(w, 2);
    expect((await w.answer())?.state).toBe("planned");
    expect(w.card()).toContain("held after a reply here");
    const fresh = w.slack.posts().slice(before);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]?.text).toContain("React ✅ to send");
    w.advance(13 * 60);
    await settle(w, 3);
    expect(w.sent()).toEqual([]);
    w.slack.react(fresh[0]?.ts ?? "", "white_check_mark", ALEX);
    await settle(w, 2);
    expect(w.sent()).toEqual([(await w.answer())?.body]);
  });

  it("holds it even when the note can't be applied, with no timer", async () => {
    const w = await approvedOvernight(makeDb, "✅");
    const before = w.slack.posts().length;
    Object.assign(w.drafter, {
      revise: () => Promise.reject(new Error("no model")),
    });
    w.slack.reply(w.ts, "make it warmer", ALEX);
    await settle(w, 1);
    const fresh = w.slack.posts().slice(before);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]?.text).not.toContain("approved on its own");
    w.advance(24 * 60);
    await settle(w, 4);
    expect((await w.answer())?.state).toBe("planned");
    expect(w.sent()).toEqual([]);
  });

  it("keeps an answer someone rejected or changed for a person", async () => {
    const rejected = await answerWaiting(makeDb);
    rejected.slack.react(rejected.post?.ts ?? "", "x", ALEX);
    rejected.advance(70);
    await settle(rejected, 2);
    expect(rejected.linkedin.ops("sendMessage")).toHaveLength(0);
    const [no] = await rejected.db
      .select()
      .from(eventTable)
      .where(eq(eventTable.type, "draft.rejected"));
    expect(no?.payload).toMatchObject({
      before: "reply draft for Person",
      by: `slack:${ALEX}`,
      kind: "reply",
      sender: "alex",
    });

    const changed = await answerWaiting(makeDb);
    changed.slack.reply(changed.post?.ts ?? "", "make it shorter", ALEX);
    await settle(changed, 1);
    changed.advance(70);
    await settle(changed, 2);
    expect(changed.linkedin.ops("sendMessage")).toHaveLength(0);
    const [answer] = await touches(changed.db, "reply");
    expect(answer?.state).toBe("planned");
    const [edit] = await changed.db
      .select()
      .from(eventTable)
      .where(eq(eventTable.type, "draft.edited"));
    expect(edit?.payload).toMatchObject({
      before: "reply draft for Person",
      note: "make it shorter",
    });
    expect(edit?.payload.after).toBe(answer?.body);
  });

  it("drops an answer when someone already answered them by hand", async () => {
    const w = await answerWaiting(makeDb);
    w.linkedin.chats
      .find((c) => c.providerId === "ACo1")
      ?.messages.push({
        at: new Date(w.clock.now.getTime() + 60_000).toISOString(),
        fromThem: false,
        id: "ours_by_hand",
        text: "pricing is on acme.com/pricing",
      });
    w.slack.react(w.post?.ts ?? "", "white_check_mark", ALEX);
    w.advance(5);
    await settle(w, 2);
    expect(w.linkedin.ops("sendMessage")).toHaveLength(0);
    const [answer] = await touches(w.db, "reply");
    expect(answer).toMatchObject({
      error: "someone already answered them in the chat",
      state: "skipped",
    });
  });

  it("redrafts waiting answers from the newest reply, saving only with write, and rewrites their posts", async () => {
    const w = await answerWaiting(makeDb);
    w.drafter.draft = (input) =>
      Promise.resolve({
        basis: "redrafted",
        body: `new answer for ${input.person.firstName ?? "them"}`,
      });
    const look = await redraftAnswers(w.deps, {
      senderIds: ["alex"],
      write: false,
    });
    expect(look.done.map((a) => a.after)).toEqual(["new answer for Person"]);
    expect((await touches(w.db, "reply"))[0]?.body).toBe(
      "reply draft for Person"
    );
    const done = await redraftAnswers(w.deps, {
      senderIds: ["alex"],
      write: true,
    });
    expect(
      await refreshPosts(
        w.deps,
        done.done.map((a) => a.id)
      )
    ).toBe(1);
    expect((await touches(w.db, "reply"))[0]?.body).toBe(
      "new answer for Person"
    );
    expect(w.slack.messages.get(w.post?.ts ?? "")?.text).toContain(
      "new answer for Person"
    );
  });

  it("writes from what the engine stored when the chat can't be read", async () => {
    const w = await answerWaiting(makeDb);
    w.linkedin.listMessages = () => Promise.reject(new Error("429"));
    await redraftAnswers(w.deps, { senderIds: ["alex"], write: false });
    const thread = w.drafter.asked.at(-1)?.thread ?? [];
    expect(thread.at(-1)).toMatchObject({
      fromThem: true,
      text: "Sure, how does pricing work?",
    });
    expect(thread.some((l) => !l.fromThem)).toBe(true);
  });

  it("waits for a ✅ when the sender has no wait set", async () => {
    const w = await afterDm1(makeDb);
    dayAfter(w, 1);
    w.linkedin.theyWrite("ACo1", "Sure, how does pricing work?", w.clock.now);
    await settle(w, 1);
    const post = w.slack
      .posts()
      .find((p) => p.text.includes("Answer to their reply"));
    expect(post?.text).not.toContain("approved on its own");
    w.advance(180);
    await settle(w, 2);
    expect(w.linkedin.ops("sendMessage")).toHaveLength(0);
  });

  it("treats a reply it couldn't sort as a plain reply after 30 minutes", async () => {
    const w = await afterDm1(makeDb);
    w.deps.sorter = {
      sort: () => Promise.reject(new Error("Claude down")),
    };
    dayAfter(w, 1);
    w.linkedin.theyWrite("ACo1", "Hmm", w.clock.now);
    await tick(w.deps, { forceSync: true });
    expect(await enrollmentState(w.db, 1)).toBe("dm1_sent");
    w.advance(31);
    await tick(w.deps, { forceSync: true });
    expect(await enrollmentState(w.db, 1)).toBe("replied");
  });

  it("records a redirect for a person to act on", async () => {
    const w = await afterDm1(makeDb);
    w.sorter.labels.set("Talk to Sam, our IT lead", {
      redirectTo: {
        email: null,
        linkedin: null,
        name: "Sam",
        title: "IT lead",
      },
      type: "redirect",
    });
    dayAfter(w, 1);
    w.linkedin.theyWrite("ACo1", "Talk to Sam, our IT lead", w.clock.now);
    await settle(w, 2);
    const [redirect] = await w.db
      .select()
      .from(eventTable)
      .where(sql`${eventTable.type} = 'reply.redirect'`);
    expect(redirect?.payload).toMatchObject({ to: { name: "Sam" } });
    expect(
      w.slack.posts().some((p) => p.text.includes("pointed to Sam, IT lead"))
    ).toBe(true);
    const [any] = await w.db
      .select()
      .from(touchTable)
      .where(sql`${touchTable.kind} = 'reply'`);
    expect(any?.state).toBe("planned");
  });
});

describe("isBasicFirstTouch", () => {
  it.each([
    [
      "dm1",
      "hey james thanks for connecting! are you raising soon? would love to hear what you're working on",
      true,
    ],
    [
      "x_dm1",
      "hey james, saw you're building in bangalore! are you raising soon?",
      true,
    ],
    [
      "inmail",
      "hi joshua, noticed you're building something new! thinking about raising soon? would love to hear what you're building",
      true,
    ],
    [
      "inmail_paid",
      "hey maya, saw you're building something new! any plans to raise?",
      true,
    ],
    ["dm1", "hey james, try acme.com with ACME20", false],
    ["dm1", "hey james, check https://example.com", false],
    ["dm1", "hey james, we built Acme for this", false],
    ["dm1", "", false],
    ["invite", "", true],
    ["dm1", "x".repeat(270), false],
  ])("%s %s → %s", (kind, body, ok) => {
    expect(isBasicFirstTouch(kind, body)).toBe(ok);
  });
});
