import {
  type CorsairCall,
  scriptFor,
} from "#engine/outbound/channels/calls.js";
import {
  CorsairCallError,
  NotAttempted,
  providerStatus,
} from "#engine/outbound/channels/errors.js";

/** Where and how to reach Corsair's MCP server. */
export interface McpOptions {
  readonly fetch?: typeof fetch;
  readonly headers: () => Record<string, string>;
  /** How long one script may take before the engine gives up waiting. Corsair stops scripts at 25 s. */
  readonly timeoutMs?: number;
  readonly token: () => Promise<{ readonly token: string }>;
  readonly url: string;
}

/**
 * The two ways the engine calls Corsair: `search` with a `script` for reads (it replaced `read_data`
 * on 12-05, hub#1283), `run_script` for writes.
 */
export interface CorsairMcp {
  read: (call: CorsairCall) => Promise<unknown>;
  write: (call: CorsairCall) => Promise<unknown>;
}

interface RpcMessage {
  readonly error?: { readonly code?: number; readonly message?: string };
  readonly id?: number;
  readonly result?: ToolResult;
}

interface ToolResult {
  readonly content?: readonly { readonly text?: string }[];
  readonly isError?: boolean;
  readonly structuredContent?: Record<string, unknown>;
}

/** JSON-RPC errors that mean the request was refused before anything ran. */
const REQUEST_ERRORS = new Set([-32_700, -32_600, -32_601, -32_602]);

const PROTOCOL_VERSION = "2025-06-18";
/** The tool that runs a read-only snippet. */
const READ_TOOL = "search";
const DATA_LINE = /^data:\s?(.*)$/;

const parseMessages = (raw: string, contentType: string): RpcMessage[] => {
  if (!contentType.includes("event-stream")) {
    return raw.trim() ? [JSON.parse(raw) as RpcMessage] : [];
  }
  return raw
    .split("\n\n")
    .map((event) =>
      event
        .split("\n")
        .map((line) => DATA_LINE.exec(line)?.[1])
        .filter((line): line is string => line !== undefined)
        .join("\n")
    )
    .filter(Boolean)
    .map((data) => JSON.parse(data) as RpcMessage);
};

const textOf = (result: ToolResult): string =>
  (result.content ?? [])
    .map((c) => c.text ?? "")
    .join("\n")
    .trim();

/**
 * The value a script returned.
 *
 * @remarks
 * Corsair puts it in `structuredContent.result`; the text form ("The script ran. Here is what it
 * returned.") is the fallback for a server that sends only text.
 */
const scriptValue = (result: ToolResult): unknown => {
  const structured = result.structuredContent;
  if (structured && "result" in structured) {
    return structured.result;
  }
  const text = textOf(result);
  const body = text.slice(text.indexOf("\n\n") + 2);
  try {
    return JSON.parse(body);
  } catch {
    return text;
  }
};

const toolError = (result: ToolResult): CorsairCallError => {
  const message = textOf(result) || "Corsair returned an error with no text";
  const code = result.structuredContent?.code;
  return new CorsairCallError(
    message,
    typeof code === "string" ? code : undefined,
    providerStatus(message)
  );
};

/**
 * Reads a `tools/call` answer, sorting failures by whether the script could have run.
 *
 * @remarks
 * A 4xx means Corsair refused the request before running anything (a 429 pauses the sender); a 5xx or
 * a missing result may come after the script ran, so it surfaces as an unknown outcome.
 */
const interpret = (response: Response, raw: string, id: number): ToolResult => {
  const head = `Corsair answered ${response.status}: ${raw.slice(0, 200)}`;
  if (response.status === 429) {
    throw new CorsairCallError(head, "rate_limited");
  }
  if (response.status >= 400 && response.status < 500) {
    throw new NotAttempted(head);
  }
  if (!response.ok) {
    throw Object.assign(new Error(head), { status: response.status });
  }
  const message = parseMessages(
    raw,
    response.headers.get("content-type") ?? ""
  ).find((m) => m.id === id);
  if (message?.error) {
    const text = `Corsair: ${message.error.message ?? "error"}`;
    if (REQUEST_ERRORS.has(message.error.code ?? 0)) {
      throw new NotAttempted(text);
    }
    throw new CorsairCallError(text);
  }
  if (!message?.result) {
    throw new Error("Corsair sent no result for the call");
  }
  return message.result;
};

