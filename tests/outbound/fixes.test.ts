import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import {
  CorsairCallError,
  classifyError,
  providerStatus,
} from "#engine/outbound/channels/errors.js";
import { eventTable, senderTable, touchTable } from "#engine/outbound/db.js";
import { INMAIL_THREAD_CLOSED } from "#engine/outbound/engine/sync.js";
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
  FakeSlack,
  person,
  repeat,
  sender,
  touches,
  type World,
  world,
} from "./helpers.js";

afterAll(closeServer);

const APPROVAL = /asking for approval/;
const HUB_422 =
  "provider_error The app answered 422. Fix: correct the argument that names (get_schema shows each one), or tell the user what the app said.";
const APPROVAL_REQUIRED =
  "permission_required Approval required. Visit https://hub.corsair.dev/approve/abc to approve or deny, then tell the agent to retry this action.";

const setup = async (
  makeDb: () => Promise<AgentDb>,
  lead: { inmail?: boolean } = {}
): Promise<World & { slack: FakeSlack }> => {
  const w = await world(makeDb);
  const slack = new FakeSlack();
  w.deps.review = {
    approvers: new Set(["UALEX"]),
    channel: "COUT",
    slack,
  };
  await addLinkedInSender(w.db);
  await importCsv(
    w.db,
    csvFile([person(1, { tier: "A-just-raised" })]),
    w.clock.now
  );
  w.linkedin.profiles.set("person-1", {
    canSendInmail: lead.inmail ?? false,
    firstName: "Person",
    isOpenProfile: lead.inmail ?? false,
    networkDistance: "THIRD_DEGREE",
    providerId: "ACo1",
  });
  await enroll(w.db, { limit: 5, sender: await sender(w) }, w.clock.now);
  return { ...w, slack };
};

const settle = (w: World, ticks = 2) =>
  repeat(ticks, async () => {
    await tick(w.deps, { forceSync: true });
    w.advance(13);
  });

/** Reads the profile, approves and sends the free InMail. */
const inmailSent = async (w: World) => {
  await settle(w);
  await approve(w.db, w.deps.templates, { kind: "inmail" }, w.clock.now);
  await settle(w, 1);
  expect(await enrollmentState(w.db, 1)).toBe("dm1_sent");
};

/** Reads the profile, approves and sends the invite. */
const inviteSent = async (w: World) => {
  await settle(w);
  await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
  await settle(w, 1);
  expect(await enrollmentState(w.db, 1)).toBe("invited");
};

const followUp = async (w: World, state: "approved" | "unknown") => {
  const [inmail] = await touches(w.db, "inmail");
  await w.db.insert(touchTable).values({
    approvedBy: "test",
    body: "Following up on my note.",
    claimedAt: state === "unknown" ? w.clock.now : null,
    createdAt: w.clock.now,
    dueAt: w.clock.now,
    enrollmentId: inmail?.enrollmentId ?? 0,
    error: state === "unknown" ? HUB_422 : null,
    idemKey: `test-dm2-${state}`,
    kind: "dm2",
    senderId: "alex",
    state,
  });
};

const slackTexts = (slack: FakeSlack) =>
  [...slack.messages.values()].map((m) => m.text);

describe("what a refused call means", () => {
  it("reads the provider's status from Hub's wording, so a refused send is failed, not unknown", () => {
    expect(providerStatus(HUB_422)).toBe(422);
    expect(providerStatus("Unipile 429 api/too_many_requests: slow down")).toBe(
      429
    );
    const refused = new CorsairCallError(
      HUB_422,
      "provider_error",
      providerStatus(HUB_422)
    );
    expect(classifyError(refused).kind).toBe("failed");
  });

  it("tells an approval Corsair asks for apart from a LinkedIn limit", () => {
    const asked = new CorsairCallError(
      APPROVAL_REQUIRED,
      "permission_required"
    );
    expect(classifyError(asked).kind).toBe("approval");
    expect(
      classifyError(new CorsairCallError("slow down", "rate_limited")).kind
    ).toBe("limit");
  });
});

