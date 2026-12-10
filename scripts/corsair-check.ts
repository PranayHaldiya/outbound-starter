import {
  CORSAIR_MCP_URL,
  corsairHeaders,
  corsairToken,
} from "#lib/corsair-connection/config.js";

/**
 * Checks the agent's Corsair connection through its own token code, with no model involved: the
 * handshake, the tools, the connected apps, and optional live reads. Prints no token.
 *
 * @remarks
 * Each argument after the script is a read-only JavaScript body for `search`'s `script`. Run it with
 * `pnpm corsair:check`.
 */

const say = (line: string) => process.stdout.write(`${line}\n`);

const main = async () => {
  const { expiresAt, token } = await corsairToken();
  const headers: Record<string, string> = {
    ...corsairHeaders(),
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  say(`address: ${CORSAIR_MCP_URL}`);
  if (expiresAt) {
    say(`token good until: ${new Date(expiresAt).toISOString()}`);
  }

  let id = 0;
  const rpc = async (method: string, params: unknown = {}) => {
    id += 1;
    const response = await fetch(CORSAIR_MCP_URL, {
      body: JSON.stringify({ id, jsonrpc: "2.0", method, params }),
      headers,
      method: "POST",
    });
    const session = response.headers.get("mcp-session-id");
    if (session) {
      headers["mcp-session-id"] = session;
    }
    const raw = await response.text();
    const start = raw.indexOf("{");
    if (!response.ok || start < 0) {
      throw new Error(
        `${method} answered ${response.status}: ${raw.slice(0, 200)}`
      );
    }
    return JSON.parse(raw.slice(start)).result;
  };
  const call = async (name: string, args: unknown) => {
    const result = await rpc("tools/call", { arguments: args, name });
    return result?.content?.[0]?.text ?? JSON.stringify(result);
  };

  await rpc("initialize", {
    capabilities: {},
    clientInfo: { name: "corsair-agent-check", version: "0" },
    protocolVersion: "2025-06-18",
  });
  const { tools } = await rpc("tools/list");
  say(`tools: ${tools.map((tool: { name: string }) => tool.name).join(", ")}`);
  say(`list_integrations: ${await call("list_integrations", {})}`);
  const reads = await Promise.all(
    process.argv.slice(2).map((code) => call("search", { script: code }))
  );
  for (const result of reads) {
    say(`search script: ${result}`);
  }
};

try {
  await main();
  process.exit(0);
} catch (error) {
  process.stderr.write(
    `Check failed: ${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exit(1);
}
