import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";

import type { Hop1Identity } from "../../../shared/identity/hop1";
import type { GenericToolCatalog, GenericWrapperDescriptor } from "./descriptor";
import { createGenericMcpProxyHandler } from "./proxy";
import { createSessionIds } from "./session-id";
import {
  createHttpUpstreamTransport,
  createStdioUpstreamTransport,
  type GenericUpstreamTransport,
} from "./transport";

// A wrapper keeps its MCP sessions in memory, so a restarted wrapper does not know the sessions
// its clients still hold. These tests restart it (a new transport and new session-id state, as a
// new process has) and use the old session. A wrapper with a secret that survives the restart can
// verify that it issued a session id to the caller and resume it; one without cannot, and answers
// at once.

const SECRET = "fixture-token-encryption-key-0123456789";

const alice: Hop1Identity = {
  profile: "fixture",
  issuer: "https://identity.example.com",
  subject: "alice",
  email: "alice@example.com",
  claims: {},
};
const bob: Hop1Identity = { ...alice, subject: "bob", email: "bob@example.com" };
const TOKENS: Record<string, Hop1Identity> = { "alice-token": alice, "bob-token": bob };

const descriptor: GenericWrapperDescriptor = {
  schemaVersion: "mcp-gateway.generic-wrapper/v1",
  name: "hosted-search",
  toolPrefix: "search",
  catalogPath: "/etc/mcp-gw/catalog.json",
  lifecycleRoutes: false,
  hideToolsUntilConnected: false,
  lifecycleToolNames: { start: "oauth_start", status: "oauth_status" },
  upstream: { transport: "http", url: "https://mcp.example.com/mcp" },
  credential: { mode: "none" },
  serverInfo: { name: "hosted-search-wrapper", version: "1.0.0" },
  sessions: { maxTotal: 64, maxPerPrincipal: 4, idleTtlMs: 1_800_000 },
};

const catalog: GenericToolCatalog = {
  schemaVersion: "mcp-gateway.generic-catalog/v1",
  catalogId: "example-search@1",
  tools: [
    {
      exposedName: "search_query",
      upstreamName: "query",
      description: "Search public documents.",
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
      annotations: { readOnlyHint: true },
      grants: { actionClass: "read", operation: "search.query", scopes: [] },
    },
    {
      exposedName: "search_reindex",
      upstreamName: "reindex",
      description: "Rebuild the search index.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: false },
      grants: { actionClass: "write", operation: "search.reindex", scopes: [] },
    },
  ],
};

interface UpstreamCall {
  method: string;
  tool?: string;
  session: string | null;
  credential: string | null;
}

/** One upstream MCP server shared by every wrapper process in a test. */
function upstream() {
  const calls: UpstreamCall[] = [];
  let sessions = 0;
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const request =
      input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    const body = (await request.json()) as {
      id?: unknown;
      method: string;
      params?: { name?: string };
    };
    calls.push({
      method: body.method,
      ...(body.params?.name ? { tool: body.params.name } : {}),
      session: request.headers.get("mcp-session-id"),
      credential: request.headers.get("x-api-key"),
    });
    if (body.method === "initialize") {
      sessions += 1;
      return Response.json(
        { jsonrpc: "2.0", id: body.id, result: {} },
        { headers: { "mcp-session-id": `upstream-${String(sessions)}` } },
      );
    }
    if (body.method.startsWith("notifications/")) return new Response(null, { status: 202 });
    return Response.json({
      jsonrpc: "2.0",
      id: body.id,
      result: { content: [{ type: "text", text: "ok" }] },
    });
  };
  return { calls, fetchImpl };
}

