import { describe, expect, it } from "vitest";
import { unipileCalls } from "#engine/outbound/channels/calls.js";
import {
  classifyError,
  NotAttempted,
} from "#engine/outbound/channels/errors.js";
import { corsairMcp } from "#engine/outbound/channels/mcp.js";
import { unipileChannel } from "#engine/outbound/channels/unipile.js";
import { scriptIsTransparent, scriptOperations } from "#lib/policy/config.js";

interface Seen {
  readonly code?: string;
  readonly method: string;
  readonly name?: string;
  readonly session?: string;
}

/** What the fake server answers to one `tools/call`. */
type Answer =
  | { readonly result: unknown }
  | { readonly error: string; readonly code?: string }
  | { readonly status: number }
  | { readonly sse: unknown }
  | { readonly network: true };

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", ...headers },
  });

const toolAnswer = (id: number, answer: Answer): Promise<Response> => {
  if ("network" in answer) {
    return Promise.reject(new TypeError("fetch failed"));
  }
  if ("status" in answer) {
    return Promise.resolve(new Response("nope", { status: answer.status }));
  }
  if ("sse" in answer) {
    const message = JSON.stringify({
      id,
      jsonrpc: "2.0",
      result: { content: [], structuredContent: { result: answer.sse } },
    });
    return Promise.resolve(
      new Response(`event: message\ndata: ${message}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      })
    );
  }
  if ("error" in answer) {
    return Promise.resolve(
      json({
        id,
        jsonrpc: "2.0",
        result: {
          content: [{ text: answer.error, type: "text" }],
          isError: true,
          ...(answer.code
            ? {
                structuredContent: { code: answer.code, message: answer.error },
              }
            : {}),
        },
      })
    );
  }
  return Promise.resolve(
    json({
      id,
      jsonrpc: "2.0",
      result: {
        content: [{ text: "The script ran.", type: "text" }],
        structuredContent: { result: answer.result },
      },
    })
  );
};

/** A Corsair MCP server that answers each `tools/call` from a script of answers. */
const fakeCorsair = (
  answers: Answer[],
  token: () => Promise<{ token: string }> = () =>
    Promise.resolve({ token: "t" })
) => {
  const seen: Seen[] = [];
  let sessions = 0;
  const fetchFn = ((_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      id?: number;
      method: string;
      params?: {
        arguments?: { code?: string; script?: string };
        name?: string;
      };
    };
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({
      code: body.params?.arguments?.code ?? body.params?.arguments?.script,
      method: body.method,
      name: body.params?.name,
      session: headers["mcp-session-id"],
    });
    if (body.method === "initialize") {
      sessions += 1;
      return Promise.resolve(
        json(
          { id: body.id, jsonrpc: "2.0", result: {} },
          { "mcp-session-id": `sess_${sessions}` }
        )
      );
    }
    if (body.method === "notifications/initialized") {
      return Promise.resolve(new Response(null, { status: 202 }));
    }
    return toolAnswer(body.id ?? 0, answers.shift() ?? { result: null });
  }) as typeof fetch;
  const mcp = corsairMcp({
    fetch: fetchFn,
    headers: () => ({}),
    token,
    url: "https://mcp.example/mcp",
  });
  return {
    calls: () => seen.filter((s) => s.method === "tools/call"),
    mcp,
    seen,
  };
};

const failure = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a failure");
};

describe("Corsair MCP channel", () => {
  it("writes through run_script with one operation and reads through search's script", async () => {
    const server = fakeCorsair([
      { result: { id: "req_1", object: "UserInvitation" } },
      {
        result: {
          first_name: "Ada",
          id: "ACo1",
          specifics: { network_distance: "SECOND_DEGREE" },
        },
      },
    ]);
    const linkedin = unipileChannel(server.mcp);
    expect(await linkedin.invite("acc_1", "ACo1")).toEqual({ id: "req_1" });
    expect(await linkedin.getProfile("acc_1", "ada")).toMatchObject({
      firstName: "Ada",
      networkDistance: "SECOND_DEGREE",
      providerId: "ACo1",
    });
    const [write, read] = server.calls();
    expect(write).toMatchObject({ name: "run_script", session: "sess_1" });
    expect(write?.code).toBe(
      'return await corsair.unipile.api.relationRequests.create({"account_id":"acc_1","user_id":"ACo1"});'
    );
    expect(scriptOperations(write?.code ?? "")).toEqual([
      "unipile.api.relationRequests.create",
    ]);
    expect(scriptIsTransparent(write?.code ?? "")).toBe(true);
    expect(read).toMatchObject({ name: "search", session: "sess_1" });
    expect(server.seen.filter((s) => s.method === "initialize")).toHaveLength(
      1
    );
  });

  it("keeps a lead's text as data inside the script", async () => {
    const server = fakeCorsair([{ result: { message_id: "m1" } }]);
    const text = 'Hi "Ada"});\nawait corsair.unipile.api.users.delete({';
    await unipileChannel(server.mcp).sendMessage("acc_1", "chat_1", text);
    const code = server.calls()[0]?.code ?? "";
    const called: [string, unknown][] = [];
    const record = (op: string) => (args: unknown) => {
      called.push([op, args]);
      return Promise.resolve({});
    };
    const corsair = {
      unipile: {
        api: {
          messages: { send: record("messages.send") },
          users: { delete: record("users.delete") },
        },
      },
    };
    const script = new Function(
      "corsair",
      `return (async () => { ${code} })();`
    ) as (c: typeof corsair) => Promise<unknown>;
    await script(corsair);
    expect(called).toEqual([
      ["messages.send", unipileCalls.sendMessage("acc_1", "chat_1", text).args],
    ]);
  });

  it("keeps a parse warning and the id from the raw response", async () => {
    const server = fakeCorsair([
      { result: { parse_warning: "schema mismatch", raw: { id: "req_9" } } },
    ]);
    expect(await unipileChannel(server.mcp).invite("acc_1", "ACo1")).toEqual({
      id: "req_9",
      parseWarning: "schema mismatch",
    });
  });

  it("reads an answer sent as server-sent events", async () => {
    const server = fakeCorsair([{ sse: { data: [{ chat_id: "c1" }] } }]);
    expect(await unipileChannel(server.mcp).findChats("acc_1", "ACo1")).toEqual(
      ["c1"]
    );
  });

  it.each([
    [
      "a Unipile rate limit",
      {
        code: "internal",
        error: "Unipile 429 api/too_many_requests: Too many requests",
      },
      "limit",
    ],
    [
      "LinkedIn's own invite limit",
      {
        error:
          "Unipile 422 provider/cannot_resend_yet: wait before inviting again",
      },
      "limit",
    ],
    [
      "a refused recipient",
      { error: "Unipile 400 errors/invalid_recipient: not a member" },
      "failed",
    ],
    [
      "a Unipile 5xx",
      { error: "Unipile 503 api/unavailable: try later" },
      "unknown",
    ],
    [
      "a script that ran out of time",
      {
        code: "script_timeout",
        error: "The script ran out of time after 25 s.",
      },
      "unknown",
    ],
    [
      "an app that isn't connected",
      {
        code: "auth_required",
        error: "unipile for marketing-agent is not connected",
      },
      "limit",
    ],
    ["a lost response", { status: 502 }, "unknown"],
    ["a dropped connection", { network: true }, "unknown"],
  ] as [string, Answer, string][])(
    "sorts %s as %s",
    async (_label, answer, kind) => {
      const server = fakeCorsair([answer]);
      const error = await failure(
        unipileChannel(server.mcp).invite("acc_1", "ACo1")
      );
      expect(error).not.toBeInstanceOf(NotAttempted);
      expect(classifyError(error).kind).toBe(kind);
    }
  );

  it("knows nothing was sent when Corsair refuses the request or the sign-in fails", async () => {
    const refused = fakeCorsair([{ status: 401 }]);
    expect(
      await failure(unipileChannel(refused.mcp).invite("acc_1", "ACo1"))
    ).toBeInstanceOf(NotAttempted);

    const signedOut = fakeCorsair([], () =>
      Promise.reject(new Error("Corsair isn't signed in."))
    );
    expect(
      await failure(unipileChannel(signedOut.mcp).invite("acc_1", "ACo1"))
    ).toBeInstanceOf(NotAttempted);
    expect(signedOut.calls()).toHaveLength(0);
  });

  it("never retries a write, and asks a read once more after its session expired", async () => {
    const write = fakeCorsair([{ status: 404 }, { result: { id: "req_2" } }]);
    expect(
      await failure(unipileChannel(write.mcp).invite("acc_1", "ACo1"))
    ).toBeInstanceOf(NotAttempted);
    expect(write.calls()).toHaveLength(1);

    const read = fakeCorsair([
      { status: 404 },
      { result: { data: [{ chat_id: "c2" }] } },
    ]);
    expect(await unipileChannel(read.mcp).findChats("acc_1", "ACo1")).toEqual([
      "c2",
    ]);
    expect(read.calls().map((c) => c.session)).toEqual(["sess_1", "sess_2"]);
  });

  it("asks a read once more when Corsair stalls past the timeout, but never a write", async () => {
    let toolCalls = 0;
    const stallFirst = ((_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method?: string;
      };
      if (body.method !== "tools/call") {
        return Promise.resolve(
          new Response(
            JSON.stringify({ id: body.id, jsonrpc: "2.0", result: {} }),
            {
              headers: {
                "content-type": "application/json",
                "mcp-session-id": "s",
              },
            }
          )
        );
      }
      toolCalls += 1;
      if (toolCalls === 1) {
        return Promise.reject(
          new DOMException(
            "The operation was aborted due to timeout",
            "TimeoutError"
          )
        );
      }
      return Promise.resolve(
        Response.json({
          id: body.id,
          jsonrpc: "2.0",
          result: { content: [{ text: "ok" }] },
        })
      );
    }) as typeof fetch;
    const mcp = corsairMcp({
      fetch: stallFirst,
      headers: () => ({}),
      token: () => Promise.resolve({ token: "t" }),
      url: "https://mcp.example/mcp",
    });
    expect(
      await mcp.read({
        args: { account_id: "a" },
        operation: "unipile.api.accounts.get",
      })
    ).toBe("ok");
    expect(toolCalls).toBe(2);

    toolCalls = 0;
    expect(
      await failure(
        mcp.write({
          args: { account_id: "a" },
          operation: "unipile.api.accounts.get",
        })
      )
    ).toBeInstanceOf(Error);
    expect(toolCalls).toBe(1);
  });

  it("pages through every pending sent invite by offset, since Unipile gives no cursor", async () => {
    const invite = (n: number) => ({
      id: `SENT_${n}`,
      type: "sent",
      user: { id: `ACo${n}` },
    });
    const server = fakeCorsair([
      { result: { data: Array.from({ length: 100 }, (_, i) => invite(i)) } },
      { result: { data: [invite(100), invite(101), invite(102)] } },
    ]);
    const sent = await unipileChannel(server.mcp).listSentInvites("acc_1");
    expect(sent).toHaveLength(103);
    expect(sent.at(-1)).toMatchObject({
      providerId: "ACo102",
      requestId: "SENT_102",
    });
    const [first, second] = server.calls();
    expect(first?.code).toContain('"limit":100');
    expect(first?.code).not.toContain('"offset"');
    expect(second?.code).toContain('"offset":100');
    expect(server.calls()).toHaveLength(2);
  });
});
