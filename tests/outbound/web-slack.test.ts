import { describe, expect, it } from "vitest";
import { webSlack } from "#engine/outbound/channels/slack.js";

const fakeFetch = (answers: Record<string, unknown>) => {
  const calls: {
    body: Record<string, unknown>;
    method: string;
    auth: string;
  }[] = [];
  const doFetch = ((url: string, init: RequestInit) => {
    const method = url.split("/").at(-1) ?? "";
    const headers = init.headers as Record<string, string>;
    expect(headers["content-type"]).toContain(
      "application/x-www-form-urlencoded"
    );
    calls.push({
      auth: String(headers.authorization),
      body: Object.fromEntries(new URLSearchParams(String(init.body))),
      method,
    });
    return Promise.resolve(
      Response.json(answers[method] ?? { error: "unknown", ok: false })
    );
  }) as unknown as typeof fetch;
  return { calls, doFetch };
};

describe("Slack on the Web API (the review bot bot)", () => {
  it("posts without unfurling, replies in threads, edits, and reads a thread oldest first", async () => {
    const { calls, doFetch } = fakeFetch({
      "chat.postMessage": { ok: true, ts: "10.1" },
      "chat.update": { ok: true },
      "conversations.replies": {
        messages: [
          {
            reactions: [{ name: "white_check_mark", users: ["USAM"] }],
            text: "b",
            ts: "11.0",
            user: "USAM",
          },
          { text: "a", ts: "10.1", user: "UBOT" },
        ],
        ok: true,
      },
    });
    const slack = webSlack("xoxb-test", doFetch);
    expect(await slack.post("COUT", "draft", "9.9")).toBe("10.1");
    await slack.update("COUT", "10.1", "edited");
    const thread = await slack.thread("COUT", "10.1");
    expect(thread.map((m) => m.ts)).toEqual(["10.1", "11.0"]);
    expect(thread[1]?.reactions).toEqual([
      { name: "white_check_mark", users: ["USAM"] },
    ]);
    expect(calls[0]).toEqual({
      auth: "Bearer xoxb-test",
      body: {
        channel: "COUT",
        text: "draft",
        thread_ts: "9.9",
        unfurl_links: "false",
        unfurl_media: "false",
      },
      method: "chat.postMessage",
    });
    expect(calls[1]?.body).toEqual({
      channel: "COUT",
      text: "edited",
      ts: "10.1",
    });
    expect(calls[2]).toMatchObject({
      body: { channel: "COUT", limit: "200", ts: "10.1" },
      method: "conversations.replies",
    });
  });

  it("throws Slack's error when ok is false", async () => {
    const { doFetch } = fakeFetch({
      "chat.postMessage": { error: "not_in_channel", ok: false },
    });
    await expect(
      webSlack("xoxb-test", doFetch).post("COUT", "x")
    ).rejects.toThrow("not_in_channel");
  });
});