/** A wrapper process: its own in-memory sessions, the shared upstream, and its secret if it has one. */
function wrapper(
  server: ReturnType<typeof upstream>,
  options: {
    secret?: string | null;
    name?: string;
    maxSessions?: number;
    maxSessionsPerPrincipal?: number;
    now?: () => number;
    sessionIdleTtlMs?: number;
  } = {},
) {
  const { secret = SECRET, name = descriptor.name, ...limits } = options;
  const transport = createHttpUpstreamTransport(
    { transport: "http", url: "https://mcp.example.com/mcp" },
    { fetch: server.fetchImpl, ...limits },
  );
  const handle = createGenericMcpProxyHandler({
    descriptor: { ...descriptor, name },
    catalog,
    authenticate: (token) => {
      const identity = TOKENS[token];
      return identity ? Promise.resolve(identity) : Promise.reject(new Error("unknown token"));
    },
    transport,
    sessionIds: createSessionIds({ wrapper: name, ...(secret === null ? {} : { secret }) }),
    resolveCredential: ({ identity }) =>
      Promise.resolve({ header: "x-api-key", value: `key-of-${identity.subject}` }),
  });
  return { transport, handle };
}

function post(
  token: string,
  session: string | undefined,
  message: Record<string, unknown>,
): Request {
  return new Request("http://wrapper.test/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "mcp-protocol-version": "2025-06-18",
      ...(session === undefined ? {} : { "mcp-session-id": session }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...message }),
  });
}

const call = (id: unknown, name: string) => ({
  ...(id === undefined ? {} : { id }),
  method: "tools/call",
  params: { name, arguments: {} },
});

async function openSession(
  handle: ReturnType<typeof wrapper>["handle"],
  token: string,
): Promise<string> {
  const response = await handle(post(token, undefined, { id: 1, method: "initialize" }));
  const session = response.headers.get("mcp-session-id");
  if (!session) throw new Error("no session issued");
  return session;
}

const EXPIRED = { code: -32000, message: "MCP session expired; re-initialize" };

