import { describe, expect, test } from "bun:test";

import { loadGenericToolCatalog, type GenericWrapperDescriptor } from "./descriptor";
import { JIRA_REST_CATALOG_IDS, createJiraRestToolExecutor } from "./jira-rest";
import { markdownDocument } from "./markdown-adf";
import { toolErrorBody } from "../../../test/support/tool-error";

const descriptor: GenericWrapperDescriptor = {
  schemaVersion: "mcp-gateway.generic-wrapper/v1",
  name: "jira",
  toolPrefix: "jira",
  catalogPath: "/app/servers/generic-wrapper/catalog/jira/read-only.yaml",
  lifecycleRoutes: true,
  hideToolsUntilConnected: false,
  lifecycleToolNames: { start: "oauth_start", status: "oauth_status" },
  upstream: { transport: "http", url: "https://mcp.atlassian.com/v2/mcp?tools=all" },
  credential: {
    mode: "per_user_oauth",
    providerId: "jira",
    authorizationUrl: "https://auth.atlassian.com/authorize",
    tokenUrl: "https://auth.atlassian.com/oauth/token",
    userInfoUrl: "https://api.atlassian.com/oauth/token/accessible-resources",
    redirectUri: "http://127.0.0.1:28080/oauth/jira/callback",
    scopes: ["read:jira-user", "read:jira-work", "offline_access"],
    clientIdEnv: "JIRA_OAUTH_CLIENT_ID",
    clientSecretEnv: "JIRA_OAUTH_CLIENT_SECRET",
    encryptionKeyEnv: "JIRA_TOKEN_ENCRYPTION_KEY",
    tokenStoreDsnEnv: "TOKEN_STORE_DSN",
    identity: { mode: "atlassian_jira_asserted_email", siteUrl: "https://site.atlassian.net" },
  },
  serverInfo: { name: "jira-wrapper", version: "1" },
  sessions: { maxTotal: 4, maxPerPrincipal: 2, idleTtlMs: 60_000 },
};

const catalog = loadGenericToolCatalog(
  "servers/generic-wrapper/catalog/jira/read-only.yaml",
  "jira",
);
const credential = {
  header: "authorization",
  value: "Bearer secret-token",
  rawValue: "secret-token",
};

function tool(name: string) {
  const found = catalog.tools.find((entry) => entry.exposedName === name);
  if (!found) throw new Error(`Missing test tool ${name}`);
  return found;
}

