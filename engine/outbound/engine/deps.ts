import type {
  CalChannel,
  EmailChannel,
  LinkedInChannel,
  XChannel,
  XChatReader,
  XChatSigner,
} from "#engine/outbound/channels/types.js";
import type { WebhookCheck } from "#engine/outbound/channels/unipile-webhook.js";
import type { Drafter } from "#engine/outbound/copy/draft.js";
import type { ReplySorter } from "#engine/outbound/replies.js";
import type { Researcher } from "#engine/outbound/research.js";
import type { ReviewLane } from "#engine/outbound/review/slack.js";
import type { Templates } from "#engine/outbound/templates.js";
import type { AgentDb, GrantStore } from "#lib/grants/config.js";

/** The switches that decide whether anything goes out. */
export interface OutboundConfig {
  /** Global kill switch: false (`OUTBOUND_ENABLED=0`) stops every write, live or dry. */
  enabled: boolean;
  /** Instantly contacts we allow ourselves to upload, ever (Growth plan: 1,000). */
  instantlyUploadBudget: number;
  /** Real sends happen only when this is true (`OUTBOUND_LIVE=1`). */
  live: boolean;
  /**
   * Minutes a lead must be silent before their messages are answered, since people write several in a
   * row. Unset is five.
   */
  quietMinutes?: number;
}

/**
 * Everything an engine step needs.
 *
 * @remarks
 * Each step (plan, execute, sync) is a plain function over these, so a CLI, an eve tool or a schedule
 * can run the same steps. `approvals` is the agent's grant store: standing approvals, their uses, and
 * the audit log.
 */
export interface Deps {
  approvals: Pick<GrantStore, "active" | "audit" | "consume">;
  /** Reads the Cal.com calendars senders have set (`config.cal`). Without it, calls aren't seen. */
  cal?: CalChannel;
  config: OutboundConfig;
  db: AgentDb;
  /** Writes each message for its lead. Without it, messages come from the templates. */
  drafter?: Drafter;
  email: EmailChannel;
  linkedin: LinkedInChannel;
  log: (line: string) => void;
  now: () => Date;
  random: () => number;
  /** Researches a lead from the public web before their first draft. Without it, drafts use the CSV row. */
  researcher?: Researcher;
  /** Posts drafts to Slack and reads the answers. Without it, people approve from the CLI or a tool. */
  review?: ReviewLane;
  /** Labels replies. Without it, every reply is a plain reply and stops the sequence. */
  sorter?: ReplySorter;
  templates: Templates;
  /** How the LinkedIn webhook is doing. Without it, chats are polled at full pace. */
  webhook?: WebhookCheck;
  /** X through Corsair's X plugin. */
  x: XChannel;
  /** Reads X Chat events on this machine. Without it, only plain DMs are seen. */
  xchat?: XChatReader;
  /** Seals X Chat answers on this machine, for people who entered their PIN for sending. */
  xchatSigner?: XChatSigner;
}

/** Touch kinds that never need a human approval: reads and stops. */
export const AUTO_APPROVED: ReadonlySet<string> = new Set([
  "resolve",
  "withdraw",
  "email_stop",
]);

/** LinkedIn enrollment states in which nothing more will happen, except answering a reply. */
export const LINKEDIN_FINAL: ReadonlySet<string> = new Set([
  "done",
  "replied",
  "stopped",
  "withdrawn",
  "invite_gone",
  "failed",
]);

/** X enrollment states in which nothing more will happen, except answering a reply. */
export const X_FINAL: ReadonlySet<string> = new Set([
  "done",
  "replied",
  "stopped",
  "skipped",
  "failed",
]);

export const EMAIL_FINAL: ReadonlySet<string> = new Set([
  "replied",
  "stopped",
  "bounced",
  "unsubscribed",
  "finished",
  "skipped",
  "failed",
]);