/**
 * A small client for Corsair's hosted MCP server: initialize once, then `tools/call` with the
 * `mcp-session-id` it returned.
 *
 * @remarks
 * A write is sent once and never retried. Anything that fails before the request leaves the engine,
 * or that Corsair refuses before running the script, throws {@link NotAttempted}; a lost response
 * throws a plain error, which the engine treats as an unknown outcome. A read whose session expired
 * opens a new session and is asked once more.
 *
 * @param options - Address, token, headers.
 * @returns The client.
 */
export const corsairMcp = (options: McpOptions): CorsairMcp => {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 60_000;
  let session: Promise<string | undefined> | undefined;
  let nextId = 0;

  const headers = async (sessionId?: string) => {
    const { token } = await options.token();
    return {
      ...options.headers(),
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    };
  };

  const open = async (): Promise<string | undefined> => {
    nextId += 1;
    const response = await doFetch(options.url, {
      body: JSON.stringify({
        id: nextId,
        jsonrpc: "2.0",
        method: "initialize",
        params: {
          capabilities: {},
          clientInfo: { name: "corsair-outbound-engine", version: "1" },
          protocolVersion: PROTOCOL_VERSION,
        },
      }),
      headers: await headers(),
      method: "POST",
      signal: AbortSignal.timeout(15_000),
    });
    const raw = await response.text();
    if (!response.ok) {
      throw new Error(
        `initialize answered ${response.status}: ${raw.slice(0, 200)}`
      );
    }
    const opened = response.headers.get("mcp-session-id") ?? undefined;
    await doFetch(options.url, {
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
      headers: await headers(opened),
      method: "POST",
      signal: AbortSignal.timeout(15_000),
    }).catch(() => undefined);
    return opened;
  };

  const currentSession = async (): Promise<string | undefined> => {
    session ??= open();
    try {
      return await session;
    } catch (error) {
      session = undefined;
      throw new NotAttempted(
        `Corsair: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  };

  /** Builds the request; anything that fails here never left the engine. */
  const prepare = async (name: string, code: string) => {
    try {
      const requestHeaders = await headers(await currentSession());
      nextId += 1;
      const id = nextId;
      const init: RequestInit = {
        body: JSON.stringify({
          id,
          jsonrpc: "2.0",
          method: "tools/call",
          // search takes the snippet as `script`; run_script takes `code` (or `script`).
          params: {
            arguments: name === READ_TOOL ? { script: code } : { code },
            name,
          },
        }),
        headers: requestHeaders,
        method: "POST",
        signal: AbortSignal.timeout(timeoutMs),
      };
      return { id, init };
    } catch (error) {
      if (error instanceof NotAttempted) {
        throw error;
      }
      throw new NotAttempted(
        `Corsair sign-in: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  };

  const send = async (name: string, code: string): Promise<ToolResult> => {
    const { id, init } = await prepare(name, code);
    const response = await doFetch(options.url, init);
    const raw = await response.text();
    if (response.status >= 400 && response.status < 500) {
      session = undefined;
    }
    return interpret(response, raw, id);
  };

  const run = async (name: string, c: CorsairCall): Promise<unknown> => {
    const result = await send(name, scriptFor(c));
    if (result.isError) {
      throw toolError(result);
    }
    return scriptValue(result);
  };

  return {
    async read(c) {
      try {
        return await run(READ_TOOL, c);
      } catch (error) {
        // A read is safe to ask again: once when the session expired, and once when Corsair stalled
        // past the timeout (11-26: about 1 call in 5 stalls 4-30 s, a few past 60 s).
        const timedOut =
          error instanceof Error &&
          (error.name === "TimeoutError" ||
            error.message.includes("aborted due to timeout"));
        if (timedOut) {
          session = undefined;
          return await run(READ_TOOL, c);
        }
        if (!(error instanceof NotAttempted) || session) {
          throw error;
        }
        return await run(READ_TOOL, c);
      }
    },
    write: (c) => run("run_script", c),
  };
};
