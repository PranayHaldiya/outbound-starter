import { existsSync } from "node:fs";
import { calChannel } from "#engine/outbound/channels/cal.js";
import { instantlyChannel } from "#engine/outbound/channels/instantly.js";
import { type CorsairMcp, corsairMcp } from "#engine/outbound/channels/mcp.js";
import { corsairSlack, webSlack } from "#engine/outbound/channels/slack.js";
import { unipileChannel } from "#engine/outbound/channels/unipile.js";
import { unipileWebhookCheck } from "#engine/outbound/channels/unipile-webhook.js";
import { xChannel } from "#engine/outbound/channels/x.js";
import { xchatReader, xchatSigner } from "#engine/outbound/channels/xchat.js";
import { type AskClaude, claudeAsker } from "#engine/outbound/claude.js";
import {
  claudeCodeAsker,
  claudeCodeResearcher,
} from "#engine/outbound/claude-code.js";
import { claudeDrafter } from "#engine/outbound/copy/draft.js";
import {
  DEFAULT_RULES_FILE,
  learnedRulesReader,
} from "#engine/outbound/copy/learned.js";
import type { Deps, OutboundConfig } from "#engine/outbound/engine/deps.js";
import { claudeSorter } from "#engine/outbound/replies.js";
import {
  claudeResearcher,
  type Researcher,
} from "#engine/outbound/research.js";
import type { ReviewLane } from "#engine/outbound/review/slack.js";
import { loadTemplates } from "#engine/outbound/templates.js";
import { isTimeZone } from "#engine/outbound/time.js";
import {
  CORSAIR_MCP_URL,
  corsairHeaders,
  corsairToken,
} from "#lib/corsair-connection/config.js";
import { agentDb, grantStore } from "#lib/grants/config.js";

/**
 * The engine's switches from the environment.
 *
 * @remarks
 * Dry run unless `OUTBOUND_LIVE=1`. `OUTBOUND_ENABLED=0` stops every write. `OUTBOUND_INSTANTLY_BUDGET`
 * caps lifetime Instantly uploads (default 950, under the Growth plan's 1,000).
 *
 * @returns The config.
 */
export const loadOutboundConfig = (): OutboundConfig => ({
  enabled: process.env.OUTBOUND_ENABLED !== "0",
  instantlyUploadBudget: Number(process.env.OUTBOUND_INSTANTLY_BUDGET ?? 950),
  live: process.env.OUTBOUND_LIVE === "1",
});

/**
 * The agent's Corsair MCP client, with the agent's own sign-in and headers.
 *
 * @returns The client. No Unipile or Instantly key is ever held here: Corsair holds them.
 */
export const outboundMcp = (): CorsairMcp =>
  corsairMcp({
    headers: corsairHeaders,
    token: corsairToken,
    url: CORSAIR_MCP_URL,
  });

const NOT_ALNUM = /[^a-z0-9]/g;

/**
 * The MCP address for a Hub project key: `https://mcp.corsair.dev/<project id, lowercase, letters and
 * digits only>/mcp`.
 *
 * @param project - The project id, e.g. `proj_U7n6RJcPIRs`.
 * @returns The URL.
 */
export const projectMcpUrl = (project: string): string =>
  `https://mcp.corsair.dev/${project.toLowerCase().replace(NOT_ALNUM, "")}/mcp`;

/**
 * The Corsair MCP client the Slack lane uses.
 *
 * @remarks
 * With `OUTBOUND_SLACK_KEY` set, Slack is reached through its own Hub tenant with a project key
 * (`OUTBOUND_SLACK_PROJECT`, `OUTBOUND_SLACK_TENANT`), which keeps Slack working when the agent's own
 * link can't open it. Without it, Slack goes through the agent's sign-in like every other app.
 *
 * @returns The client.
 */
export const slackMcp = (): CorsairMcp => {
  const key = process.env.OUTBOUND_SLACK_KEY;
  if (!key) {
    return outboundMcp();
  }
  const project = process.env.OUTBOUND_SLACK_PROJECT;
  const tenant = process.env.OUTBOUND_SLACK_TENANT;
  if (!(project && tenant)) {
    throw new Error(
      "OUTBOUND_SLACK_KEY needs OUTBOUND_SLACK_PROJECT and OUTBOUND_SLACK_TENANT"
    );
  }
  return corsairMcp({
    headers: () => ({
      "x-corsair-mode": "cautious",
      "x-corsair-role": "admin",
      "x-corsair-tenant": tenant,
    }),
    token: () => Promise.resolve({ token: key }),
    url: projectMcpUrl(project),
  });
};

/**
 * When the daily digest goes out, from the environment.
 *
 * @remarks
 * `OUTBOUND_DIGEST_HOUR` (0 to 23, default 9) in `OUTBOUND_DIGEST_TZ` (default `UTC`). `OUTBOUND_DIGEST=0` turns the digest off.
 *
 * @returns The digest time, or undefined when it is off.
 */
const digestTime = (): ReviewLane["digest"] => {
  if (process.env.OUTBOUND_DIGEST === "0") {
    return;
  }
  const hour = Number(process.env.OUTBOUND_DIGEST_HOUR ?? 9);
  const timeZone = process.env.OUTBOUND_DIGEST_TZ ?? "UTC";
  if (!(Number.isInteger(hour) && hour >= 0 && hour <= 23)) {
    throw new Error("OUTBOUND_DIGEST_HOUR must be a whole hour from 0 to 23");
  }
  if (!isTimeZone(timeZone)) {
    throw new Error(`OUTBOUND_DIGEST_TZ "${timeZone}" is not a time zone`);
  }
  return { hour, timeZone };
};