describe("Jira REST tools", () => {
  test("logs one sanitized structured line for successful and refused upstream calls", async () => {
    const logs: string[] = [];
    const responses = [
      Response.json({ issues: [{ id: "response-account-id", fields: {} }] }),
      Response.json({ error: "sensitive-response-body" }, { status: 403 }),
    ];
    const execute = createJiraRestToolExecutor(
      descriptor,
      (input) => {
        const url = input instanceof Request ? input.url : input.toString();
        return Promise.resolve(
          url.endsWith("/accessible-resources")
            ? Response.json([{ id: "sensitive-cloud-id", url: "https://site.atlassian.net" }])
            : (responses.shift() ?? new Response(null, { status: 500 })),
        );
      },
      (line) => logs.push(line),
    );
    const search = tool("jira_search_issues");
    const arguments_ = { jql: "project = SENSITIVE_QUERY", maxResults: 2 };

    expect(
      await execute({ id: 1, tool: search, arguments: arguments_, credential }),
    ).toHaveProperty("status", 200);
    expect(logs).toHaveLength(1);
    expect(
      await execute({ id: 2, tool: search, arguments: arguments_, credential }),
    ).toHaveProperty("status", 403);
    expect(logs).toHaveLength(2);

    const events = logs.map(parseLogLine);
    expect(events[0]).toMatchObject({
      type: "mcp_gw_jira_upstream_request",
      tool: "jira_search_issues",
      status: 200,
      errorClass: "none",
    });
    expect(events[1]).toMatchObject({
      type: "mcp_gw_jira_upstream_request",
      tool: "jira_search_issues",
      status: 403,
      errorClass: "provider_permission_denied",
    });
    for (const event of events) {
      expect(Object.keys(event).sort()).toEqual(
        ["durationMs", "errorClass", "requestId", "status", "tool", "type"].sort(),
      );
      expect(typeof event.durationMs).toBe("number");
      expect(String(event.requestId)).toMatch(/^[0-9a-f-]{36}$/);
    }
    for (const line of logs) {
      expect(line).not.toContain("secret-token");
      expect(line).not.toContain("SENSITIVE_QUERY");
      expect(line).not.toContain("sensitive-response-body");
      expect(line).not.toContain("response-account-id");
      expect(line).not.toContain("sensitive-cloud-id");
    }
  });

  test("binds all three tools to the configured cloud and returns only fixed fields", async () => {
    const requests: Request[] = [];
    const execute = createJiraRestToolExecutor(descriptor, (input, init) => {
      const request =
        input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
      requests.push(request);
      if (request.url.endsWith("/accessible-resources")) {
        return Promise.resolve(
          Response.json([{ id: "cloud-123", url: "https://site.atlassian.net/", extra: "drop" }]),
        );
      }
      if (request.url.includes("/myself")) {
        return Promise.resolve(
          Response.json({ accountId: "a1", displayName: "User", active: true, secret: "drop" }),
        );
      }
      const issue = {
        id: "10001",
        key: "EX-1",
        fields: {
          summary: "Example",
          status: { id: "1", name: "Open", extra: "drop" },
          issuetype: { id: "2", name: "Task", iconUrl: "drop" },
          priority: { id: "3", name: "drop" },
          labels: ["safe"],
          updated: "drop",
          description: { type: "doc", version: 1, content: [], extra: "drop" },
        },
        extra: "drop",
      };
      return Promise.resolve(
        Response.json(request.url.includes("/search/jql") ? { issues: [issue] } : issue),
      );
    });

    const calls = [
      ["jira_get_current_user", {}],
      ["jira_search_issues", { jql: "project = EX", maxResults: 2 }],
      ["jira_get_issue", { issueKey: "EX-1" }],
      ["jira_get_issue", { issueKey: "10001" }],
    ] as const;
    for (const [name, args] of calls) {
      const response = await execute({ id: 1, tool: tool(name), arguments: args, credential });
      const text = await response.text();
      expect(text).not.toContain("secret-token");
      expect(text).not.toContain("drop");
    }

    expect(requests.map((request) => request.url)).toEqual([
      "https://api.atlassian.com/oauth/token/accessible-resources",
      "https://api.atlassian.com/ex/jira/cloud-123/rest/api/3/myself",
      "https://api.atlassian.com/oauth/token/accessible-resources",
      "https://api.atlassian.com/ex/jira/cloud-123/rest/api/3/search/jql?jql=project+%3D+EX&maxResults=2&fields=summary%2Cstatus%2Cassignee%2Cissuetype%2Clabels",
      "https://api.atlassian.com/oauth/token/accessible-resources",
      "https://api.atlassian.com/ex/jira/cloud-123/rest/api/3/issue/EX-1?fields=summary%2Cstatus%2Cassignee%2Cdescription%2Clabels%2Cissuetype%2Cparent%2Cissuelinks%2CfixVersions",
      "https://api.atlassian.com/oauth/token/accessible-resources",
      "https://api.atlassian.com/ex/jira/cloud-123/rest/api/3/issue/10001?fields=summary%2Cstatus%2Cassignee%2Cdescription%2Clabels%2Cissuetype%2Cparent%2Cissuelinks%2CfixVersions",
    ]);
    expect(
      requests.every((request) => request.headers.get("authorization") === "Bearer secret-token"),
    ).toBeTrue();
  });

  test("returns only the assignee account ID and display name from read tools", async () => {
    const assigned = {
      id: "10001",
      key: "EX-1",
      fields: {
        summary: "Example",
        status: { id: "1", name: "Open" },
        assignee: {
          accountId: "account-1",
          displayName: "Alice",
          emailAddress: "alice@example.com",
          avatarUrls: { "48x48": "https://avatar.example.com/drop" },
          active: true,
          timeZone: "drop",
        },
      },
    };
    const unassigned = {
      id: "10002",
      key: "EX-2",
      fields: { summary: "Other", status: { id: "1", name: "Open" }, assignee: null },
    };
    const execute = createJiraRestToolExecutor(descriptor, (input) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/accessible-resources")) {
        return Promise.resolve(
          Response.json([{ id: "cloud-123", url: "https://site.atlassian.net/" }]),
        );
      }
      if (url.includes("/search/jql")) {
        return Promise.resolve(Response.json({ issues: [assigned, unassigned] }));
      }
      return Promise.resolve(Response.json(url.includes("/issue/EX-2") ? unassigned : assigned));
    });
    const structured = async (name: string, args: Record<string, unknown>) => {
      const response = await execute({ id: 1, tool: tool(name), arguments: args, credential });
      const text = await response.clone().text();
      expect(text).not.toContain("alice@example.com");
      expect(text).not.toContain("drop");
      return ((await response.json()) as { result: { structuredContent: unknown } }).result
        .structuredContent;
    };
    const expectedAssigned = {
      id: "10001",
      key: "EX-1",
      fields: {
        summary: "Example",
        status: { id: "1", name: "Open" },
        assignee: { accountId: "account-1", displayName: "Alice" },
      },
    };
    const expectedUnassigned = {
      id: "10002",
      key: "EX-2",
      fields: { summary: "Other", status: { id: "1", name: "Open" }, assignee: null },
    };

    expect(await structured("jira_get_issue", { issueKey: "EX-1" })).toEqual(expectedAssigned);
    expect(await structured("jira_get_issue", { issueKey: "EX-2" })).toEqual(expectedUnassigned);
    expect(await structured("jira_search_issues", { jql: "project = EX" })).toEqual({
      issues: [expectedAssigned, expectedUnassigned],
    });
  });

  test("refuses caller routing fields before REST and fails closed on site resolution", async () => {
    let calls = 0;
    const issueTool = tool("jira_get_issue");
    const noRouting = createJiraRestToolExecutor(descriptor, () => {
      calls += 1;
      return Promise.resolve(
        Response.json([
          { id: "cloud-1", url: "https://site.atlassian.net" },
          { id: "cloud-2", url: "https://site.atlassian.net/" },
        ]),
      );
    });
    const refused = await noRouting({
      id: 2,
      tool: issueTool,
      arguments: {
        issueKey: "EX-1",
        cloudId: "other",
        site: "other",
        host: "evil.example",
        path: "/rest/api/3/issue/EX-1",
        url: "https://evil.example",
      },
      credential,
    });
    expect(await toolErrorBody(refused)).toMatchObject({
      result: { structuredContent: { error: "invalid_arguments" } },
    });
    expect(calls).toBe(0);

    for (const issueKey of ["..", ".", "ABC-1/../x", "abc"]) {
      const invalidIssue = await noRouting({
        id: 3,
        tool: issueTool,
        arguments: { issueKey },
        credential,
      });
      expect(await toolErrorBody(invalidIssue)).toMatchObject({
        result: { structuredContent: { error: "invalid_arguments" } },
      });
    }
    expect(calls).toBe(0);

    const search = tool("jira_search_issues");
    const unbounded = await noRouting({
      id: 3,
      tool: search,
      arguments: { jql: "order by created DESC" },
      credential,
    });
    expect(await toolErrorBody(unbounded)).toMatchObject({
      result: {
        content: [{ text: "JQL must include a search restriction" }],
        structuredContent: { error: "unbounded_jql" },
      },
    });
    expect(calls).toBe(0);

    expect(
      noRouting({ id: 4, tool: issueTool, arguments: { issueKey: "EX-1" }, credential }),
    ).rejects.toThrow("Configured Jira site is not authorized");
    expect(calls).toBe(1);

    let missingCalls = 0;
    const missingSite = createJiraRestToolExecutor(descriptor, () => {
      missingCalls += 1;
      return Promise.resolve(
        Response.json([{ id: "other-cloud", url: "https://other.atlassian.net" }]),
      );
    });
    expect(
      missingSite({ id: 5, tool: issueTool, arguments: { issueKey: "EX-1" }, credential }),
    ).rejects.toThrow("Configured Jira site is not authorized");
    expect(missingCalls).toBe(1);
  });
});

function parseLogLine(line: string): Record<string, unknown> {
  const value: unknown = JSON.parse(line);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected a structured Jira request log line");
  }
  return value as Record<string, unknown>;
}

