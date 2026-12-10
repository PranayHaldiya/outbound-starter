import { describe, expect, it } from "vitest";
import type { AskClaude } from "#engine/outbound/claude.js";
import { claudeDrafter, DraftDeclined } from "#engine/outbound/copy/draft.js";
import type { SenderRow } from "#engine/outbound/db.js";

const SENDER = {
  config: { voice: "Sam Lee, co-founder and CEO of Corsair" },
  owner: "Sam Lee",
  premium: true,
} as unknown as SenderRow;

const CURRENT = "Hi Laurence,\n\nCorsair gives each person one link.\n\nDev";

const asking = (answers: object[]) => {
  const prompts: { prompt: string; system: string }[] = [];
  const ask = ((req: { prompt: string; system: string }) => {
    prompts.push({ prompt: req.prompt, system: req.system });
    return Promise.resolve(answers.shift());
  }) as unknown as AskClaude;
  return { ask, prompts };
};

const input = (note: string) => ({
  current: CURRENT,
  kind: "inmail" as const,
  lead: "Laurence Coman, COO, AVO",
  note,
  sender: SENDER,
});

describe("revising a draft from a reviewer's reply", () => {
  it("rewrites the draft when the reply is a note, with the brief, the draft and the note in front of Claude", async () => {
    const { ask, prompts } = asking([
      {
        basis: "second paragraph now about a secure layer",
        message:
          "Hi Laurence,\n\nWe add a secure layer over Teams, Outlook and Gmail.\n\nDev",
        mode: "instruction",
      },
    ]);
    const r = await claudeDrafter(ask).revise?.(
      input("don't say what corsair does")
    );
    expect(r).toEqual({
      basis: "second paragraph now about a secure layer",
      body: "Hi Laurence,\n\nWe add a secure layer over Teams, Outlook and Gmail.\n\nDev",
      rewritten: true,
    });
    expect(prompts[0]?.system).toContain("# Revising a draft");
    expect(prompts[0]?.system).toContain("## Never say");
    expect(prompts[0]?.prompt).toContain(CURRENT);
    expect(prompts[0]?.prompt).toContain("don't say what corsair does");
    expect(prompts[0]?.prompt).toContain("at most 800 characters");
  });

  it("has the whole conversation when it rewrites an answer", async () => {
    const { ask, prompts } = asking([
      { basis: "x", message: "sure, it's free to start", mode: "instruction" },
    ]);
    await claudeDrafter(ask).revise?.({
      ...input("answer the price question"),
      kind: "reply",
      thread: [
        { fromThem: false, text: "hey, what are you building?" },
        { fromThem: true, text: "a wearable" },
        { fromThem: true, text: "how much is corsair?" },
      ],
    });
    expect(prompts[0]?.prompt).toContain(
      "SENDER: hey, what are you building?\nTHEM: a wearable\nTHEM: how much is corsair?"
    );
  });

  it("uses a reply that is the whole new message word for word", async () => {
    const note =
      "  Hi Laurence, quick one from Sam at Corsair. Open to a demo?  ";
    const { ask } = asking([
      {
        basis: "the reviewer's own text",
        message: "something Claude changed",
        mode: "replacement",
      },
    ]);
    const r = await claudeDrafter(ask).revise?.(input(note));
    expect(r).toEqual({
      basis: "the reviewer's own text",
      body: note.trim(),
      rewritten: false,
    });
  });

  it("asks once more when the rewrite breaks a rule, then gives up", async () => {
    const long = "x".repeat(900);
    const { ask, prompts } = asking([
      { basis: "b", message: long, mode: "instruction" },
      { basis: "b", message: "Hi Laurence — short now.", mode: "instruction" },
    ]);
    await expect(claudeDrafter(ask).revise?.(input("shorter"))).rejects.toThrow(
      "em dash"
    );
    expect(prompts[1]?.prompt).toContain(
      "rejected because it is 900 characters"
    );
  });
});

describe("Sam's messages in lowercase", () => {
  const as = (id: string) => ({ ...SENDER, id }) as unknown as SenderRow;
  const answer = {
    basis: "b",
    message: "Hey Laurence, Quick one: is AVO on Claude?",
  };

  it("lowercases every draft for Sam, Alex and Jo, and leaves other senders as written", async () => {
    const dev = await claudeDrafter(asking([{ ...answer }]).ask).draft({
      company: undefined,
      kind: "dm1",
      person: { data: {}, fullName: "Laurence Coman" } as never,
      sender: as("sam"),
    });
    expect(dev.body).toBe("hey laurence, quick one: is avo on claude?");

    const alex = await claudeDrafter(asking([{ ...answer }]).ask).draft({
      company: undefined,
      kind: "dm1",
      person: { data: {}, fullName: "Laurence Coman" } as never,
      sender: as("alex"),
    });
    expect(alex.body).toBe("hey laurence, quick one: is avo on claude?");

    const other = await claudeDrafter(asking([{ ...answer }]).ask).draft({
      company: undefined,
      kind: "dm1",
      person: { data: {}, fullName: "Laurence Coman" } as never,
      sender: as("someone"),
    });
    expect(other.body).toBe(answer.message);
  });

  it("lowercases Sam's own replacement text too", async () => {
    const r = await claudeDrafter(
      asking([{ basis: "theirs", message: "", mode: "replacement" }]).ask
    ).revise?.({ ...input("Hi Laurence, Want A Demo?"), sender: as("sam") });
    expect(r?.body).toBe("hi laurence, want a demo?");
  });
});

describe("reading before writing", () => {
  const lead = { data: {}, fullName: "Aisha Malik" } as never;
  const thread = [
    { fromThem: false, text: "are you raising soon?" },
    {
      fromThem: true,
      text: "yes! could you guide on what investors look for at seed?",
    },
  ];

  it("takes the second read's rewrite and says why", async () => {
    const { ask, prompts } = asking([
      {
        basis: "her question",
        message: "Love that! We built Corsair, try acme.com",
        reading: {
          move: "help first",
          said: "asks for fundraising advice",
          who: "founder",
        },
        skip: false,
      },
      {
        message:
          "Say what it does in one line and show real users. What are you building it with?",
        problems: ["pitches when she asked for help"],
        verdict: "rewrite",
      },
    ]);
    const d = await claudeDrafter(ask, "", { review: true }).draft({
      company: undefined,
      kind: "reply",
      person: lead,
      sender: SENDER,
      thread,
    });
    expect(d.body).toBe(
      "Say what it does in one line and show real users. What are you building it with?"
    );
    expect(d.basis).toContain("pitches when she asked for help");
    expect(prompts[1]?.system).toContain("# Second read");
  });

  it("keeps the draft when the second read finds nothing", async () => {
    const { ask } = asking([
      {
        basis: "b",
        message: "Happy to help, what are you building it with?",
        skip: false,
      },
      { message: "x", problems: [], verdict: "send" },
    ]);
    const d = await claudeDrafter(ask, "", { review: true }).draft({
      company: undefined,
      kind: "reply",
      person: lead,
      sender: SENDER,
      thread,
    });
    expect(d.body).toBe("Happy to help, what are you building it with?");
  });

  it("declines a public reply the reading says not to write", async () => {
    const { ask } = asking([
      {
        basis: "post about a roast",
        message: "",
        reading: {
          move: "don't reply, the post isn't about their work",
          said: "n/a",
          who: "founder",
        },
        skip: true,
      },
    ]);
    await expect(
      claudeDrafter(ask).draft({
        company: undefined,
        kind: "x_reply",
        person: lead,
        sender: SENDER,
      })
    ).rejects.toBeInstanceOf(DraftDeclined);
  });
});
