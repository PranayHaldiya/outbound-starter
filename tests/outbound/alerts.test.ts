import { afterAll, describe, expect, it } from "vitest";
import { tick } from "#engine/outbound/engine/tick.js";
import { enroll } from "#engine/outbound/enroll.js";
import { importCsv } from "#engine/outbound/importer.js";
import {
  alertRunFailure,
  buildDigest,
  emptyNotifyReport,
  errorAlerts,
} from "#engine/outbound/review/alerts.js";
import { approve } from "#engine/outbound/review.js";
import type { AgentDb } from "#lib/grants/config.js";
import {
  addLinkedInSender,
  closeServer,
  csvFile,
  drivers,
  FakeDrafter,
  FakeSlack,
  person,
  sender,
  type World,
  world,
} from "./helpers.js";

afterAll(closeServer);

const ALEX = "UALEX";
const PAUSED = /is paused until/;
const SIGN_IN = /needs signing in again/;
const BACK = /connected again/;
const ENGINE_ERROR = /engine error/;
const RUN_TWICE = /run, seen on 2 runs/;
const DIGEST = /the last 24 hours/;

const setup = async (
  makeDb: () => Promise<AgentDb>,
  digest?: { hour: number; timeZone: string }
): Promise<World & { slack: FakeSlack }> => {
  const w = await world(makeDb);
  const slack = new FakeSlack();
  w.deps.drafter = new FakeDrafter();
  w.deps.review = {
    approvers: new Set([ALEX]),
    channel: "COUT",
    digest,
    slack,
  };
  await addLinkedInSender(w.db);
  await importCsv(
    w.db,
    csvFile([person(1, { tier: "A-just-raised" })]),
    w.clock.now
  );
  w.linkedin.profiles.set("person-1", {
    firstName: "Person",
    networkDistance: "THIRD_DEGREE",
    providerId: "ACo1",
  });
  await enroll(w.db, { limit: 10, sender: await sender(w) }, w.clock.now);
  return { ...w, slack };
};

const texts = (slack: FakeSlack) => slack.posts().map((m) => m.text);

const alertsMatching = (slack: FakeSlack, pattern: RegExp) =>
  texts(slack).filter((t) => pattern.test(t));

