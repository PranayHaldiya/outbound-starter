import { createConnection } from "node:net";
import type {
  XChatReader,
  XChatReading,
  XChatSigner,
  XPublicKeys,
} from "#engine/outbound/channels/types.js";

/**
 * The clients for the two X Chat services on this machine: the decrypt-only reader (`xchat/service.py`)
 * and the answer signer (`xchat/send.py`). One JSON line each way over a local socket only this user can
 * open. The keys stay in the services.
 */

const TIMEOUT_MS = 20_000;
const MAX_ANSWER = 16 * 1024 * 1024;

interface Answer {
  readonly error?: string;
  readonly events?: readonly { kind?: string; text?: string }[];
  readonly ok?: boolean;
  readonly readable?: boolean;
}

const KINDS: ReadonlySet<string> = new Set<XChatReading["kind"]>([
  "accept",
  "attachment",
  "key",
  "other",
  "plain",
  "read",
  "sealed",
  "text",
]);

const ask = <T = Answer>(path: string, request: unknown): Promise<T> =>
  new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const chunks: Buffer[] = [];
    let size = 0;
    socket.setTimeout(TIMEOUT_MS, () =>
      socket.destroy(new Error("the X Chat service did not answer in time"))
    );
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size > MAX_ANSWER) {
        socket.destroy(new Error("the X Chat service's answer is too large"));
      }
    });
    socket.on("error", reject);
    socket.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as T);
      } catch {
        reject(new Error("the X Chat service's answer is not JSON"));
      }
    });
  });

/**
 * Reads X Chat events through the decrypt-only service on this machine.
 *
 * @param path - The service's socket.
 * @returns The reader. A request the service refuses, or that doesn't come back whole, throws.
 */
export const xchatReader = (path: string): XChatReader => ({
  async read(input: {
    account: string;
    events: readonly string[];
    keyEvents: readonly string[];
    me: string;
    publicKeys: XPublicKeys;
  }) {
    const answer = await ask(path, {
      account: input.account,
      events: input.events,
      key_events: input.keyEvents,
      me: input.me,
      public_keys: input.publicKeys,
    });
    if (!answer.ok) {
      throw new Error(`the X Chat reader refused: ${answer.error ?? "?"}`);
    }
    const events = answer.events ?? [];
    if (events.length !== input.events.length) {
      throw new Error("the X Chat reader answered for other events");
    }
    return {
      events: events.map(
        (e): XChatReading => ({
          kind: KINDS.has(e.kind ?? "")
            ? (e.kind as XChatReading["kind"])
            : "other",
          ...(e.text ? { text: e.text } : {}),
        })
      ),
      readable: answer.readable === true,
    };
  },
});

interface SealAnswer {
  readonly code?: string;
  readonly error?: string;
  readonly event?: string;
  readonly message_id?: string;
  readonly ok?: boolean;
  readonly signature?: string;
  readonly xdk_version?: string;
}

/** Refusals that another try later can get past. Any other is for a person to send in the X app. */
const SEAL_LATER: ReadonlySet<string> = new Set(["daily_limit", "error"]);

const FEATURES_URL = "https://api.x.com/2/chat/features";
/** X decides by a sender's bucket: the last four digits of their user id. */
const LAST_FOUR = /\d{1,4}$/;
const FEATURES_KEEP_MS = 5 * 60_000;
const FEATURES_TIMEOUT_MS = 2000;

/**
 * Whether X takes the newer message format for this sender, which X's kit asks before sealing. The
 * signer has no network, so it is asked here; when X doesn't answer, the older format is used.
 */
const newerFormat = (fetcher: typeof fetch) => {
  const kept = new Map<string, { at: number; on: boolean }>();
  return async (userId: string): Promise<boolean> => {
    const bucket = LAST_FOUR.exec(userId)?.[0];
    if (!bucket) {
      return false;
    }
    const known = kept.get(bucket);
    if (known && Date.now() - known.at < FEATURES_KEEP_MS) {
      return known.on;
    }
    try {
      const response = await fetcher(
        `${FEATURES_URL}?bucket=${Number(bucket)}`,
        { signal: AbortSignal.timeout(FEATURES_TIMEOUT_MS) }
      );
      const body = (await response.json()) as {
        features?: { v1_send?: unknown };
      };
      const on = response.ok && body.features?.v1_send === true;
      kept.set(bucket, { at: Date.now(), on });
      return on;
    } catch {
      return known?.on ?? false;
    }
  };
};

/**
 * Seals answers through the signer on this machine.
 *
 * @param path - The signer's socket.
 * @param fetcher - For X's message-format switch.
 * @returns The signer. One that can't be reached throws; nothing was sent.
 */
export const xchatSigner = (
  path: string,
  fetcher: typeof fetch = fetch
): XChatSigner => {
  const isNewer = newerFormat(fetcher);
  return {
    async seal(input) {
      const answer = await ask<SealAnswer>(path, {
        account: input.account,
        events: input.events,
        key_events: input.keyEvents,
        me: input.me,
        public_keys: input.publicKeys,
        text: input.text,
        to: input.to,
        v1: await isNewer(input.me),
      });
      if (!answer.ok) {
        return {
          refused: {
            later: SEAL_LATER.has(answer.code ?? "error"),
            reason: answer.error ?? "the X Chat signer refused",
          },
        };
      }
      if (!(answer.event && answer.message_id && answer.signature)) {
        throw new Error("the X Chat signer's answer is incomplete");
      }
      return {
        sealed: {
          event: answer.event,
          messageId: answer.message_id,
          signature: answer.signature,
          ...(answer.xdk_version ? { xdkVersion: answer.xdk_version } : {}),
        },
      };
    },
  };
};
