import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { capsFor, usageToday } from "#engine/outbound/caps.js";
import { classifyError } from "#engine/outbound/channels/errors.js";
import {
  enrollmentTable,
  getSender,
  personTable,
  recordEvent,
  senderTable,
} from "#engine/outbound/db.js";
import { executeDue } from "#engine/outbound/engine/execute.js";
import { stopPerson } from "#engine/outbound/engine/stop.js";
import { syncAll } from "#engine/outbound/engine/sync.js";
import { tick } from "#engine/outbound/engine/tick.js";
import { enroll } from "#engine/outbound/enroll.js";
import { importCsv } from "#engine/outbound/importer.js";
import { approve } from "#engine/outbound/review.js";
import { inSeries, lastLocalDays } from "#engine/outbound/time.js";
import type { AgentDb } from "#lib/grants/config.js";
import {
  addEmailSender,
  addLinkedInSender,
  addXSender,
  closeServer,
  csvFile,
  drivers,
  enrollmentState,
  exec,
  person,
  REVIEWED,
  repeat,
  sender,
  touches,
  type World,
  world,
} from "./helpers.js";

afterAll(closeServer);

const UNIQUE_VIOLATION = /duplicate key|unique/i;

/** One person resolved on LinkedIn with an approved invite, ready to send. */
const readyInvite = async (w: World) => {
  await addLinkedInSender(w.db);
  await importCsv(w.db, csvFile([person(1)]), w.clock.now);
  w.linkedin.profiles.set("person-1", {
    networkDistance: "THIRD_DEGREE",
    providerId: "ACo1",
  });
  await enroll(w.db, { limit: 5, sender: await sender(w) }, w.clock.now);
  await tick(w.deps);
  w.advance(5);
  await tick(w.deps);
  await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
};

describe("error classification", () => {
  it("treats a 5xx that mentions a limit as unknown, never as 'not sent'", () => {
    expect(
      classifyError(
        Object.assign(new Error("upstream rate limit exceeded"), {
          status: 503,
        })
      ).kind
    ).toBe("unknown");
    expect(
      classifyError(Object.assign(new Error("x"), { status: 429 })).kind
    ).toBe("limit");
    expect(
      classifyError(
        Object.assign(new Error("weekly limit reached"), { status: 422 })
      ).kind
    ).toBe("limit");
    expect(
      classifyError(Object.assign(new Error("bad request"), { status: 400 }))
        .kind
    ).toBe("failed");
    expect(classifyError(new Error("socket hang up")).kind).toBe("unknown");
  });
});

describe("local days", () => {
  it("lists seven distinct local days across a DST change", () => {
    const days = lastLocalDays(
      new Date("2026-03-09T05:30:00Z"),
      "America/New_York",
      7
    );
    expect(days).toEqual([
      "2026-03-09",
      "2026-03-08",
      "2026-03-07",
      "2026-03-06",
      "2026-03-05",
      "2026-03-04",
      "2026-03-03",
    ]);
  });
});