describe.each(drivers)("alerts (%s)", (_name, makeDb) => {
  it("says when a LinkedIn limit pauses a sender, once", async () => {
    const w = await setup(makeDb);
    await tick(w.deps, { forceSync: true });
    w.advance(13);
    await tick(w.deps, { forceSync: true });
    await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
    w.linkedin.fail.invite = Object.assign(new Error("Too many requests"), {
      status: 429,
    });
    await tick(w.deps);
    const paused = alertsMatching(w.slack, PAUSED);
    expect(paused).toHaveLength(1);
    expect(paused[0]).toContain("Alex Kim's LinkedIn");
    expect(paused[0]).toContain("ask the review bot in a thread here");

    w.advance(13);
    await tick(w.deps);
    expect(alertsMatching(w.slack, PAUSED)).toHaveLength(1);
  });

  it("alerts when the account is disconnected, repeats daily, and says when it is back", async () => {
    const w = await setup(makeDb);
    w.linkedin.account = { locked: false, status: "DISCONNECTED" };
    await tick(w.deps);
    expect(alertsMatching(w.slack, SIGN_IN)).toHaveLength(1);
    expect(texts(w.slack).join("\n")).toContain(
      "the review bot in a thread here for a reconnect link"
    );

    w.advance(40);
    await tick(w.deps);
    expect(alertsMatching(w.slack, SIGN_IN)).toHaveLength(1);

    w.advance(24 * 60);
    await tick(w.deps);
    expect(alertsMatching(w.slack, SIGN_IN)).toHaveLength(2);

    w.linkedin.account = { locked: false, status: "running" };
    w.advance(40);
    await tick(w.deps);
    expect(alertsMatching(w.slack, BACK)).toHaveLength(1);
  });

  it("checks the account at most every half hour", async () => {
    const w = await setup(makeDb);
    await tick(w.deps);
    w.advance(10);
    await tick(w.deps);
    expect(w.linkedin.ops("accountState")).toHaveLength(1);
    w.advance(25);
    await tick(w.deps);
    expect(w.linkedin.ops("accountState")).toHaveLength(2);
    expect(texts(w.slack).join("\n")).not.toMatch(SIGN_IN);
  });

  it("posts an error only when it comes back on a second run", async () => {
    const w = await setup(makeDb);
    const report = emptyNotifyReport();
    const steps = [
      { messages: ["alex: socket hang up (req 123)"], where: "sync" },
    ];
    await errorAlerts(w.deps, steps, report);
    expect(alertsMatching(w.slack, ENGINE_ERROR)).toHaveLength(0);

    w.advance(10);
    await errorAlerts(
      w.deps,
      [{ messages: ["alex: socket hang up (req 456)"], where: "sync" }],
      report
    );
    const [alert] = alertsMatching(w.slack, ENGINE_ERROR);
    expect(alert).toContain("sync, seen on 2 runs");

    w.advance(10);
    await errorAlerts(w.deps, steps, report);
    expect(alertsMatching(w.slack, ENGINE_ERROR)).toHaveLength(1);
    expect(report.alerts).toBe(1);
  });

  it("forgets a one-off error after an hour", async () => {
    const w = await setup(makeDb);
    await alertRunFailure(w.deps, new Error("database timeout"));
    w.advance(90);
    await alertRunFailure(w.deps, new Error("database timeout"));
    expect(alertsMatching(w.slack, ENGINE_ERROR)).toHaveLength(0);
    w.advance(10);
    await alertRunFailure(w.deps, new Error("database timeout"));
    expect(alertsMatching(w.slack, RUN_TWICE)).toHaveLength(1);
  });
});

describe.each(drivers)("daily digest (%s)", (_name, makeDb) => {
  it("posts once a day after the digest hour", async () => {
    const w = await setup(makeDb, { hour: 9, timeZone: "Asia/Kolkata" });
    w.clock.now = new Date("2026-10-29T03:00:00Z");
    await tick(w.deps);
    expect(alertsMatching(w.slack, DIGEST)).toHaveLength(0);

    w.clock.now = new Date("2026-10-29T03:40:00Z");
    await tick(w.deps);
    expect(alertsMatching(w.slack, DIGEST)).toHaveLength(1);

    w.clock.now = new Date("2026-10-29T12:00:00Z");
    await tick(w.deps);
    expect(alertsMatching(w.slack, DIGEST)).toHaveLength(1);

    w.clock.now = new Date("2026-10-30T04:00:00Z");
    await tick(w.deps);
    expect(alertsMatching(w.slack, DIGEST)).toHaveLength(2);
  });

  it("counts what was sent, what waits, and the leads", async () => {
    const w = await setup(makeDb, { hour: 9, timeZone: "UTC" });
    await tick(w.deps, { forceSync: true });
    w.advance(13);
    await tick(w.deps, { forceSync: true });
    const [draftPost] = w.slack
      .posts()
      .filter((m) => m.text.includes("Invite with a note"));
    w.slack.react(draftPost?.ts ?? "", "white_check_mark", ALEX);
    w.advance(13);
    await tick(w.deps, { forceSync: true });
    w.advance(13);
    await tick(w.deps, { forceSync: true });
    const lane = w.deps.review;
    if (!lane) {
      throw new Error("no lane");
    }
    const text = await buildDigest(w.deps, lane);
    expect(text).toContain("Sent: Alex Kim 1 invite");
    expect(text).toContain("Accepted: 0 · replies: 0");
    expect(text).toContain("Pipeline: LinkedIn 1 invited");
    expect(text).toContain("Leads: 1 imported, 0 with research notes");
    expect(text).toContain("live");
  });
});