describe("Jira REST write tools", () => {
  const writeDescriptor: GenericWrapperDescriptor = {
    ...descriptor,
    catalogPath: "/app/servers/generic-wrapper/catalog/jira/read-write.yaml",
    credential: {
      ...descriptor.credential,
      scopes: ["read:jira-user", "read:jira-work", "write:jira-work", "offline_access"],
    } as GenericWrapperDescriptor["credential"],
  };
  const writeCatalog = loadGenericToolCatalog(
    "servers/generic-wrapper/catalog/jira/read-write.yaml",
    "jira",
  );

  function writeTool(name: string) {
    const found = writeCatalog.tools.find((entry) => entry.exposedName === name);
    if (!found) throw new Error(`Missing test tool ${name}`);
    return found;
  }

  interface RecordedRequest {
    method: string;
    url: string;
    contentType: string | null;
    body: unknown;
  }

  function recordingExecutor(reply: (request: Request) => Response) {
    const requests: RecordedRequest[] = [];
    const execute = createJiraRestToolExecutor(writeDescriptor, async (input, init) => {
      const request =
        input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
      if (request.url.endsWith("/accessible-resources")) {
        return Response.json([{ id: "cloud-123", url: "https://site.atlassian.net/" }]);
      }
      const text = await request.clone().text();
      requests.push({
        method: request.method,
        url: request.url,
        contentType: request.headers.get("content-type"),
        body: text ? JSON.parse(text) : undefined,
      });
      expect(request.headers.get("authorization")).toBe("Bearer secret-token");
      expect(request.redirect).toBe("error");
      return reply(request);
    });
    return { execute, requests };
  }

  async function structured(response: Response): Promise<unknown> {
    const body = (await response.json()) as { result?: { structuredContent?: unknown } };
    return body.result?.structuredContent;
  }

  const base = "https://api.atlassian.com/ex/jira/cloud-123/rest/api/3";

  test("sends each write to the configured site and returns only what the agent needs next", async () => {
    const { execute, requests } = recordingExecutor((request) => {
      if (request.method === "POST" && request.url === `${base}/issue`) {
        return Response.json(
          { id: "10002", key: "EX-2", self: `${base}/issue/10002`, extra: "drop" },
          { status: 201 },
        );
      }
      if (request.method === "POST" && request.url.endsWith("/comment")) {
        return Response.json(
          { id: "20001", self: "drop", author: { emailAddress: "drop" } },
          { status: 201 },
        );
      }
      if (request.method === "GET" && request.url.endsWith("/transitions")) {
        return Response.json({
          expand: "drop",
          transitions: [
            {
              id: "31",
              name: "Done",
              to: { id: "3", name: "Done", self: "drop" },
              hasScreen: false,
              fields: { secret: "drop" },
            },
          ],
        });
      }
      return new Response(null, { status: 204 });
    });

    const calls: [string, Record<string, unknown>, unknown][] = [
      [
        "jira_create_issue",
        { projectKey: "EX", issueType: "Task", summary: "New work", description: "One\n\nTwo" },
        { id: "10002", key: "EX-2", url: "https://site.atlassian.net/browse/EX-2" },
      ],
      [
        "jira_add_comment",
        { issueKey: "EX-2", body: "Looks good" },
        { issueKey: "EX-2", commentId: "20001" },
      ],
      [
        "jira_list_transitions",
        { issueKey: "EX-2" },
        { transitions: [{ id: "31", name: "Done", to: { id: "3", name: "Done" } }] },
      ],
      [
        "jira_transition_issue",
        { issueKey: "EX-2", transitionId: "31" },
        { issueKey: "EX-2", transitionId: "31" },
      ],
      [
        "jira_update_issue",
        { issueKey: "EX-2", summary: "Renamed" },
        { issueKey: "EX-2", updatedFields: ["summary"] },
      ],
      [
        "jira_assign_issue",
        { issueKey: "EX-2", accountId: "557058:abc-123" },
        { issueKey: "EX-2", accountId: "557058:abc-123" },
      ],
      [
        "jira_assign_issue",
        { issueKey: "EX-2", accountId: null },
        { issueKey: "EX-2", accountId: null },
      ],
    ];
    for (const [name, args, expected] of calls) {
      const response = await execute({ id: 9, tool: writeTool(name), arguments: args, credential });
      const text = await response.clone().text();
      expect(text).not.toContain("secret-token");
      expect(text).not.toContain("drop");
      expect(text).not.toContain("cloud-123");
      expect(await structured(response)).toEqual(expected);
    }

    const paragraph = (text: string) => ({
      type: "paragraph",
      content: [{ type: "text", text }],
    });
    expect(requests).toEqual([
      {
        method: "POST",
        url: `${base}/issue`,
        contentType: "application/json",
        body: {
          fields: {
            project: { key: "EX" },
            issuetype: { name: "Task" },
            summary: "New work",
            description: {
              type: "doc",
              version: 1,
              content: [paragraph("One"), { type: "paragraph" }, paragraph("Two")],
            },
          },
        },
      },
      {
        method: "POST",
        url: `${base}/issue/EX-2/comment`,
        contentType: "application/json",
        body: { body: { type: "doc", version: 1, content: [paragraph("Looks good")] } },
      },
      { method: "GET", url: `${base}/issue/EX-2/transitions`, contentType: null, body: undefined },
      {
        method: "POST",
        url: `${base}/issue/EX-2/transitions`,
        contentType: "application/json",
        body: { transition: { id: "31" } },
      },
      {
        method: "PUT",
        url: `${base}/issue/EX-2`,
        contentType: "application/json",
        body: { fields: { summary: "Renamed" } },
      },
      {
        method: "PUT",
        url: `${base}/issue/EX-2/assignee`,
        contentType: "application/json",
        body: { accountId: "557058:abc-123" },
      },
      {
        method: "PUT",
        url: `${base}/issue/EX-2/assignee`,
        contentType: "application/json",
        body: { accountId: null },
      },
    ]);
  });

  test("replaces the whole description when an update sends one", async () => {
    const { execute, requests } = recordingExecutor(() => new Response(null, { status: 204 }));
    const response = await execute({
      id: 10,
      tool: writeTool("jira_update_issue"),
      arguments: { issueKey: "10002", summary: "S", description: "D" },
      credential,
    });

    expect(await structured(response)).toEqual({
      issueKey: "10002",
      updatedFields: ["summary", "description"],
    });
    expect(requests[0]?.body).toEqual({
      fields: {
        summary: "S",
        description: {
          type: "doc",
          version: 1,
          content: [{ type: "paragraph", content: [{ type: "text", text: "D" }] }],
        },
      },
    });
  });

  test("sends a Markdown description as rich text by default, and as literal text when asked", async () => {
    const { execute, requests } = recordingExecutor((request) =>
      request.method === "POST"
        ? Response.json({ id: "10009", key: "EX-9" }, { status: 201 })
        : new Response(null, { status: 204 }),
    );
    const markdown = "# Plan\n- **Topic:** rollout\n[unsafe](javascript:alert(1))";
    const rich = {
      type: "doc",
      version: 1,
      content: [
        { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Plan" }] },
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    { type: "text", text: "Topic:", marks: [{ type: "strong" }] },
                    { type: "text", text: " rollout" },
                  ],
                },
              ],
            },
          ],
        },
        { type: "paragraph", content: [{ type: "text", text: "[unsafe](javascript:alert(1))" }] },
      ],
    };
    const literal = {
      type: "doc",
      version: 1,
      content: markdown
        .split("\n")
        .map((line) => ({ type: "paragraph", content: [{ type: "text", text: line }] })),
    };
    const create = { projectKey: "EX", issueType: "Task", summary: "S", description: markdown };
    const calls: [string, Record<string, unknown>][] = [
      ["jira_create_issue", create],
      ["jira_create_issue", { ...create, descriptionFormat: "markdown" }],
      ["jira_create_issue", { ...create, descriptionFormat: "text" }],
      ["jira_update_issue", { issueKey: "EX-9", description: markdown }],
      ["jira_update_issue", { issueKey: "EX-9", description: markdown, descriptionFormat: "text" }],
    ];
    for (const [name, args] of calls) {
      await execute({ id: 30, tool: writeTool(name), arguments: args, credential });
    }

    expect(
      requests.map(
        (request) => (request.body as { fields: { description: unknown } }).fields.description,
      ),
    ).toEqual([rich, rich, literal, rich, literal]);
    // The format is not a Jira field and is never sent.
    expect(JSON.stringify(requests.map((request) => request.body))).not.toContain(
      "descriptionFormat",
    );
  });

  test("reads a description written from Markdown back as plain text with nothing lost", async () => {
    const markdown = [
      "# Plan",
      "Do **this** then [that](https://example.test/x).",
      "- one",
      "  1. inner",
      "> quoted",
      "```sh",
      "ls -la",
      "```",
      "| Name | Value |",
      "|---|---|",
      "| a | 1 |",
    ].join("\n");
    const { execute } = recordingExecutor(() =>
      Response.json({ id: "1", key: "EX-1", fields: { description: markdownDocument(markdown) } }),
    );
    const read = (await structured(
      await execute({
        id: 32,
        tool: writeTool("jira_get_issue"),
        arguments: { issueKey: "EX-1" },
        credential,
      }),
    )) as { fields: { description: string } };

    expect(read.fields.description).toBe(
      [
        "Plan",
        "Do this then that.",
        "- one\n1. inner",
        "quoted",
        "ls -la",
        "Name | Value\na | 1",
      ].join("\n"),
    );
  });

  test("writes text read from Jira back unchanged when the format is text", async () => {
    // What a read returns for a description holding code, a path and a pattern: plain text, one line each.
    const lines = [
      "# comment, not a heading",
      "- flag, not a list",
      "a*b*c __init__ and `ticks`",
      "C:\\Users\\.config and \\\\server\\share",
      "\\d+\\.\\d+",
      "",
      "> quoted | cell | [x](javascript:alert(1))",
    ];
    const stored = {
      type: "doc",
      version: 1,
      content: lines.map((line) =>
        line
          ? { type: "paragraph", content: [{ type: "text", text: line }] }
          : { type: "paragraph" },
      ),
    };
    const { execute, requests } = recordingExecutor((request) =>
      request.method === "GET"
        ? Response.json({ id: "1", key: "EX-1", fields: { description: stored } })
        : new Response(null, { status: 204 }),
    );
    const read = (await structured(
      await execute({
        id: 33,
        tool: writeTool("jira_get_issue"),
        arguments: { issueKey: "EX-1" },
        credential,
      }),
    )) as { fields: { description: string } };
    expect(read.fields.description).toBe(lines.join("\n"));

    await execute({
      id: 34,
      tool: writeTool("jira_update_issue"),
      arguments: {
        issueKey: "EX-1",
        description: read.fields.description,
        descriptionFormat: "text",
      },
      credential,
    });
    expect(requests.at(-1)?.body).toEqual({ fields: { description: stored } });
  });

  test("refuses an unknown description format, a format without a description, and an over-long description", async () => {
    let calls = 0;
    const execute = createJiraRestToolExecutor(writeDescriptor, () => {
      calls += 1;
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const create = { projectKey: "EX", issueType: "Task", summary: "S" };
    const refusals: [string, Record<string, unknown>][] = [
      ["jira_create_issue", { ...create, description: "D", descriptionFormat: "html" }],
      ["jira_create_issue", { ...create, description: "D", descriptionFormat: "adf" }],
      ["jira_create_issue", { ...create, description: "D", descriptionFormat: 1 }],
      ["jira_create_issue", { ...create, descriptionFormat: "markdown" }],
      ["jira_update_issue", { issueKey: "EX-1", summary: "S", descriptionFormat: "text" }],
      ["jira_update_issue", { issueKey: "EX-1", descriptionFormat: "markdown" }],
      ["jira_update_issue", { issueKey: "EX-1", description: "D", descriptionFormat: "" }],
      // The size limit is on the Markdown as written, before conversion.
      ["jira_create_issue", { ...create, description: `# ${"x".repeat(32_000)}` }],
      ["jira_update_issue", { issueKey: "EX-1", description: "*".repeat(32_001) }],
      // A document is not accepted in place of text.
      ["jira_update_issue", { issueKey: "EX-1", description: { type: "doc", content: [] } }],
    ];
    for (const [name, args] of refusals) {
      const response = await execute({
        id: 31,
        tool: writeTool(name),
        arguments: args,
        credential,
      });
      expect({ name, args, result: await structured(response) }).toEqual({
        name,
        args,
        result: { error: "invalid_arguments", message: "Invalid tool arguments" },
      });
    }
    expect(calls).toBe(0);
  });

  test("refuses invalid or extra write arguments before any provider request", async () => {
    let calls = 0;
    const execute = createJiraRestToolExecutor(writeDescriptor, () => {
      calls += 1;
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const refusals: [string, Record<string, unknown>][] = [
      ["jira_create_issue", { projectKey: "EX", issueType: "Task" }],
      ["jira_create_issue", { projectKey: "ex", issueType: "Task", summary: "S" }],
      ["jira_create_issue", { projectKey: "EX", issueType: " ", summary: "S" }],
      ["jira_create_issue", { projectKey: "EX", issueType: "Task", summary: "x".repeat(256) }],
      ["jira_create_issue", { projectKey: "EX", issueType: "Task", summary: "S", cloudId: "x" }],
      [
        "jira_create_issue",
        { projectKey: "EX", issueType: "Task", summary: "S", fields: { labels: ["x"] } },
      ],
      ["jira_add_comment", { issueKey: "EX-1" }],
      ["jira_add_comment", { issueKey: "../x", body: "B" }],
      ["jira_add_comment", { issueKey: "EX-1", body: "x".repeat(32_001) }],
      ["jira_list_transitions", { issueKey: "EX-1/../x" }],
      ["jira_transition_issue", { issueKey: "EX-1", transitionId: "abc" }],
      ["jira_transition_issue", { issueKey: "EX-1", transitionId: 31 }],
      ["jira_update_issue", { issueKey: "EX-1" }],
      ["jira_update_issue", { issueKey: "EX-1", summary: "S", priority: { name: "High" } }],
      ["jira_update_issue", { issueKey: "EX-1", summary: "" }],
      ["jira_assign_issue", { issueKey: "EX-1" }],
      ["jira_assign_issue", { issueKey: "EX-1", accountId: "a b" }],
      ["jira_assign_issue", { issueKey: "EX-1", accountId: 7 }],
    ];
    for (const [name, args] of refusals) {
      const response = await execute({
        id: 11,
        tool: writeTool(name),
        arguments: args,
        credential,
      });
      expect({ name, args, result: await structured(response) }).toEqual({
        name,
        args,
        result: { error: "invalid_arguments", message: "Invalid tool arguments" },
      });
    }
    expect(calls).toBe(0);
  });

  test("returns a sanitized failure for a refused write without copying the provider body", async () => {
    const { execute } = recordingExecutor(() =>
      Response.json({ errorMessages: ["secret detail"] }, { status: 400 }),
    );
    const response = await execute({
      id: 12,
      tool: writeTool("jira_add_comment"),
      arguments: { issueKey: "EX-1", body: "B" },
      credential,
    });

    expect(response.status).toBe(400);
    expect(await response.text()).toBe("");
  });

  const doc = (...content: unknown[]) => ({ type: "doc", version: 1, content });
  const para = (...content: unknown[]) => ({ type: "paragraph", content });
  const text = (value: string) => ({ type: "text", text: value, marks: [{ type: "strong" }] });

  test("returns an issue's description as plain text with its labels, type, parent and links", async () => {
    const { execute, requests } = recordingExecutor(() =>
      Response.json({
        id: "10001",
        key: "EX-1",
        self: "drop",
        fields: {
          summary: "Finding",
          status: { id: "1", name: "Open", statusCategory: "drop" },
          assignee: null,
          description: doc(
            { type: "heading", attrs: { level: 2 }, content: [text("Title")] },
            para(text("Line one"), { type: "hardBreak" }, text("line two")),
            para(),
            {
              type: "bulletList",
              content: [
                { type: "listItem", content: [para(text("first"))] },
                { type: "listItem", content: [para(text("second"))] },
              ],
            },
            para({ type: "mention", attrs: { id: "drop", text: "@Alice" } }, text(" done")),
          ),
          labels: ["finding", "security"],
          issuetype: { id: "10002", name: "Bug", iconUrl: "drop" },
          parent: {
            id: "10000",
            key: "EX-0",
            self: "drop",
            fields: { summary: "Epic", status: { id: "1", name: "Open" }, priority: "drop" },
          },
          issuelinks: [
            {
              id: "500",
              self: "drop",
              type: {
                id: "10003",
                name: "Relates",
                inward: "relates to",
                outward: "relates to",
                self: "drop",
              },
              outwardIssue: {
                id: "10005",
                key: "EX-5",
                self: "drop",
                fields: { summary: "Other", status: { id: "3", name: "Done" }, priority: "drop" },
              },
            },
            {
              id: "501",
              type: { id: "10004", name: "Blocks", inward: "is blocked by", outward: "blocks" },
              inwardIssue: {
                id: "10006",
                key: "EX-6",
                fields: { summary: "Blocker", status: { id: "1", name: "Open" } },
              },
            },
          ],
        },
      }),
    );

    const response = await execute({
      id: 20,
      tool: writeTool("jira_get_issue"),
      arguments: { issueKey: "EX-1" },
      credential,
    });

    expect(await response.clone().text()).not.toContain("drop");
    expect(await structured(response)).toEqual({
      id: "10001",
      key: "EX-1",
      fields: {
        summary: "Finding",
        status: { id: "1", name: "Open" },
        assignee: null,
        description: "Title\nLine one\nline two\n\n- first\n- second\n@Alice done",
        labels: ["finding", "security"],
        issuetype: { id: "10002", name: "Bug" },
        parent: { id: "10000", key: "EX-0", summary: "Epic", status: { id: "1", name: "Open" } },
        issuelinks: [
          {
            id: "500",
            type: { name: "Relates", inward: "relates to", outward: "relates to" },
            direction: "outward",
            issue: {
              id: "10005",
              key: "EX-5",
              summary: "Other",
              status: { id: "3", name: "Done" },
            },
          },
          {
            id: "501",
            type: { name: "Blocks", inward: "is blocked by", outward: "blocks" },
            direction: "inward",
            issue: {
              id: "10006",
              key: "EX-6",
              summary: "Blocker",
              status: { id: "1", name: "Open" },
            },
          },
        ],
      },
    });
    expect(requests[0]?.url).toBe(
      `${base}/issue/EX-1?fields=summary%2Cstatus%2Cassignee%2Cdescription%2Clabels%2Cissuetype%2Cparent%2Cissuelinks%2CfixVersions`,
    );
  });

  test("returns a long description in full and round-trips the plain text create sends", async () => {
    const long = "x".repeat(40_000);
    const written = "One\n\nTwo";
    const { execute } = recordingExecutor((request) =>
      Response.json({
        id: "1",
        key: request.url.includes("EX-2") ? "EX-2" : "EX-1",
        fields: {
          description: request.url.includes("EX-2")
            ? doc(
                para({ type: "text", text: "One" }),
                { type: "paragraph" },
                para({ type: "text", text: "Two" }),
              )
            : doc(para({ type: "text", text: long })),
        },
      }),
    );
    const read = async (issueKey: string) =>
      (
        (await structured(
          await execute({
            id: 21,
            tool: writeTool("jira_get_issue"),
            arguments: { issueKey },
            credential,
          }),
        )) as { fields: { description: string } }
      ).fields.description;

    expect(await read("EX-1")).toBe(long);
    expect(await read("EX-2")).toBe(written);
  });

  test("searches with requested fields and passes the page token through both ways", async () => {
    const { execute, requests } = recordingExecutor((request) =>
      Response.json({
        issues: [
          {
            id: "10001",
            key: "EX-1",
            fields: {
              summary: "S",
              status: { id: "1", name: "Open" },
              issuetype: { id: "2", name: "Task" },
              labels: ["a"],
              priority: { id: "3", name: "High", iconUrl: "drop" },
            },
          },
        ],
        ...(request.url.includes("nextPageToken")
          ? { isLast: true }
          : { nextPageToken: "page-2", isLast: false }),
      }),
    );

    const first = await structured(
      await execute({
        id: 22,
        tool: writeTool("jira_search_issues"),
        arguments: { jql: "project = EX" },
        credential,
      }),
    );
    expect(first).toEqual({
      issues: [
        {
          id: "10001",
          key: "EX-1",
          fields: {
            summary: "S",
            status: { id: "1", name: "Open" },
            issuetype: { id: "2", name: "Task" },
            labels: ["a"],
          },
        },
      ],
      nextPageToken: "page-2",
    });

    const second = await structured(
      await execute({
        id: 23,
        tool: writeTool("jira_search_issues"),
        arguments: { jql: "project = EX", fields: ["priority", "labels"], nextPageToken: "page-2" },
        credential,
      }),
    );
    expect(second).toEqual({
      issues: [
        {
          id: "10001",
          key: "EX-1",
          fields: { priority: { id: "3", name: "High" }, labels: ["a"] },
        },
      ],
    });
    expect(requests.map((request) => request.url)).toEqual([
      `${base}/search/jql?jql=project+%3D+EX&maxResults=25&fields=summary%2Cstatus%2Cassignee%2Cissuetype%2Clabels`,
      `${base}/search/jql?jql=project+%3D+EX&maxResults=25&fields=priority%2Clabels&nextPageToken=page-2`,
    ]);
  });

  test("creates an issue with labels and a parent, and replaces labels on update", async () => {
    const { execute, requests } = recordingExecutor((request) =>
      request.method === "POST"
        ? Response.json({ id: "10007", key: "EX-7" }, { status: 201 })
        : new Response(null, { status: 204 }),
    );

    expect(
      await structured(
        await execute({
          id: 24,
          tool: writeTool("jira_create_issue"),
          arguments: {
            projectKey: "EX",
            issueType: "Bug",
            summary: "Finding",
            labels: ["finding", "run-42"],
            parent: "EX-10",
          },
          credential,
        }),
      ),
    ).toEqual({ id: "10007", key: "EX-7", url: "https://site.atlassian.net/browse/EX-7" });
    expect(
      await structured(
        await execute({
          id: 25,
          tool: writeTool("jira_update_issue"),
          arguments: { issueKey: "EX-7", labels: [] },
          credential,
        }),
      ),
    ).toEqual({ issueKey: "EX-7", updatedFields: ["labels"] });

    expect(requests.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      {
        method: "POST",
        url: `${base}/issue`,
        body: {
          fields: {
            project: { key: "EX" },
            issuetype: { name: "Bug" },
            summary: "Finding",
            labels: ["finding", "run-42"],
            parent: { key: "EX-10" },
          },
        },
      },
      { method: "PUT", url: `${base}/issue/EX-7`, body: { fields: { labels: [] } } },
    ]);
  });

  test("links issues, adds a deduplicated remote link, and reads issue types, fields and comments", async () => {
    const { execute, requests } = recordingExecutor((request) => {
      if (request.url.endsWith("/issueLink")) return new Response(null, { status: 201 });
      if (request.url.endsWith("/remotelink")) {
        return Response.json({ id: 9001, self: "drop" }, { status: 201 });
      }
      if (request.url.includes("/issuetypes/10002")) {
        return Response.json({
          startAt: 0,
          maxResults: 50,
          total: 2,
          fields: [
            {
              fieldId: "summary",
              key: "summary",
              name: "Summary",
              required: true,
              schema: { type: "string", system: "summary" },
              operations: "drop",
            },
            {
              fieldId: "labels",
              name: "Labels",
              required: false,
              schema: { type: "array", items: "string" },
              allowedValues: "drop",
            },
          ],
        });
      }
      if (request.url.includes("/issuetypes")) {
        return Response.json({
          startAt: 0,
          maxResults: 50,
          total: 1,
          issueTypes: [
            {
              id: "10002",
              name: "Bug",
              description: "A problem",
              subtask: false,
              iconUrl: "drop",
              self: "drop",
            },
          ],
        });
      }
      return Response.json({
        startAt: 0,
        maxResults: 100,
        total: 1,
        comments: [
          {
            id: "30001",
            self: "drop",
            author: { accountId: "account-1", displayName: "Alice", emailAddress: "drop" },
            body: doc(para(text("Still failing"))),
            created: "2026-12-01T10:00:00.000+0000",
            updated: "2026-12-01T10:00:00.000+0000",
            jsdPublic: "drop",
          },
        ],
      });
    });

    const calls: [string, Record<string, unknown>, unknown][] = [
      [
        "jira_create_issue_link",
        { type: "Blocks", inwardIssue: "EX-1", outwardIssue: "10005" },
        { type: "Blocks", inwardIssue: "EX-1", outwardIssue: "10005" },
      ],
      [
        "jira_add_remote_link",
        { issueKey: "EX-1", url: "https://git.example.test/pull/7", title: "Fix" },
        { issueKey: "EX-1", remoteLinkId: 9001 },
      ],
      [
        "jira_get_project_issue_types",
        { projectKey: "EX" },
        {
          projectKey: "EX",
          startAt: 0,
          maxResults: 50,
          total: 1,
          issueTypes: [{ id: "10002", name: "Bug", description: "A problem", subtask: false }],
        },
      ],
      [
        "jira_get_project_issue_types",
        { projectKey: "EX", issueTypeId: "10002", startAt: 50, maxResults: 200 },
        {
          projectKey: "EX",
          issueTypeId: "10002",
          startAt: 0,
          maxResults: 50,
          total: 2,
          fields: [
            { fieldId: "summary", name: "Summary", required: true, schema: { type: "string" } },
            {
              fieldId: "labels",
              name: "Labels",
              required: false,
              schema: { type: "array", items: "string" },
            },
          ],
        },
      ],
      [
        "jira_list_comments",
        { issueKey: "EX-1", startAt: 0, maxResults: 100 },
        {
          issueKey: "EX-1",
          startAt: 0,
          maxResults: 100,
          total: 1,
          comments: [
            {
              id: "30001",
              author: { accountId: "account-1", displayName: "Alice" },
              body: "Still failing",
              created: "2026-12-01T10:00:00.000+0000",
              updated: "2026-12-01T10:00:00.000+0000",
            },
          ],
        },
      ],
    ];
    for (const [name, args, expected] of calls) {
      const response = await execute({
        id: 26,
        tool: writeTool(name),
        arguments: args,
        credential,
      });
      expect(await response.clone().text()).not.toContain("drop");
      expect({ name, result: await structured(response) }).toEqual({ name, result: expected });
    }

    expect(requests.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      {
        method: "POST",
        url: `${base}/issueLink`,
        body: {
          type: { name: "Blocks" },
          inwardIssue: { key: "EX-1" },
          outwardIssue: { id: "10005" },
        },
      },
      {
        method: "POST",
        url: `${base}/issue/EX-1/remotelink`,
        body: {
          globalId: "https://git.example.test/pull/7",
          object: { url: "https://git.example.test/pull/7", title: "Fix" },
        },
      },
      { method: "GET", url: `${base}/issue/createmeta/EX/issuetypes`, body: undefined },
      {
        method: "GET",
        url: `${base}/issue/createmeta/EX/issuetypes/10002?startAt=50&maxResults=200`,
        body: undefined,
      },
      {
        method: "GET",
        url: `${base}/issue/EX-1/comment?orderBy=created&startAt=0&maxResults=100`,
        body: undefined,
      },
    ]);
  });

  test("sets fix versions by name on create, replaces them on update and clears them with an empty list", async () => {
    const { execute, requests } = recordingExecutor((request) =>
      request.method === "POST"
        ? Response.json({ id: "10008", key: "EX-8" }, { status: 201 })
        : new Response(null, { status: 204 }),
    );

    await execute({
      id: 40,
      tool: writeTool("jira_create_issue"),
      arguments: { projectKey: "EX", issueType: "Task", summary: "S", fixVersions: ["1.2.0"] },
      credential,
    });
    expect(
      await structured(
        await execute({
          id: 41,
          tool: writeTool("jira_update_issue"),
          arguments: { issueKey: "EX-8", fixVersions: ["1.3.0", "Next release"] },
          credential,
        }),
      ),
    ).toEqual({ issueKey: "EX-8", updatedFields: ["fixVersions"] });
    await execute({
      id: 42,
      tool: writeTool("jira_update_issue"),
      arguments: { issueKey: "EX-8", fixVersions: [] },
      credential,
    });

    expect(requests.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      {
        method: "POST",
        url: `${base}/issue`,
        body: {
          fields: {
            project: { key: "EX" },
            issuetype: { name: "Task" },
            summary: "S",
            fixVersions: [{ name: "1.2.0" }],
          },
        },
      },
      {
        method: "PUT",
        url: `${base}/issue/EX-8`,
        body: { fields: { fixVersions: [{ name: "1.3.0" }, { name: "Next release" }] } },
      },
      { method: "PUT", url: `${base}/issue/EX-8`, body: { fields: { fixVersions: [] } } },
    ]);
  });

  test("returns fix versions as names from get and search, and an empty list when there are none", async () => {
    const version = (name: string) => ({
      self: "https://site.atlassian.net/rest/api/3/version/1",
      id: "1",
      name,
      released: false,
      description: "internal note",
    });
    const { execute, requests } = recordingExecutor((request) =>
      request.url.includes("/search/jql")
        ? Response.json({
            issues: [
              { id: "1", key: "EX-1", fields: { summary: "A", fixVersions: [version("1.2.0")] } },
              { id: "2", key: "EX-2", fields: { summary: "B", fixVersions: [] } },
            ],
          })
        : Response.json({
            id: "1",
            key: "EX-1",
            fields: {
              summary: "A",
              fixVersions: [version("1.2.0"), version("1.3.0"), { id: "9" }],
            },
          }),
    );

    expect(
      await structured(
        await execute({
          id: 43,
          tool: writeTool("jira_get_issue"),
          arguments: { issueKey: "EX-1" },
          credential,
        }),
      ),
    ).toMatchObject({ key: "EX-1", fields: { summary: "A", fixVersions: ["1.2.0", "1.3.0"] } });
    expect(new URL(requests[0]?.url ?? "").searchParams.get("fields")?.split(",")).toContain(
      "fixVersions",
    );

    expect(
      await structured(
        await execute({
          id: 44,
          tool: writeTool("jira_search_issues"),
          arguments: { jql: 'fixVersion = "1.2.0"', fields: ["summary", "fixVersions"] },
          credential,
        }),
      ),
    ).toMatchObject({
      issues: [
        { key: "EX-1", fields: { summary: "A", fixVersions: ["1.2.0"] } },
        { key: "EX-2", fields: { summary: "B", fixVersions: [] } },
      ],
    });
    expect(JSON.stringify(requests[1]?.body ?? requests[1]?.url)).toContain("fixVersions");
  });

  test("returns a failure, not a success, when Jira refuses an unknown fix version", async () => {
    const { execute } = recordingExecutor(() =>
      Response.json(
        { errors: { fixVersions: "Version name '9.9' is not valid" } },
        { status: 400 },
      ),
    );
    const response = await execute({
      id: 45,
      tool: writeTool("jira_update_issue"),
      arguments: { issueKey: "EX-8", fixVersions: ["9.9"] },
      credential,
    });

    expect(response.ok).toBe(false);
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("");
  });

  test("refuses out-of-shape arguments for the new and widened tools before any request", async () => {
    let calls = 0;
    const execute = createJiraRestToolExecutor(writeDescriptor, () => {
      calls += 1;
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const refusals: [string, Record<string, unknown>][] = [
      ["jira_get_issue", { issueKey: "EX-1", fields: ["summary"] }],
      ["jira_search_issues", { jql: "project = EX", fields: "summary" }],
      ["jira_search_issues", { jql: "project = EX", fields: [] }],
      ["jira_search_issues", { jql: "project = EX", fields: ["summary", "customfield_10001"] }],
      ["jira_search_issues", { jql: "project = EX", fields: ["summary", "summary"] }],
      ["jira_search_issues", { jql: "project = EX", nextPageToken: 2 }],
      ["jira_search_issues", { jql: "project = EX", nextPageToken: "" }],
      [
        "jira_create_issue",
        { projectKey: "EX", issueType: "Task", summary: "S", labels: ["two words"] },
      ],
      ["jira_create_issue", { projectKey: "EX", issueType: "Task", summary: "S", labels: "one" }],
      ["jira_create_issue", { projectKey: "EX", issueType: "Task", summary: "S", labels: [""] }],
      ["jira_create_issue", { projectKey: "EX", issueType: "Task", summary: "S", parent: "../x" }],
      ["jira_create_issue", { projectKey: "EX", issueType: "Task", summary: "S", assignee: "a1" }],
      ["jira_update_issue", { issueKey: "EX-1", labels: [7] }],
      ["jira_update_issue", { issueKey: "EX-1", fixVersions: "1.2.0" }],
      ["jira_update_issue", { issueKey: "EX-1", fixVersions: [12] }],
      ["jira_update_issue", { issueKey: "EX-1", fixVersions: [""] }],
      ["jira_update_issue", { issueKey: "EX-1", fixVersions: ["   "] }],
      ["jira_update_issue", { issueKey: "EX-1", fixVersions: ["1.2.0", "1.2.0"] }],
      ["jira_update_issue", { issueKey: "EX-1", fixVersions: ["v".repeat(256)] }],
      [
        "jira_update_issue",
        {
          issueKey: "EX-1",
          fixVersions: Array.from({ length: 51 }, (_, index) => `v${String(index)}`),
        },
      ],
      ["jira_update_issue", { issueKey: "EX-1", fixVersions: [{ name: "1.2.0" }] }],
      ["jira_update_issue", { issueKey: "EX-1", fixVersion: ["1.2.0"] }],
      ["jira_update_issue", { issueKey: "EX-1", fixVersions: ["1.2.0"], components: ["api"] }],
      [
        "jira_create_issue",
        { projectKey: "EX", issueType: "Task", summary: "S", fixVersions: [null] },
      ],
      [
        "jira_create_issue",
        { projectKey: "EX", issueType: "Task", summary: "S", fixVersions: ["1"], versions: ["1"] },
      ],
      ["jira_search_issues", { jql: "project = EX", fields: ["fixVersion"] }],
      ["jira_create_issue_link", { type: "Blocks", inwardIssue: "EX-1" }],
      ["jira_create_issue_link", { type: " ", inwardIssue: "EX-1", outwardIssue: "EX-2" }],
      ["jira_create_issue_link", { type: "Blocks", inwardIssue: "EX-1/..", outwardIssue: "EX-2" }],
      [
        "jira_create_issue_link",
        { type: "Blocks", inwardIssue: "EX-1", outwardIssue: "EX-2", comment: "x" },
      ],
      [
        "jira_add_remote_link",
        { issueKey: "EX-1", url: "http://git.example.test/pull/7", title: "Fix" },
      ],
      ["jira_add_remote_link", { issueKey: "EX-1", url: "not a url", title: "Fix" }],
      ["jira_add_remote_link", { issueKey: "EX-1", url: "https://git.example.test/pull/7" }],
      [
        "jira_add_remote_link",
        { issueKey: "EX-1", url: "https://x.test", title: "T", globalId: "x" },
      ],
      ["jira_get_project_issue_types", { projectKey: "ex" }],
      ["jira_get_project_issue_types", { projectKey: "EX", issueTypeId: "Bug" }],
      ["jira_get_project_issue_types", { projectKey: "EX", maxResults: 0 }],
      ["jira_get_project_issue_types", { projectKey: "EX", startAt: -1 }],
      ["jira_list_comments", { issueKey: "EX-1", maxResults: 1.5 }],
      ["jira_list_comments", { issueKey: "EX-1", startAt: "0" }],
      ["jira_list_comments", { issueKey: "EX-1", orderBy: "-created" }],
    ];
    for (const [name, args] of refusals) {
      const response = await execute({
        id: 27,
        tool: writeTool(name),
        arguments: args,
        credential,
      });
      expect({ name, args, result: await structured(response) }).toEqual({
        name,
        args,
        result: { error: "invalid_arguments", message: "Invalid tool arguments" },
      });
    }
    expect(calls).toBe(0);
  });
});

test("ships the new read tools in both Jira presets and the new writes only in read-write", () => {
  const names = (preset: string) =>
    loadGenericToolCatalog(`servers/generic-wrapper/catalog/jira/${preset}.yaml`, "jira").tools.map(
      (entry) => `${entry.exposedName}:${entry.grants.actionClass}`,
    );
  const reads = [
    "jira_get_current_user:read",
    "jira_search_issues:read",
    "jira_get_issue:read",
    "jira_get_project_issue_types:read",
    "jira_list_comments:read",
  ];
  expect(names("read-only").sort()).toEqual([...reads].sort());
  expect(names("read-write").sort()).toEqual(
    [
      ...reads,
      "jira_list_transitions:read",
      "jira_create_issue:write",
      "jira_add_comment:write",
      "jira_transition_issue:write",
      "jira_update_issue:write",
      "jira_assign_issue:write",
      "jira_create_issue_link:write",
      "jira_add_remote_link:write",
    ].sort(),
  );
});

test("serves both shipped Jira REST catalogs and no other", () => {
  const ids = ["read-only", "read-write"].map(
    (name) =>
      loadGenericToolCatalog(`servers/generic-wrapper/catalog/jira/${name}.yaml`, "jira").catalogId,
  );

  expect([...JIRA_REST_CATALOG_IDS].sort()).toEqual(ids.sort());
});