describe.each(drivers)(
  "safety (%s)",
  (_name, makeDb: () => Promise<AgentDb>) => {
    describe("caps and time", () => {
      it("counts a send whose outcome is unknown against the cap", async () => {
        const w = await world(makeDb);
        await readyInvite(w);
        w.linkedin.fail.invite = new Error("socket hang up");
        await tick(w.deps);
        expect(
          await usageToday(w.db, await sender(w), "invites", w.clock.now)
        ).toBe(1);
      });

      it("turns ramp weeks over at the sender's local midnight", async () => {
        const w = await world(makeDb);
        await w.db.insert(senderTable).values({
          accountId: "acc_la",
          channel: "linkedin",
          config: {},
          createdAt: new Date("2026-10-28T00:00:00Z"),
          enabled: true,
          id: "la",
          owner: "X",
          premium: false,
          rampStart: "2026-10-28",
          timezone: "America/Los_Angeles",
        });
        const la = await getSender(w.db, "la");
        if (!la) {
          throw new Error("no sender");
        }
        expect(capsFor(la, new Date("2026-11-04T00:30:00Z")).invites).toBe(5);
        expect(capsFor(la, new Date("2026-11-04T09:00:00Z")).invites).toBe(10);
      });

      it("refuses a second sender row for the same LinkedIn account", async () => {
        const w = await world(makeDb);
        await addLinkedInSender(w.db, "one");
        const error = await addLinkedInSender(w.db, "two").catch(
          (e: unknown) => e
        );
        const text = String(
          (error as { cause?: Error } | undefined)?.cause?.message ?? error
        );
        expect(text).toMatch(UNIQUE_VIOLATION);
      });
    });

    describe("approval and review gates", () => {
      it("sends no approved template text once the templates go back to draft", async () => {
        const w = await world(makeDb, {
          templates: { ...REVIEWED, invite_note: "Hi {{first_name}}" },
        });
        await readyInvite(w);
        w.deps.templates = { ...w.deps.templates, reviewed: false };
        const r = await tick(w.deps);
        expect(w.linkedin.ops("invite")).toHaveLength(0);
        expect(r.exec.held).toContain(
          "template text waits until templates/messages.json is reviewed"
        );
      });

      it("sends nothing while a sync step is failing", async () => {
        const w = await world(makeDb);
        await readyInvite(w);
        w.advance(61);
        w.linkedin.listRecentChats = () =>
          Promise.reject(new Error("Unipile down"));
        await exec(
          w.db,
          `UPDATE outbound_enrollment SET state = 'invited', invited_at = '${w.clock.now.toISOString()}' WHERE id = 1`
        );
        await importCsv(w.db, csvFile([person(2)]), w.clock.now);
        w.linkedin.profiles.set("person-2", {
          networkDistance: "THIRD_DEGREE",
          providerId: "ACo2",
        });
        const r = await tick(w.deps, { forceSync: true });
        expect(r.sync.errors.length).toBeGreaterThan(0);
        expect(r.exec.held).toContain("sync failed this tick for alex");
        expect(w.linkedin.ops("invite")).toHaveLength(0);
      });

      it("holds only the sender whose sync fails, and people that sender is talking to", async () => {
        const w = await world(makeDb);
        await readyInvite(w);
        await addLinkedInSender(w.db, "jo", {}, { account: "acc_y" });
        await importCsv(w.db, csvFile([person(2)]), w.clock.now);
        const [other] = await w.db
          .select()
          .from(personTable)
          .where(eq(personTable.linkedinSlug, "person-2"));
        const enrollment = {
          channel: "linkedin" as const,
          createdAt: w.clock.now,
          state: "dm1_sent" as const,
          updatedAt: w.clock.now,
        };
        await w.db.insert(enrollmentTable).values({
          ...enrollment,
          personId: other?.id ?? 0,
          senderId: "jo",
        });
        const report = await executeDue(w.deps, { unread: ["jo"] });
        expect(report.held).toContain("sync failed this tick for jo");
        expect(w.linkedin.ops("invite")).toHaveLength(1);

        const w2 = await world(makeDb);
        await readyInvite(w2);
        await addXSender(w2.db, "sam-x");
        await w2.db.insert(enrollmentTable).values({
          ...enrollment,
          channel: "x",
          personId: 1,
          senderId: "sam-x",
        });
        await executeDue(w2.deps, { unread: ["sam-x"] });
        expect(w2.linkedin.ops("invite")).toHaveLength(0);
      });

      it("goes on from the chat it stopped at after a 429, and waits longer each time", async () => {
        const w = await world(makeDb);
        await addLinkedInSender(w.db);
        await importCsv(w.db, csvFile([person(1), person(2)]), w.clock.now);
        const people = await w.db.select().from(personTable);
        await inSeries(people, async (p) => {
          await w.db
            .update(personTable)
            .set({ providerId: `ACo${p.id}` })
            .where(eq(personTable.id, p.id));
          await w.db.insert(enrollmentTable).values({
            channel: "linkedin",
            createdAt: w.clock.now,
            personId: p.id,
            senderId: "alex",
            state: "dm1_sent",
            updatedAt: w.clock.now,
          });
        });
        w.advance(5);
        const at = (minutes: number) =>
          new Date(w.clock.now.getTime() + minutes * 60_000);
        w.linkedin.theyWrite("ACo1", "first", at(0));
        w.linkedin.theyWrite("ACo2", "second", at(0));
        w.linkedin.theyWrite("ACo2", "and more", at(1));
        w.linkedin.listRecentChats = () =>
          Promise.resolve(
            ["ACo2", "ACo1"].map((providerId, i) => ({
              chatId: `chat_${providerId}`,
              lastMessageAt: at(1 - i).toISOString(),
              providerId,
            }))
          );
        const chats = await w.linkedin.listRecentChats();
        w.linkedin.listRecentChats = () => Promise.resolve(chats);
        const read = w.linkedin.listMessages;
        const reads: string[] = [];
        const refused = new Set(["chat_ACo2"]);
        w.linkedin.listMessages = (a, chatId) => {
          reads.push(chatId);
          return refused.has(chatId)
            ? Promise.reject(new Error("The app answered 429."))
            : read(a, chatId);
        };

        const first = await syncAll(w.deps);
        expect(reads).toEqual(["chat_ACo1", "chat_ACo2"]);
        expect(first.failed).toEqual(["alex"]);
        expect(first.replies).toBe(1);

        w.advance(5);
        const waiting = await syncAll(w.deps);
        expect(reads).toHaveLength(2);
        expect(waiting.failed).toEqual(["alex"]);

        w.advance(11);
        await syncAll(w.deps);
        expect(reads.slice(2)).toEqual(["chat_ACo2"]);
        w.advance(20);
        await syncAll(w.deps);
        expect(reads).toHaveLength(3);

        refused.clear();
        w.advance(11);
        const done = await syncAll(w.deps);
        expect(reads.slice(3)).toEqual(["chat_ACo2"]);
        expect(done.failed).toEqual([]);
        expect(done.replies).toBe(1);
      });

      it("lists every due write in a dry run and still does the reads", async () => {
        const w = await world(makeDb, { live: false });
        await addLinkedInSender(w.db);
        await importCsv(
          w.db,
          csvFile([person(1), person(2), person(3)]),
          w.clock.now
        );
        for (const i of [1, 2, 3]) {
          w.linkedin.profiles.set(`person-${i}`, {
            networkDistance: "THIRD_DEGREE",
            providerId: `ACo${i}`,
          });
        }
        await enroll(w.db, { limit: 5, sender: await sender(w) }, w.clock.now);
        await repeat(4, async () => {
          await tick(w.deps);
          w.advance(5);
        });
        await approve(w.db, w.deps.templates, { kind: "invite" }, w.clock.now);
        const r = await tick(w.deps);
        expect(
          r.exec.dryRun.filter((l) => l.includes(" invite "))
        ).toHaveLength(3);
        expect(w.linkedin.ops("invite")).toHaveLength(0);
      });
    });

    describe("stops", () => {
      it("stops Instantly even while the email sender is paused, and retries a failed stop", async () => {
        const w = await world(makeDb);
        await addEmailSender(w.db);
        await importCsv(w.db, csvFile([person(1)]), w.clock.now);
        await enroll(
          w.db,
          { limit: 5, sender: await sender(w, "sam-email") },
          w.clock.now
        );
        await exec(w.db, "UPDATE outbound_enrollment SET state = 'enrolled'");
        await exec(
          w.db,
          "UPDATE outbound_sender SET paused_until = '2099-01-01T00:00:00Z'"
        );
        await stopPerson(w.deps, 1, "manual");

        let calls = 0;
        w.email.blockEmail = (email) => {
          calls += 1;
          if (calls === 1) {
            return Promise.reject(
              Object.assign(new Error("Too many requests"), { status: 429 })
            );
          }
          w.email.blocked.push(email);
          return Promise.resolve({});
        };
        await tick(w.deps);
        expect(calls).toBe(1);
        expect((await touches(w.db, "email_stop"))[0]?.state).toBe("approved");
        w.advance(16);
        await tick(w.deps);
        expect(w.email.blocked).toEqual(["p1@company1.com"]);
        expect((await touches(w.db, "email_stop"))[0]?.state).toBe("sent");
      });

      it("applies a reply that was stored before a crash", async () => {
        const w = await world(makeDb);
        await readyInvite(w);
        await recordEvent(w.db, {
          at: w.clock.now,
          dedupeKey: "li-msg:x",
          personId: 1,
          source: "unipile",
          type: "message.reply",
        });
        await syncAll(w.deps);
        expect(await enrollmentState(w.db, 1)).toBe("replied");
        await tick(w.deps);
        expect(w.linkedin.ops("invite")).toHaveLength(0);
      });

      it("marks a claim abandoned by a crashed process as unknown, never resends it", async () => {
        const w = await world(makeDb);
        await readyInvite(w);
        const [invite] = await touches(w.db, "invite");
        await exec(
          w.db,
          `UPDATE outbound_touch SET state = 'claimed', claimed_at = '${w.clock.now.toISOString()}' WHERE id = ${invite?.id}`
        );
        w.advance(11);
        await tick(w.deps);
        expect((await touches(w.db, "invite"))[0]?.state).toBe("unknown");
        expect(w.linkedin.ops("invite")).toHaveLength(0);
      });

      it("finds an unknown invite that was accepted before sync looked", async () => {
        const w = await world(makeDb);
        await readyInvite(w);
        w.linkedin.fail.invite = new Error("socket hang up");
        await tick(w.deps);
        w.linkedin.pending.clear();
        w.linkedin.profiles.set("person-1", {
          networkDistance: "FIRST_DEGREE",
          providerId: "ACo1",
        });
        w.advance(61);
        await tick(w.deps, { forceSync: true });
        expect((await touches(w.db, "invite"))[0]?.state).toBe("sent");
        expect(await enrollmentState(w.db, 1)).toBe("connected");
      });

      it("sends an unknown invite once more when LinkedIn shows no trace of it, after one profile read", async () => {
        const w = await world(makeDb);
        await readyInvite(w);
        w.linkedin.fail.invite = new Error("fetch failed");
        await tick(w.deps);
        expect((await touches(w.db, "invite"))[0]?.state).toBe("unknown");
        const readsBefore = w.linkedin.ops("getProfile").length;

        w.advance(61);
        await tick(w.deps, { forceSync: true });
        const [retried] = await touches(w.db, "invite");
        expect(w.linkedin.ops("getProfile").length - readsBefore).toBe(1);
        expect(["approved", "sent"]).toContain(retried?.state);

        await repeat(5, async () => {
          w.advance(15);
          await tick(w.deps, { forceSync: true });
        });
        expect(w.linkedin.ops("invite")).toHaveLength(2);
        expect((await touches(w.db, "invite"))[0]?.state).toBe("sent");
        expect(await enrollmentState(w.db, 1)).toBe("invited");
        expect(w.linkedin.ops("getProfile").length - readsBefore).toBe(1);
      });

      it("closes an invite that never reached LinkedIn twice, and stops reading its profile", async () => {
        const w = await world(makeDb);
        await readyInvite(w);
        w.linkedin.fail.invite = new Error("fetch failed");
        await tick(w.deps);
        // Armed again: the retry fails the same way (the fake clears it once an invite is tried).
        w.linkedin.fail.invite = new Error("fetch failed");
        const later = () =>
          repeat(4, async () => {
            w.advance(15);
            await tick(w.deps, { forceSync: true });
          });
        await later();
        expect(w.linkedin.ops("invite")).toHaveLength(2);
        expect((await touches(w.db, "invite"))[0]?.state).toBe("failed");
        expect(await enrollmentState(w.db, 1)).toBe("failed");

        const readsAfterClose = w.linkedin.ops("getProfile").length;
        await later();
        expect(w.linkedin.ops("invite")).toHaveLength(2);
        expect(w.linkedin.ops("getProfile")).toHaveLength(readsAfterClose);
      });

      it("uses the existing-connection DM for someone already connected", async () => {
        const w = await world(makeDb);
        w.deps.templates = {
          ...w.deps.templates,
          dm1_existing: "Hi {{first_name}}, hope you are well.",
        };
        await addLinkedInSender(w.db);
        await importCsv(w.db, csvFile([person(1)]), w.clock.now);
        w.linkedin.profiles.set("person-1", {
          networkDistance: "FIRST_DEGREE",
          providerId: "ACo1",
        });
        await enroll(w.db, { limit: 5, sender: await sender(w) }, w.clock.now);
        await tick(w.deps);
        w.advance(5);
        await tick(w.deps);
        expect((await touches(w.db, "dm1"))[0]?.body).toBe(
          "hi person, hope you are well."
        );
        expect(await touches(w.db, "invite")).toHaveLength(0);
      });
    });
  }
);
