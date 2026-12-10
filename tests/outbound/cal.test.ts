import { describe, expect, it } from "vitest";
import { calBooking, calChannel } from "#engine/outbound/channels/cal.js";
import type { CorsairCall } from "#engine/outbound/channels/calls.js";
import type { AskClaude } from "#engine/outbound/claude.js";
import {
  claudeDrafter,
  type DraftInput,
  type FreeTimes,
} from "#engine/outbound/copy/draft.js";
import type { PersonRow, SenderRow } from "#engine/outbound/db.js";

/** A booking as Cal's api v2 returns it, with the fields the engine leaves out. */
const raw = (extra: Record<string, unknown> = {}) => ({
  attendees: [
    {
      absent: false,
      email: "Nia@Example.com",
      name: " Nia ",
      phoneNumber: "+15550100",
      timeZone: "America/New_York",
    },
  ],
  bookingFieldsResponses: { notes: "private note" },
  createdAt: "2026-12-02T23:22:01.000Z",
  duration: 15,
  end: "2026-12-04T20:15:00.000Z",
  eventType: { id: 1, slug: "15min" },
  guests: [],
  hosts: [
    {
      email: "sam@acme.com",
      id: 77,
      name: "Sam Lee",
      username: "sam-lee",
    },
  ],
  location: "https://meet.example/secret",
  start: "2026-12-04T20:00:00.000Z",
  status: "accepted",
  uid: "u1",
  ...extra,
});

const mcp = (answer: (call: CorsairCall) => unknown) => {
  const calls: CorsairCall[] = [];
  return {
    calls,
    channel: calChannel({
      read: (call) => {
        calls.push(call);
        try {
          return Promise.resolve(answer(call));
        } catch (error) {
          return Promise.reject(error);
        }
      },
      write: () => Promise.reject(new Error("nothing is written to Cal")),
    }),
  };
};

describe("reading Cal.com", () => {
  it("keeps what the engine uses of a booking, and nothing the guest wrote", () => {
    expect(calBooking(raw())).toEqual({
      attendees: [{ email: "nia@example.com", name: "Nia" }],
      bookedAt: "2026-12-02T23:22:01.000Z",
      end: "2026-12-04T20:15:00.000Z",
      eventType: "15min",
      hostEmails: ["sam@acme.com"],
      hostUsername: "sam-lee",
      start: "2026-12-04T20:00:00.000Z",
      status: "accepted",
      uid: "u1",
    });
    expect(
      calBooking(
        raw({
          cancelledByEmail: "sam@acme.com",
          rescheduledFromUid: "u0",
          rescheduledToUid: "u2",
          status: "cancelled",
        })
      )
    ).toMatchObject({ changedBy: "host", movedFrom: "u0", movedTo: "u2" });
    expect(
      calBooking(raw({ rescheduledByEmail: "nia@example.com" }))
    ).toMatchObject({ changedBy: "guest" });
    for (const missing of [{ uid: "" }, { start: "soon" }, { status: null }]) {
      expect(calBooking(raw(missing))).toBeUndefined();
    }
    expect(calBooking(undefined)).toBeUndefined();
  });

  it("reads every page of what was booked or changed, once each, on the right connection", async () => {
    const { calls, channel } = mcp(({ args }) => {
      const { skip } = args as { skip: number };
      const changed = "afterUpdatedAt" in (args as object);
      return {
        data: changed
          ? [raw(), raw({ createdAt: "2026-12-01T00:00:00.000Z", uid: "u0" })]
          : [raw({ uid: `p${skip}` }), { uid: "half" }],
        pagination: { hasNextPage: !changed && skip === 0 },
      };
    });
    const found = await channel.changedBookings("2026-12-01", "Account 2");
    expect(found.map((b) => b.uid)).toEqual(["u0", "p0", "p50", "u1"]);
    expect(calls).toHaveLength(3);
    for (const c of calls) {
      expect(c.operation).toBe("cal.api.bookings.list");
      expect(c.options).toEqual({ as: "Account 2" });
    }
    const broken = mcp(() => ({ status: "error" }));
    await expect(broken.channel.changedBookings("x")).rejects.toThrow(
      "Cal sent no list of bookings"
    );
  });

  it("reads one booking, alone or in a series, and says when it is gone", async () => {
    expect(
      (await mcp(() => ({ data: raw() })).channel.booking("u1"))?.uid
    ).toBe("u1");
    const series = mcp(() => ({ data: [raw({ uid: "u0" }), raw()] }));
    expect((await series.channel.booking("u1"))?.uid).toBe("u1");
    const gone = mcp(() => {
      throw new Error("The app answered 404.");
    });
    expect(await gone.channel.booking("u1")).toBeUndefined();
    const down = mcp(() => {
      throw new Error("The app answered 500.");
    });
    await expect(down.channel.booking("u1")).rejects.toThrow("500");
  });

  it("reads free times of a link as UTC", async () => {
    const { calls, channel } = mcp(() => ({
      data: {
        "2026-12-07": [{ start: "2026-12-07T15:00:00.000-05:00" }, {}],
        "2026-12-08": [{ start: "2026-12-07T14:00:00.000Z" }],
      },
    }));
    expect(
      await channel.freeTimes(
        { event: "15min", username: "sam-lee" },
        new Date("2026-12-07T00:00:00Z"),
        new Date("2026-12-09T00:00:00Z")
      )
    ).toEqual(["2026-12-07T14:00:00.000Z", "2026-12-07T20:00:00.000Z"]);
    expect(calls[0]).toMatchObject({
      args: {
        end: "2026-12-09T00:00:00.000Z",
        eventTypeSlug: "15min",
        start: "2026-12-07T00:00:00.000Z",
        timeZone: "UTC",
        username: "sam-lee",
      },
      operation: "cal.api.slots.list",
    });
    expect(calls[0]?.options).toBeUndefined();
    await expect(
      mcp(() => ({})).channel.freeTimes(
        { event: "15min", username: "sam-lee" },
        new Date(0),
        new Date(1)
      )
    ).rejects.toThrow("Cal sent no free times");
  });
});