describe.each(drivers)("engine fixes of 11-10 (%s)", (_name, makeDb) => {
  it("closes a follow-up LinkedIn refused in an InMail thread, then sends a connection request", async () => {
    const w = await setup(makeDb, { inmail: true });
    await inmailSent(w);
    await followUp(w, "unknown");

    await settle(w, 1);
    const [dm2] = await touches(w.db, "dm2");
    expect(dm2?.state).toBe("failed");
    expect(dm2?.error).toBe(INMAIL_THREAD_CLOSED);
    expect(await enrollmentState(w.db, 1)).toBe("dm1_sent");

    // The follow-up is due four days after the InMail, as before; now it is an invite.
    w.clock.now = new Date("2026-11-02T12:00:00Z");
    await settle(w, 1);
    const [invite] = await touches(w.db, "invite");
    expect(invite?.state).toBe("planned");
    expect(w.linkedin.ops("sendMessage")).toHaveLength(0);
  });

  it("leaves an unknown follow-up alone when the chat does take messages", async () => {
    const w = await setup(makeDb, { inmail: true });
    await inmailSent(w);
    w.linkedin.restricted.clear();
    await followUp(w, "unknown");
    await settle(w, 1);
    expect((await touches(w.db, "dm2"))[0]?.state).toBe("unknown");
  });

  it("skips a follow-up already queued for an InMail thread instead of sending it", async () => {
    const w = await setup(makeDb, { inmail: true });
    await inmailSent(w);
    await followUp(w, "approved");

    await settle(w, 2);
    const [dm2] = await touches(w.db, "dm2");
    expect(dm2?.state).toBe("skipped");
    expect(w.linkedin.ops("sendMessage")).toHaveLength(0);
    expect(w.linkedin.ops("startChat")).toHaveLength(0);
    expect(await enrollmentState(w.db, 1)).toBe("dm1_sent");
  });

  it("holds a sender for an hour when Corsair asks for approval, says so once, and sends when it is given", async () => {
    const w = await setup(makeDb);
    await settle(w);
    await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
    w.linkedin.fail.invite = new CorsairCallError(
      APPROVAL_REQUIRED,
      "permission_required"
    );
    const asked = w.clock.now.getTime();
    await tick(w.deps, { forceSync: true });

    const [held] = await w.db
      .select()
      .from(senderTable)
      .where(eq(senderTable.id, "alex"));
    expect(held?.pauseReason).toContain("approval");
    expect((held?.pausedUntil?.getTime() ?? 0) - asked).toBe(60 * 60_000);
    expect((await touches(w.db, "invite"))[0]?.state).toBe("approved");
    const limits = await w.db
      .select()
      .from(eventTable)
      .where(eq(eventTable.type, "sender.limit"));
    expect(limits).toHaveLength(0);
    expect(slackTexts(w.slack).filter((t) => APPROVAL.test(t))).toHaveLength(1);
    expect(slackTexts(w.slack).join("\n")).toContain("Alex Kim");
    expect(slackTexts(w.slack).join("\n")).not.toContain("is paused until");

    // Still refused an hour later: held again, but not announced again.
    w.advance(61);
    await tick(w.deps, { forceSync: true });
    expect(slackTexts(w.slack).filter((t) => APPROVAL.test(t))).toHaveLength(1);
    expect(w.linkedin.ops("invite")).toHaveLength(2);

    // The link is back on open: the same invite goes out.
    w.linkedin.fail.invite = undefined;
    w.advance(61);
    await settle(w, 1);
    expect((await touches(w.db, "invite"))[0]?.state).toBe("sent");
    expect(await enrollmentState(w.db, 1)).toBe("invited");
  });

  it("keeps watching an invite LinkedIn still shows pending, one profile read a day", async () => {
    const w = await setup(makeDb);
    await inviteSent(w);
    // The sent-invites list misses it, but the profile still says pending.
    w.linkedin.pending.clear();
    w.linkedin.profiles.set("person-1", {
      inviteStatus: "PENDING",
      networkDistance: "THIRD_DEGREE",
      providerId: "ACo1",
    });
    const before = w.linkedin.ops("getProfile").length;
    w.advance(61);
    await settle(w, 3);
    expect(await enrollmentState(w.db, 1)).toBe("invited");
    expect(w.linkedin.ops("getProfile").length - before).toBe(1);

    // They accept the next day: the engine sees it.
    w.linkedin.profiles.set("person-1", {
      networkDistance: "FIRST_DEGREE",
      providerId: "ACo1",
    });
    w.advance(25 * 60);
    await settle(w, 1);
    expect(await enrollmentState(w.db, 1)).toBe("connected");
  });

  it("goes back to watching an invite that was closed as still pending", async () => {
    const w = await setup(makeDb);
    await inviteSent(w);
    await exec(
      w.db,
      "UPDATE outbound_enrollment SET state = 'invite_gone', stop_reason = 'invite PENDING'"
    );
    w.linkedin.pending.clear();
    w.linkedin.profiles.set("person-1", {
      networkDistance: "FIRST_DEGREE",
      providerId: "ACo1",
    });
    w.advance(61);
    await settle(w, 1);
    expect(await enrollmentState(w.db, 1)).toBe("connected");
  });

  it("still closes an invite that was withdrawn or declined", async () => {
    const w = await setup(makeDb);
    await inviteSent(w);
    w.linkedin.pending.clear();
    w.linkedin.profiles.set("person-1", {
      inviteStatus: "WITHDRAWN",
      networkDistance: "THIRD_DEGREE",
      providerId: "ACo1",
    });
    w.advance(61);
    await settle(w, 1);
    expect(await enrollmentState(w.db, 1)).toBe("invite_gone");
  });
});