describe("a session opened before the wrapper restarted", () => {
  let info: Mock<typeof console.info>;
  beforeEach(() => {
    info = spyOn(console, "info").mockImplementation(() => undefined);
  });
  afterEach(() => {
    info.mockRestore();
  });
  const adoptions = () =>
    info.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes("session_resumed"));

  test("keeps working: a read and a write each reach the upstream exactly once", async () => {
    const server = upstream();
    const session = await openSession(wrapper(server).handle, "alice-token");
    const restarted = wrapper(server);

    const read = await restarted.handle(post("alice-token", session, call(7, "search_query")));
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ id: 7, result: { content: [{ text: "ok" }] } });

    const write = await restarted.handle(post("alice-token", session, call(8, "search_reindex")));
    expect(write.status).toBe(200);
    expect(await write.json()).toMatchObject({ id: 8, result: { content: [{ text: "ok" }] } });

    // The restarted wrapper opened its own upstream session with the caller's own credential and
    // sent each call once. Nothing was retried.
    expect(server.calls).toEqual([
      { method: "initialize", session: null, credential: "key-of-alice" },
      { method: "notifications/initialized", session: "upstream-1", credential: "key-of-alice" },
      { method: "tools/call", tool: "query", session: "upstream-1", credential: "key-of-alice" },
      { method: "tools/call", tool: "reindex", session: "upstream-1", credential: "key-of-alice" },
    ]);
    // One log line for the resumption, with no token, no credential and no request content.
    expect(adoptions()).toHaveLength(1);
    expect(adoptions()[0]).toMatch(
      /^generic_mcp_session_resumed wrapper=hosted-search method=tools\/call /,
    );
    for (const secret of ["alice-token", "key-of-alice", "alice@example.com", session]) {
      expect(adoptions()[0]).not.toContain(secret);
    }
  });

  test("is resumed only for the caller it was issued to", async () => {
    const server = upstream();
    const session = await openSession(wrapper(server).handle, "alice-token");
    server.calls.length = 0;
    const restarted = wrapper(server);

    // Bob presents Alice's id first, before she does. It was not issued to him.
    const bobs = await restarted.handle(post("bob-token", session, call("b-1", "search_query")));
    expect(bobs.status).toBe(404);
    expect(await bobs.json()).toEqual({ jsonrpc: "2.0", id: "b-1", error: EXPIRED });
    expect(server.calls).toHaveLength(0);
    expect(adoptions()).toHaveLength(0);

    // Alice still resumes it, on a new upstream session under her own credential.
    const alices = await restarted.handle(
      post("alice-token", session, call("a-1", "search_reindex")),
    );
    expect(alices.status).toBe(200);
    for (const sent of server.calls) expect(sent.credential).toBe("key-of-alice");
    expect(server.calls.map((sent) => sent.session)).toEqual([null, "upstream-1", "upstream-1"]);

    // And Bob is still refused afterwards, with nothing sent for him.
    const before = server.calls.length;
    const again = await restarted.handle(post("bob-token", session, call("b-2", "search_query")));
    expect(again.status).toBe(404);
    expect(await again.json()).toEqual({ jsonrpc: "2.0", id: "b-2", error: EXPIRED });
    expect(server.calls).toHaveLength(before);
  });

  test("refuses every id it did not issue: made up, forged, truncated, older or another wrapper's", async () => {
    const server = upstream();
    const issued = await openSession(wrapper(server).handle, "alice-token");
    const [uuid = "", mac = ""] = issued.split(".");
    const elsewhere = await openSession(
      wrapper(server, { name: "another-wrapper" }).handle,
      "alice-token",
    );
    const otherSecret = await openSession(
      wrapper(server, { secret: "a-different-secret-0123456789abcdef" }).handle,
      "alice-token",
    );
    const flipped = `${uuid}.${mac.startsWith("A") ? "B" : "A"}${mac.slice(1)}`;
    server.calls.length = 0;
    const restarted = wrapper(server);

    const refused: [string, string][] = [
      ["a made-up word", "caller-invented-session"],
      ["a bare UUID, as older versions issued", uuid],
      ["a well-formed id with a made-up signature", `${uuid}.${"A".repeat(43)}`],
      [
        "a fresh UUID with another session's signature",
        `123e4567-e89b-42d3-a456-42661417abcd.${mac}`,
      ],
      ["one character of the signature changed", flipped],
      ["a truncated signature", `${uuid}.${mac.slice(0, 20)}`],
      ["an empty signature", `${uuid}.`],
      ["the signature alone", mac],
      ["extra text after the id", `${issued}x`],
      ["extra text before the id", `x${issued}`],
      ["an uppercase id", issued.toUpperCase()],
      ["a path", "../../etc/passwd"],
      ["a very long value", "x".repeat(8_192)],
      ["an id another wrapper issued with the same secret", elsewhere],
      ["an id issued under another secret", otherSecret],
    ];
    for (const [what, session] of refused) {
      const response = await restarted.handle(
        post("alice-token", session, call(3, "search_query")),
      );
      expect({ what, status: response.status, body: await response.json() }).toEqual({
        what,
        status: 404,
        body: { jsonrpc: "2.0", id: 3, error: EXPIRED },
      });
    }
    expect(server.calls).toHaveLength(0);
    expect(adoptions()).toHaveLength(0);

    // The id it did issue is still good.
    expect(
      (await restarted.handle(post("alice-token", issued, call(4, "search_query")))).status,
    ).toBe(200);
  });

  test("is not resumed by a wrapper without a lasting secret, which answers at once", async () => {
    const server = upstream();
    const session = await openSession(wrapper(server, { secret: null }).handle, "alice-token");
    server.calls.length = 0;
    const restarted = wrapper(server, { secret: null });

    const response = await restarted.handle(
      post("alice-token", session, call(9, "search_reindex")),
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 9, error: EXPIRED });
    expect(server.calls).toHaveLength(0);

    // A new session works as usual.
    const fresh = await openSession(restarted.handle, "alice-token");
    expect(
      (await restarted.handle(post("alice-token", fresh, call(10, "search_query")))).status,
    ).toBe(200);
  });

  test("counts against the per-caller and total limits, and expires when idle", async () => {
    const server = upstream();
    let clock = 1_000;
    const before = wrapper(server);
    const alices = [
      await openSession(before.handle, "alice-token"),
      await openSession(before.handle, "alice-token"),
      await openSession(before.handle, "alice-token"),
      await openSession(before.handle, "alice-token"),
    ];
    const bobs = [
      await openSession(before.handle, "bob-token"),
      await openSession(before.handle, "bob-token"),
    ];
    const restarted = wrapper(server, {
      maxSessions: 3,
      maxSessionsPerPrincipal: 2,
      now: () => clock,
      sessionIdleTtlMs: 60_000,
    });
    const use = async (token: string, session: string) =>
      (await restarted.handle(post(token, session, call(1, "search_query")))).status;
    const held = (subject: string, session: string) => {
      try {
        restarted.transport.assertSession(session, `https://identity.example.com\n${subject}`);
        return true;
      } catch {
        return false;
      }
    };

    // A caller never holds more than its limit: resuming a third session drops its oldest.
    expect(await use("alice-token", alices[0] ?? "")).toBe(200);
    clock += 1;
    expect(await use("alice-token", alices[1] ?? "")).toBe(200);
    clock += 1;
    expect(await use("alice-token", alices[2] ?? "")).toBe(200);
    expect(alices.slice(0, 3).map((id) => held("alice", id))).toEqual([false, true, true]);

    // The total limit holds across callers: Alice holds two, Bob takes the third, and a fourth
    // session is refused.
    expect(await use("bob-token", bobs[0] ?? "")).toBe(200);
    const refused = await restarted.handle(
      post("bob-token", bobs[1] ?? "", call("over", "search_query")),
    );
    expect(refused.status).toBe(404);
    expect(await refused.json()).toEqual({ jsonrpc: "2.0", id: "over", error: EXPIRED });
    expect([
      held("alice", alices[1] ?? ""),
      held("alice", alices[2] ?? ""),
      held("bob", bobs[0] ?? ""),
    ]).toEqual([true, true, true]);
    expect(held("bob", bobs[1] ?? "")).toBe(false);

    // A resumed session that is not used expires like any other.
    clock += 61_000;
    expect(await use("alice-token", alices[3] ?? "")).toBe(200);
    expect(held("alice", alices[2] ?? "")).toBe(false);
  });

  test("answers a notification, a call without an id and a missing session id at once", async () => {
    const server = upstream();
    const session = await openSession(wrapper(server).handle, "alice-token");
    server.calls.length = 0;
    const restarted = wrapper(server);

    // A notification on a session that can be resumed is accepted, as on a known session.
    const accepted = await restarted.handle(
      post("alice-token", session, { method: "notifications/initialized" }),
    );
    expect(accepted.status).toBe(202);

    // On a session that cannot be resumed there is no request id to answer to: the HTTP status
    // carries the answer and the body's id is null.
    const refused = await restarted.handle(
      post("bob-token", session, { method: "notifications/initialized" }),
    );
    expect(refused.status).toBe(404);
    expect(await refused.json()).toEqual({ jsonrpc: "2.0", id: null, error: EXPIRED });

    const withoutId = await restarted.handle(
      post("bob-token", session, call(undefined, "search_query")),
    );
    expect(withoutId.status).toBe(404);
    expect(await withoutId.json()).toEqual({ jsonrpc: "2.0", id: null, error: EXPIRED });

    // No session id at all is a malformed request, answered with the request's id.
    const missing = await restarted.handle(post("alice-token", undefined, call(5, "search_query")));
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({
      jsonrpc: "2.0",
      id: 5,
      error: { code: -32000, message: "MCP session ID is required" },
    });

    // Closing a session this process does not hold resumes nothing, even for its owner.
    const unopened = await openSession(wrapper(server).handle, "alice-token");
    const closed = await restarted.handle(
      new Request("http://wrapper.test/mcp", {
        method: "DELETE",
        headers: { authorization: "Bearer alice-token", "mcp-session-id": unopened },
      }),
    );
    expect(closed.status).toBe(404);
    expect(server.calls).toHaveLength(0);
  });
});

