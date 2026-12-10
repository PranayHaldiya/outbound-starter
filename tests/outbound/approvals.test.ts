import { afterAll, describe, expect, it } from "vitest";
import { planTouches } from "#engine/outbound/engine/plan.js";
import { tick } from "#engine/outbound/engine/tick.js";
import { enroll } from "#engine/outbound/enroll.js";
import { importCsv } from "#engine/outbound/importer.js";
import { approve } from "#engine/outbound/review.js";
import type { AgentDb, NewGrant } from "#lib/grants/config.js";
import {
  ACCOUNT,
  addEmailSender,
  addLinkedInSender,
  closeServer,
  csvFile,
  drivers,
  exec,
  person,
  repeat,
  sender,
  touches,
  type World,
  world,
} from "./helpers.js";

afterAll(closeServer);

const INVITE = "unipile.api.relationRequests.create";

const inviteGrant = (overrides: Partial<NewGrant> = {}): NewGrant => ({
  actions: [INVITE],
  approvedBy: "slack:T1:U1",
  expiresAt: new Date("2026-11-04T00:00:00Z"),
  maxUses: 5,
  title: "Invite this week's leads",
  where: { account_id: ACCOUNT },
  ...overrides,
});

/** People resolved on LinkedIn, each with an invite planned and not approved. */
const plannedInvites = async (
  makeDb: () => Promise<AgentDb>,
  opts: { count?: number; live?: boolean; reviewed?: boolean } = {}
): Promise<World> => {
  const w = await world(makeDb, { live: opts.live ?? true });
  if (opts.reviewed === false) {
    w.deps.templates = {
      ...w.deps.templates,
      invite_note: "Hi {{first_name}}, good to connect.",
      reviewed: false,
    };
  }
  await addLinkedInSender(w.db);
  const rows = Array.from({ length: opts.count ?? 1 }, (_, i) => person(i + 1));
  await importCsv(w.db, csvFile(rows), w.clock.now);
  await enroll(w.db, { limit: 10, sender: await sender(w) }, w.clock.now);
  await exec(w.db, "UPDATE outbound_person SET provider_id = 'ACo' || id");
  await exec(w.db, "UPDATE outbound_enrollment SET state = 'resolved'");
  await planTouches(w.deps);
  return w;
};

const usesOf = async (w: World, id: string) =>
  (await w.store.active(w.clock.now)).find((g) => g.id === id)?.uses;

const settle = (w: World, ticks: number) =>
  repeat(ticks, async () => {
    await tick(w.deps);
    w.advance(13);
  });