/**
 * The Slack review lane from the environment, or undefined when `OUTBOUND_SLACK_CHANNEL` is not set.
 *
 * @remarks
 * `OUTBOUND_SLACK_APPROVERS` lists the Slack user ids whose ✅, ❌ and thread replies count. The same
 * channel gets the alerts and the daily digest (see `digestTime`). With `OUTBOUND_SLACK_BOT_TOKEN`
 * (the the review bot bot) the lane talks to Slack's Web API directly instead of through Corsair.
 *
 * @returns The lane.
 */
export const reviewLane = (): ReviewLane | undefined => {
  const channel = process.env.OUTBOUND_SLACK_CHANNEL;
  if (!channel) {
    return;
  }
  const approvers = (process.env.OUTBOUND_SLACK_APPROVERS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    approvers: new Set(approvers),
    channel,
    digest: digestTime(),
    slack: process.env.OUTBOUND_SLACK_BOT_TOKEN
      ? webSlack(process.env.OUTBOUND_SLACK_BOT_TOKEN)
      : corsairSlack(slackMcp()),
  };
};

/** Where the engine's model calls go. */
export interface ModelBackend {
  readonly ask?: AskClaude;
  /** `api` (Anthropic API key), `claude-code` (`claude -p` on Claude Code's plan), or `off`. */
  readonly name: "api" | "claude-code" | "off";
  readonly researcher?: Researcher;
}

/**
 * The model backend from `OUTBOUND_MODEL_BACKEND`.
 *
 * @remarks
 * `api` (the default) uses `ANTHROPIC_API_KEY` and is `off` without it. `claude-code` runs every call
 * through `claude -p` on the plan Claude Code is signed in to, which needs no API credit; see
 * `claude-code.ts`.
 *
 * @param onUsage - Called with the tokens of each structured call (drafts, sorting).
 * @returns The asker and researcher, either of which may be missing.
 */
export const modelBackend = (
  onUsage?: (usage: { input: number; output: number }) => void
): ModelBackend => {
  const choice = process.env.OUTBOUND_MODEL_BACKEND ?? "api";
  if (choice === "claude-code") {
    return {
      ask: claudeCodeAsker({ onUsage }),
      name: "claude-code",
      researcher: claudeCodeResearcher(),
    };
  }
  if (choice !== "api") {
    throw new Error(
      `OUTBOUND_MODEL_BACKEND is "${choice}"; use api or claude-code`
    );
  }
  const ask = claudeAsker(undefined, onUsage);
  return ask
    ? { ask, name: "api", researcher: claudeResearcher(ask) }
    : { name: "off" };
};

/** The decrypt-only X Chat reader's socket (`xchat/install.sh`). */
const XCHAT_SOCKET = "/run/outbound-xchat.sock";
/** The X Chat answer signer's socket, there once someone's sending key is saved. */
const XCHAT_SEND_SOCKET = "/run/outbound-xchat-send.sock";

/**
 * The check on the LinkedIn webhook, from `UNIPILE_SERVICE_API_KEY` and `OUTBOUND_UNIPILE_WEBHOOK` (the
 * endpoint's URL); undefined unless both are set.
 */
const webhookCheck = (): Deps["webhook"] => {
  const key = process.env.UNIPILE_SERVICE_API_KEY;
  const url = process.env.OUTBOUND_UNIPILE_WEBHOOK;
  return key && url ? unipileWebhookCheck({ key, url }) : undefined;
};

/**
 * Production wiring for the engine: the agent's database and grant store, LinkedIn, X and email through
 * Corsair MCP, Claude research, drafts and reply sorting through the `modelBackend` (unless
 * `OUTBOUND_DRAFTS=0`, or the backend is off) with the rules learned from Slack edits (`OUTBOUND_RULES_FILE`, default
 * `config/learned-rules.md`), the Slack lane when `OUTBOUND_SLACK_CHANNEL` is set, the bundled copy, and the
 * environment's switches.
 *
 * @param overrides - Anything to replace, such as `log` or `config`.
 * @returns Dependencies for `tick` and the other steps.
 */
export const buildOutboundDeps = (overrides: Partial<Deps> = {}): Deps => {
  const db = overrides.db ?? agentDb();
  const mcp = outboundMcp();
  const model: ModelBackend =
    process.env.OUTBOUND_DRAFTS === "0" ? { name: "off" } : modelBackend();
  const { ask } = model;
  return {
    approvals: grantStore(db),
    cal: calChannel(mcp),
    config: loadOutboundConfig(),
    db,
    drafter: ask
      ? claudeDrafter(ask, "", {
          learned: learnedRulesReader(
            process.env.OUTBOUND_RULES_FILE || DEFAULT_RULES_FILE
          ),
          review: true,
        })
      : undefined,
    email: instantlyChannel(mcp),
    linkedin: unipileChannel(mcp),
    log: (line) =>
      process.stdout.write(
        `${new Date().toISOString().slice(11, 19)} ${line}\n`
      ),
    now: () => new Date(),
    random: Math.random,
    researcher:
      process.env.OUTBOUND_RESEARCH === "0" ? undefined : model.researcher,
    review: reviewLane(),
    sorter: ask ? claudeSorter(ask) : undefined,
    templates: loadTemplates(),
    webhook: webhookCheck(),
    x: xChannel(mcp),
    xchat: existsSync(XCHAT_SOCKET) ? xchatReader(XCHAT_SOCKET) : undefined,
    xchatSigner: existsSync(XCHAT_SEND_SOCKET)
      ? xchatSigner(XCHAT_SEND_SOCKET)
      : undefined,
    ...overrides,
  };
};
