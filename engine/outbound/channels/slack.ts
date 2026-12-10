import type { CorsairCall } from "#engine/outbound/channels/calls.js";
import type { CorsairMcp } from "#engine/outbound/channels/mcp.js";
import type {
  SlackChannel,
  SlackThreadMessage,
} from "#engine/outbound/channels/types.js";

/**
 * Slack through Corsair's Slack plugin, over Corsair MCP: posts and edits through `run_script`, thread
 * reads through `search` with a `script`. Links aren't unfurled, so a draft with a URL stays readable.
 */

type Json = Record<string, unknown>;

const record = (value: unknown): Json =>
  value && typeof value === "object" ? (value as Json) : {};

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

/** The Slack operations the review lane uses. */
export const slackCalls = {
  post: (channel: string, text: string, threadTs?: string): CorsairCall => ({
    args: {
      channel,
      text,
      unfurl_links: false,
      unfurl_media: false,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    },
    operation: "slack.api.messages.post",
  }),
  thread: (channel: string, ts: string): CorsairCall => ({
    args: { channel, limit: 200, ts },
    operation: "slack.api.channels.getReplies",
  }),
  update: (channel: string, ts: string, text: string): CorsairCall => ({
    args: { channel, text, ts },
    operation: "slack.api.messages.update",
  }),
};

const message = (value: unknown): SlackThreadMessage | undefined => {
  const m = record(value);
  const ts = str(m.ts);
  if (!ts) {
    return;
  }
  const reactions = Array.isArray(m.reactions)
    ? m.reactions.map((r) => {
        const reaction = record(r);
        return {
          name: str(reaction.name) ?? "",
          users: Array.isArray(reaction.users)
            ? reaction.users.filter((u): u is string => typeof u === "string")
            : [],
        };
      })
    : [];
  return { reactions, text: str(m.text) ?? "", ts, user: str(m.user) };
};

/**
 * The Slack channel on Corsair MCP.
 *
 * @param mcp - A Corsair MCP client whose link has Slack connected.
 * @returns The channel.
 */
export const corsairSlack = (mcp: CorsairMcp): SlackChannel => ({
  async post(channel, text, threadTs) {
    const result = record(
      await mcp.write(slackCalls.post(channel, text, threadTs))
    );
    const ts = str(result.ts) ?? str(record(result.message).ts);
    if (!ts) {
      throw new Error("Slack accepted the post but returned no ts");
    }
    return ts;
  },

  async thread(channel, ts) {
    const result = record(await mcp.read(slackCalls.thread(channel, ts)));
    const messages = Array.isArray(result.messages) ? result.messages : [];
    return messages
      .map(message)
      .filter((m): m is SlackThreadMessage => m !== undefined)
      .sort((a, b) => Number(a.ts) - Number(b.ts));
  },

  async update(channel, ts, text) {
    await mcp.write(slackCalls.update(channel, ts, text));
  },
});

/** One Slack Web API call with a bot token; Slack answers 200 with `ok: false` on errors. */
const slackApi = async (
  token: string,
  method: string,
  body: Record<string, unknown>,
  doFetch: typeof fetch
): Promise<Json> => {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(body)) {
    if (value !== undefined && value !== null) {
      form.set(key, typeof value === "string" ? value : JSON.stringify(value));
    }
  }
  const response = await doFetch(`https://slack.com/api/${method}`, {
    body: form.toString(),
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/x-www-form-urlencoded; charset=utf-8",
    },
    method: "POST",
    signal: AbortSignal.timeout(30_000),
  });
  const result = record(await response.json());
  if (result.ok !== true) {
    throw new Error(`Slack ${method}: ${str(result.error) ?? response.status}`);
  }
  return result;
};

/**
 * The Slack channel straight on the Web API with the the review bot bot token, so the review lane runs
 * on the internal app: no once-a-minute thread-read limit, and the same bot people already talk to.
 *
 * @param token - The bot token (`xoxb-`), `OUTBOUND_SLACK_BOT_TOKEN`.
 * @param doFetch - For tests.
 * @returns The channel.
 */
export const webSlack = (
  token: string,
  doFetch: typeof fetch = fetch
): SlackChannel => ({
  async post(channel, text, threadTs) {
    const result = await slackApi(
      token,
      "chat.postMessage",
      record(slackCalls.post(channel, text, threadTs).args),
      doFetch
    );
    const ts = str(result.ts);
    if (!ts) {
      throw new Error("Slack accepted the post but returned no ts");
    }
    return ts;
  },

  async thread(channel, ts) {
    const result = await slackApi(
      token,
      "conversations.replies",
      { channel, limit: 200, ts },
      doFetch
    );
    const messages = Array.isArray(result.messages) ? result.messages : [];
    return messages
      .map(message)
      .filter((m): m is SlackThreadMessage => m !== undefined)
      .sort((a, b) => Number(a.ts) - Number(b.ts));
  },

  async update(channel, ts, text) {
    await slackApi(token, "chat.update", { channel, text, ts }, doFetch);
  },
});