describe("session ids", () => {
  const principal = "https://identity.example.com\nalice";

  test("verify only for the wrapper, secret and caller they were issued under", () => {
    const ids = createSessionIds({ wrapper: "jira", secret: SECRET });
    const id = ids.issue(principal);
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/,
    );
    expect(ids.issue(principal)).not.toBe(id);
    // The same secret in a restarted process verifies it.
    expect(createSessionIds({ wrapper: "jira", secret: SECRET }).verify(id, principal)).toBe(true);
    expect(ids.verify(id, "https://identity.example.com\nbob")).toBe(false);
    expect(ids.verify(id, "https://other-issuer.example.com\nalice")).toBe(false);
    expect(createSessionIds({ wrapper: "other", secret: SECRET }).verify(id, principal)).toBe(
      false,
    );
    expect(createSessionIds({ wrapper: "jira", secret: `${SECRET}x` }).verify(id, principal)).toBe(
      false,
    );
    // A principal or wrapper name that contains the separator cannot be made to collide with another pair.
    const joined = createSessionIds({ wrapper: "a", secret: SECRET }).issue("b\nc");
    expect(createSessionIds({ wrapper: "a\nb", secret: SECRET }).verify(joined, "c")).toBe(false);
  });

  test("verify in exactly one spelling", () => {
    const ids = createSessionIds({ wrapper: "jira", secret: SECRET });
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    // The last character of the signature carries unused bits; every other final character,
    // including the ones that decode to the same bytes, must be refused.
    for (let round = 0; round < 8; round += 1) {
      const id = ids.issue(principal);
      const accepted = Array.from(alphabet).filter((last) =>
        ids.verify(`${id.slice(0, -1)}${last}`, principal),
      );
      expect(accepted).toEqual([id.slice(-1)]);
    }
  });

  test("from a wrapper without a secret verify in that process only", () => {
    const ids = createSessionIds({ wrapper: "search" });
    const id = ids.issue(principal);
    expect(ids.verify(id, principal)).toBe(true);
    expect(createSessionIds({ wrapper: "search" }).verify(id, principal)).toBe(false);
  });

  test("never contain or equal the secret, and nothing verifies for a malformed id", () => {
    const ids = createSessionIds({ wrapper: "jira", secret: SECRET });
    const id = ids.issue(principal);
    expect(id).not.toContain(SECRET);
    expect(id).not.toContain(Buffer.from(SECRET).toString("base64url"));
    for (const malformed of [
      "",
      ".",
      "x.y",
      id.slice(0, -1),
      `${id}=`,
      id.replace(".", ":"),
      `${id}.${id}`,
    ]) {
      expect(ids.verify(malformed, principal)).toBe(false);
    }
  });
});