describe.each(drivers)("standing approvals (%s)", (_name, makeDb) => {
  it("sends a planned invite a standing approval covers, taking exactly one use", async () => {
    const w = await plannedInvites(makeDb);
    const grant = await w.store.add(inviteGrant());
    await settle(w, 4);
    expect(w.linkedin.ops("invite")).toHaveLength(1);
    expect(await usesOf(w, grant.id)).toBe(1);
    const [invite] = await touches(w.db, "invite");
    expect(invite).toMatchObject({
      approvedBy: `grant:${grant.id}`,
      state: "sent",
    });
    const audit = (await w.store.recentAudit(20)).filter(
      (a) => a.action === INVITE
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      decision: "ran",
      effect: "public",
      grantId: grant.id,
      principal: "outbound-engine",
    });
    expect(audit[0]?.input).toEqual({ account_id: ACCOUNT, user_id: "ACo1" });
  });

  it("takes no second use when a covered send is held and tried again", async () => {
    const w = await plannedInvites(makeDb);
    const grant = await w.store.add(inviteGrant());
    w.linkedin.fail.invite = Object.assign(new Error("Too many requests"), {
      status: 429,
    });
    await tick(w.deps);
    expect((await touches(w.db, "invite"))[0]?.state).toBe("approved");
    expect(await usesOf(w, grant.id)).toBe(1);
    w.advance(25 * 60);
    await tick(w.deps);
    expect(w.linkedin.ops("invite")).toHaveLength(2);
    expect((await touches(w.db, "invite"))[0]?.state).toBe("sent");
    expect(await usesOf(w, grant.id)).toBe(1);
  });

  it("refuses without a grant that covers the exact operation and arguments", async () => {
    const w = await plannedInvites(makeDb);
    await settle(w, 2);
    await w.store.add(
      inviteGrant({ where: { account_id: "acc_someone_else" } })
    );
    await w.store.add(inviteGrant({ actions: ["unipile.api.messages.send"] }));
    await settle(w, 2);
    expect(w.linkedin.ops("invite")).toHaveLength(0);
    expect((await touches(w.db, "invite"))[0]).toMatchObject({
      approvedBy: null,
      state: "planned",
    });
    expect(await w.store.recentAudit(20)).toEqual([]);
  });

  it("covers only as many sends as the grant has uses", async () => {
    const w = await plannedInvites(makeDb, { count: 2 });
    const grant = await w.store.add(inviteGrant({ maxUses: 1 }));
    await settle(w, 4);
    expect(w.linkedin.ops("invite")).toHaveLength(1);
    expect((await touches(w.db, "invite")).map((t) => t.state)).toEqual([
      "sent",
      "planned",
    ]);
    expect(await usesOf(w, grant.id)).toBe(1);
  });

  it("puts a held touch back in review when its grant is revoked", async () => {
    const w = await plannedInvites(makeDb);
    const grant = await w.store.add(inviteGrant());
    w.linkedin.fail.invite = Object.assign(new Error("Too many requests"), {
      status: 429,
    });
    await tick(w.deps);
    await w.store.revoke(grant.id, w.clock.now);
    w.advance(25 * 60);
    await tick(w.deps);
    expect(w.linkedin.ops("invite")).toHaveLength(1);
    expect((await touches(w.db, "invite"))[0]).toMatchObject({
      approvedBy: null,
      state: "planned",
    });
  });

  it("takes no use in a dry run", async () => {
    const w = await plannedInvites(makeDb, { live: false });
    const grant = await w.store.add(inviteGrant());
    const r = await tick(w.deps);
    expect(r.exec.dryRun).toHaveLength(1);
    expect(r.exec.dryRun[0]).toContain("covered by a standing approval");
    expect(await usesOf(w, grant.id)).toBe(0);
    expect(await w.store.recentAudit(20)).toEqual([]);
  });

  it("sends no template text under a grant while the copy is a draft", async () => {
    const w = await plannedInvites(makeDb, { reviewed: false });
    const grant = await w.store.add(inviteGrant());
    await settle(w, 2);
    expect(w.linkedin.ops("invite")).toHaveLength(0);
    expect(await usesOf(w, grant.id)).toBe(0);
  });

  it("audits a send approved one by one with who approved it", async () => {
    const w = await plannedInvites(makeDb);
    await approve(
      w.db,
      w.deps.templates,
      { kind: "invite" },
      w.clock.now,
      "cli:alex"
    );
    await tick(w.deps);
    expect(w.linkedin.ops("invite")).toHaveLength(1);
    const [row] = await w.store.recentAudit(5);
    expect(row).toMatchObject({
      action: INVITE,
      decision: "ran",
      grantId: null,
      reason: "approved one by one by cli:alex",
    });
  });

  it("takes one use for a whole Instantly batch", async () => {
    const w = await world(makeDb);
    await addEmailSender(w.db);
    await importCsv(
      w.db,
      csvFile([1, 2, 3].map((i) => person(i))),
      w.clock.now
    );
    await enroll(
      w.db,
      { limit: 10, sender: await sender(w, "sam-email") },
      w.clock.now
    );
    await tick(w.deps);
    expect(w.email.batches).toHaveLength(0);
    const grant = await w.store.add({
      actions: ["instantly.api.leads.addBulk"],
      approvedBy: "slack:T1:U1",
      expiresAt: new Date("2026-11-04T00:00:00Z"),
      maxUses: 2,
      title: "Add this week's leads to the US East campaign",
      where: { campaign_id: "camp_1" },
    });
    await tick(w.deps);
    expect(w.email.batches.map((b) => b.length)).toEqual([3]);
    expect(await usesOf(w, grant.id)).toBe(1);
  });
});