const SENDER = {
  config: {},
  id: "alex",
  owner: "Alex Kim",
  premium: true,
} as unknown as SenderRow;

const LEAD = {
  data: { segment: "founders" },
  firstName: "Nia",
  fullName: "Nia Example",
} as unknown as PersonRow;

const FREE: FreeTimes = {
  host: "Sam Lee",
  link: "cal.com/sam-lee/15min",
  times: [
    { at: "2026-12-07T20:00:00.000Z", day: "Mon, Dec 7", time: "3:00 PM" },
    { at: "2026-12-07T20:30:00.000Z", day: "Mon, Dec 7", time: "3:30 PM" },
    { at: "2026-12-08T14:00:00.000Z", day: "Tue, Dec 8", time: "9:00 AM" },
  ],
  zone: "New York",
};

const input = (extra: Partial<DraftInput>): DraftInput => ({
  company: undefined,
  kind: "reply",
  person: LEAD,
  sender: SENDER,
  thread: [{ fromThem: true, text: "sure, when works?" }],
  ...extra,
});

const asking = (answers: Record<string, unknown>[]) => {
  const prompts: string[] = [];
  const ask = ((req: {
    prompt: string;
    schema: { parse: (v: unknown) => unknown };
  }) => {
    prompts.push(req.prompt);
    return Promise.resolve(
      req.schema.parse({
        basis: "b",
        reading: { move: "m", said: "s", who: "w" },
        skip: false,
        ...answers.shift(),
      })
    );
  }) as unknown as AskClaude;
  return { drafter: claudeDrafter(ask), prompts };
};

describe("drafts that know about calls", () => {
  const call = {
    host: "Sam Lee",
    state: "booked" as const,
    when: "Fri, Dec 4 at 3:00 PM New York time",
  };

  it("tells the drafter of a booked call, and refuses a booking link", async () => {
    const { drafter, prompts } = asking([
      { message: "great, grab a slot: cal.com/sam-lee/15min" },
      { message: "see you friday" },
    ]);
    const draft = await drafter.draft(input({ call, free: FREE }));
    expect(draft.body).toBe("see you friday");
    expect(prompts[0]).toContain(
      "CALL BOOKED: They booked a call with Sam Lee for Fri, Dec 4 at 3:00 PM New York time."
    );
    expect(prompts[0]).not.toContain("FREE TIMES for");
    expect(prompts[1]).toContain("they already have a call booked");
  });

  it("says when it is over, cancelled or a colleague's, and names the sender as themselves", async () => {
    const said = async (c: Partial<typeof call> & Record<string, unknown>) => {
      const { drafter, prompts } = asking([{ message: "ok" }]);
      await drafter.draft(
        input({ call: { ...call, ...c } as DraftInput["call"] })
      );
      return prompts[0];
    };
    expect(await said({ state: "past" })).toContain(
      "You don't know whether it happened"
    );
    expect(await said({ state: "cancelled" })).toContain("CALL CANCELLED:");
    expect(await said({ colleague: true })).toContain(
      "Someone else at their company booked"
    );
    expect(await said({ host: "Alex Kim" })).toContain(
      "a call with the sender for"
    );
  });

  it("names only times that are free, and keeps which ones it named", async () => {
    const { drafter, prompts } = asking([
      { message: "tue 10am?", times: ["Tue, Dec 8, 10:00 AM"] },
      { message: "tue 9am new york time?", times: ["Tue, Dec 8, 9:00 AM"] },
    ]);
    expect(await drafter.draft(input({ free: FREE }))).toMatchObject({
      body: "tue 9am new york time?",
      times: ["2026-12-08T14:00:00.000Z"],
    });
    expect(prompts[0]).toContain(
      "- Mon, Dec 7: 3:00 PM, 3:30 PM\n- Tue, Dec 8: 9:00 AM"
    );
    expect(prompts[1]).toContain("a time that isn't one of FREE TIMES");
    const none = asking([{ message: "what are you building?", times: [] }]);
    expect(await none.drafter.draft(input({ free: FREE }))).not.toHaveProperty(
      "times"
    );
  });

  it("tells the reviser of a call too", async () => {
    const prompts: string[] = [];
    const ask = ((req: { prompt: string }) => {
      prompts.push(req.prompt);
      return Promise.resolve({
        basis: "b",
        message: "see you friday",
        mode: "instruction",
      });
    }) as unknown as AskClaude;
    await claudeDrafter(ask).revise?.({
      call,
      current: "hi",
      kind: "reply",
      lead: "Nia Example",
      note: "shorter",
      sender: SENDER,
    });
    expect(prompts[0]).toContain("CALL BOOKED:");
  });
});