describe("resuming a session in the transports", () => {
  const known = "session-this-process-issued";
  const resumed = "session-the-proxy-verified";
  const transports: [string, () => GenericUpstreamTransport][] = [
    [
      "http",
      () => createHttpUpstreamTransport({ transport: "http", url: "https://mcp.example.com/mcp" }),
    ],
    [
      "stdio",
      () =>
        createStdioUpstreamTransport({ transport: "stdio", command: "/bin/false", args: [] }, {}),
    ],
  ];

  test.each(transports)(
    "%s: a known session, a resumed one, and another caller's",
    (_name, create) => {
      const transport = create();
      transport.issueSession({ id: known, principalKey: "issuer\nalice" });
      expect(transport.resumeSession?.({ id: known, principalKey: "issuer\nalice" })).toBe("known");
      expect(() => transport.resumeSession?.({ id: known, principalKey: "issuer\nbob" })).toThrow();
      expect(transport.resumeSession?.({ id: resumed, principalKey: "issuer\nbob" })).toBe(
        "resumed",
      );
      expect(transport.resumeSession?.({ id: resumed, principalKey: "issuer\nbob" })).toBe("known");
      expect(() =>
        transport.resumeSession?.({ id: resumed, principalKey: "issuer\nalice" }),
      ).toThrow();
    },
  );
});
