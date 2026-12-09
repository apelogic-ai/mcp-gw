import { randomUUID } from "node:crypto";

import type { GenericUpstreamCredential } from "./credentials";
import type { GenericGovernedTool, GenericWrapperDescriptor } from "./descriptor";
import { markdownDocument, plainTextDocument } from "./markdown-adf";
import { resolveAtlassianJiraSite } from "./oauth";

type JsonRpcId = string | number | null;
type JiraFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type JiraRequestLog = (line: string) => void;
const JIRA_ISSUE_KEY_OR_ID = /^(?:[A-Z][A-Z0-9_]{0,63}-[1-9][0-9]{0,17}|[1-9][0-9]{0,17})$/;
const JIRA_ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,63}-[1-9][0-9]{0,17}$/;
const JIRA_PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,63}$/;
const JIRA_TRANSITION_ID = /^[1-9][0-9]{0,17}$/;
const JIRA_ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/;
const JIRA_ISSUE_TYPE_ID = /^[1-9][0-9]{0,17}$/;
const JIRA_LABEL = /^\S+$/;
const JIRA_TEXT_LIMIT = 32_000;
const JIRA_SUMMARY_LIMIT = 255;
const JIRA_VERSION_NAME_LIMIT = 255;
const JIRA_FIX_VERSIONS_LIMIT = 50;
/** Issue fields the wrapper knows how to project; nothing else is ever requested or returned. */
const JIRA_ISSUE_FIELDS = [
  "summary",
  "status",
  "assignee",
  "issuetype",
  "labels",
  "parent",
  "priority",
  "description",
  "issuelinks",
  "fixVersions",
] as const;
type JiraIssueField = (typeof JIRA_ISSUE_FIELDS)[number];
const JIRA_GET_ISSUE_FIELDS: readonly JiraIssueField[] = [
  "summary",
  "status",
  "assignee",
  "description",
  "labels",
  "issuetype",
  "parent",
  "issuelinks",
  "fixVersions",
];
const JIRA_SEARCH_DEFAULT_FIELDS: readonly JiraIssueField[] = [
  "summary",
  "status",
  "assignee",
  "issuetype",
  "labels",
];

/** Catalogs whose tools this executor serves directly against Jira Cloud REST v3. */
export const JIRA_REST_CATALOG_IDS: ReadonlySet<string> = new Set([
  "jira-cloud-rest-v3-read-only",
  "jira-cloud-rest-v3-read-write",
]);

interface JiraRestCall {
  method: "GET" | "POST" | "PUT";
  url(base: string): URL;
  body?: Record<string, unknown>;
  result(body: unknown): Record<string, unknown>;
}

export interface JiraRestToolRequest {
  id: JsonRpcId;
  tool: GenericGovernedTool;
  arguments: Record<string, unknown>;
  credential: GenericUpstreamCredential;
}

export type JiraRestToolExecutor = (request: JiraRestToolRequest) => Promise<Response>;

export function createJiraRestToolExecutor(
  descriptor: GenericWrapperDescriptor,
  fetchImpl: JiraFetch = fetch,
  writeLog: JiraRequestLog = (line) => console.info(line),
): JiraRestToolExecutor {
  const credential = descriptor.credential;
  if (
    credential.mode !== "per_user_oauth" ||
    credential.providerId !== "jira" ||
    credential.identity.mode !== "atlassian_jira_asserted_email"
  ) {
    throw new Error("Jira REST tools require the bound Jira OAuth identity mode");
  }
  const jiraCredential = credential;
  const siteUrl = credential.identity.siteUrl;
  const browseBase = siteUrl.replace(/\/+$/, "");
  const timeoutMs = credential.timeoutMs ?? 5_000;
  return async (request) => {
    const target = jiraTarget(request.tool.upstreamName, request.arguments, request.id, browseBase);
    if (target instanceof Response) return target;
    const token = request.credential.rawValue;
    if (!token) throw new Error("Jira REST tools require a raw OAuth credential");
    const requestId = randomUUID();
    const startedAt = Date.now();
    let status: number | null = null;
    let errorClass = "transport_error";
    try {
      const resourceResponse = await providerResponse(
        fetchImpl,
        new URL(jiraCredential.userInfoUrl),
        token,
        timeoutMs,
      );
      status = resourceResponse.status;
      errorClass = jiraErrorClass(resourceResponse);
      if (!resourceResponse.ok) return sanitizedFailure(resourceResponse);
      errorClass = "site_resolution_error";
      const resources: unknown = await resourceResponse.json();
      const cloudId = resolveAtlassianJiraSite(resources, siteUrl);
      const base = `https://api.atlassian.com/ex/jira/${encodeURIComponent(cloudId)}/rest/api/3`;
      status = null;
      errorClass = "transport_error";
      const response = await providerResponse(
        fetchImpl,
        target.url(base),
        token,
        timeoutMs,
        target.method,
        target.body,
      );
      status = response.status;
      errorClass = jiraErrorClass(response);
      if (!response.ok) return sanitizedFailure(response);
      errorClass = "invalid_response";
      // Some writes, such as creating an issue link, answer 201 with no body.
      const responseText = response.status === 204 ? "" : await response.text();
      const body: unknown = responseText ? JSON.parse(responseText) : null;
      const result = target.result(body);
      errorClass = "none";
      return Response.json({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        },
      });
    } finally {
      emitJiraRequestLog(writeLog, {
        type: "mcp_gw_jira_upstream_request",
        tool: request.tool.exposedName,
        status,
        errorClass,
        durationMs: Math.max(0, Date.now() - startedAt),
        requestId,
      });
    }
  };
}

function jiraErrorClass(response: Response): string {
  if (response.ok) return "none";
  if (response.status === 401) return "provider_oauth_required";
  if (response.status === 403) return "provider_permission_denied";
  if (response.status === 429) return "provider_rate_limited";
  if (response.status >= 500) return "provider_unavailable";
  return "provider_rejected";
}

function emitJiraRequestLog(write: JiraRequestLog, event: Record<string, unknown>): void {
  try {
    write(JSON.stringify(event));
  } catch {
    // Logging must not change provider request handling.
  }
}

function jiraTarget(
  name: string,
  args: Record<string, unknown>,
  id: JsonRpcId,
  browseBase: string,
): JiraRestCall | Response {
  if (name === "getJiraCurrentUser" && exactKeys(args, [])) {
    return {
      method: "GET",
      url: (base) => new URL(`${base}/myself`),
      result: (body) => pick(record(body), ["accountId", "displayName", "emailAddress", "active"]),
    };
  }
  if (
    name === "searchJiraIssuesUsingJql" &&
    exactKeys(args, ["jql", "maxResults", "fields", "nextPageToken"])
  ) {
    const jql = boundedString(args.jql, 4_000);
    const maxResults = args.maxResults ?? 25;
    const fields = issueFieldsArgument(args.fields);
    const nextPageToken = args.nextPageToken;
    if (
      !jql ||
      typeof maxResults !== "number" ||
      !Number.isInteger(maxResults) ||
      maxResults < 1 ||
      maxResults > 50 ||
      !fields ||
      (nextPageToken !== undefined && (typeof nextPageToken !== "string" || !nextPageToken))
    ) {
      return invalidArguments(id);
    }
    if (!jql.replace(/\border\s+by\b[\s\S]*$/i, "").trim()) {
      return toolError(id, "unbounded_jql", "JQL must include a search restriction");
    }
    return {
      method: "GET",
      url: (base) =>
        withSearch(new URL(`${base}/search/jql`), {
          jql,
          maxResults: String(maxResults),
          fields: fields.join(","),
          ...(nextPageToken === undefined ? {} : { nextPageToken }),
        }),
      result: (body) => {
        const page = record(body);
        const issues = page.issues;
        return {
          issues: Array.isArray(issues) ? issues.map((issue) => projectIssue(issue, fields)) : [],
          ...(typeof page.nextPageToken === "string" && page.nextPageToken
            ? { nextPageToken: page.nextPageToken }
            : {}),
        };
      },
    };
  }
  if (name === "getJiraIssue" && exactKeys(args, ["issueKey"])) {
    const issueKey = issueKeyArgument(args.issueKey);
    if (!issueKey) return invalidArguments(id);
    return {
      method: "GET",
      url: (base) =>
        withSearch(new URL(`${base}/issue/${encodeURIComponent(issueKey)}`), {
          fields: JIRA_GET_ISSUE_FIELDS.join(","),
        }),
      result: (body) => projectIssue(body, JIRA_GET_ISSUE_FIELDS),
    };
  }
  if (name === "listJiraIssueTransitions" && exactKeys(args, ["issueKey"])) {
    const issueKey = issueKeyArgument(args.issueKey);
    if (!issueKey) return invalidArguments(id);
    return {
      method: "GET",
      url: (base) => new URL(`${base}/issue/${encodeURIComponent(issueKey)}/transitions`),
      result: (body) => {
        const transitions = record(body).transitions;
        return {
          transitions: Array.isArray(transitions)
            ? transitions.map((value) => {
                const transition = record(value);
                return {
                  ...pick(transition, ["id", "name"]),
                  to: pick(record(transition.to), ["id", "name"]),
                };
              })
            : [],
        };
      },
    };
  }
  if (
    name === "createJiraIssue" &&
    exactKeys(args, [
      "projectKey",
      "issueType",
      "summary",
      "description",
      "descriptionFormat",
      "labels",
      "parent",
      "fixVersions",
    ])
  ) {
    const projectKey = boundedString(args.projectKey, 64);
    const issueType = boundedString(args.issueType, 255);
    const summary = boundedString(args.summary, JIRA_SUMMARY_LIMIT);
    const description = optionalDescription(args);
    const labels = optionalLabels(args.labels);
    const parent = args.parent === undefined ? undefined : issueKeyArgument(args.parent);
    const fixVersions = optionalFixVersions(args.fixVersions);
    if (fixVersions === null) return invalidArguments(id);
    if (!projectKey || !JIRA_PROJECT_KEY.test(projectKey) || !issueType || !summary) {
      return invalidArguments(id);
    }
    if (description === null || labels === null) return invalidArguments(id);
    if (args.parent !== undefined && parent === undefined) return invalidArguments(id);
    return {
      method: "POST",
      url: (base) => new URL(`${base}/issue`),
      body: {
        fields: {
          project: { key: projectKey },
          issuetype: { name: issueType },
          summary,
          ...(description === undefined ? {} : { description }),
          ...(labels === undefined ? {} : { labels }),
          ...(parent === undefined ? {} : { parent: issueReference(parent) }),
          ...(fixVersions === undefined ? {} : { fixVersions }),
        },
      },
      result: (body) => {
        const created = pick(record(body), ["id", "key"]);
        return typeof created.key === "string" && JIRA_ISSUE_KEY.test(created.key)
          ? { ...created, url: `${browseBase}/browse/${created.key}` }
          : created;
      },
    };
  }
  if (name === "addJiraIssueComment" && exactKeys(args, ["issueKey", "body"])) {
    const issueKey = issueKeyArgument(args.issueKey);
    const text = boundedString(args.body, JIRA_TEXT_LIMIT);
    if (!issueKey || !text) return invalidArguments(id);
    return {
      method: "POST",
      url: (base) => new URL(`${base}/issue/${encodeURIComponent(issueKey)}/comment`),
      body: { body: plainTextDocument(text) },
      result: (body) => {
        const commentId = record(body).id;
        return { issueKey, ...(commentId === undefined ? {} : { commentId }) };
      },
    };
  }
  if (name === "transitionJiraIssue" && exactKeys(args, ["issueKey", "transitionId"])) {
    const issueKey = issueKeyArgument(args.issueKey);
    const transitionId = args.transitionId;
    if (!issueKey || typeof transitionId !== "string" || !JIRA_TRANSITION_ID.test(transitionId)) {
      return invalidArguments(id);
    }
    return {
      method: "POST",
      url: (base) => new URL(`${base}/issue/${encodeURIComponent(issueKey)}/transitions`),
      body: { transition: { id: transitionId } },
      result: () => ({ issueKey, transitionId }),
    };
  }
  if (
    name === "editJiraIssue" &&
    exactKeys(args, [
      "issueKey",
      "summary",
      "description",
      "descriptionFormat",
      "labels",
      "fixVersions",
    ])
  ) {
    const issueKey = issueKeyArgument(args.issueKey);
    const summary =
      args.summary === undefined ? undefined : boundedString(args.summary, JIRA_SUMMARY_LIMIT);
    const description = optionalDescription(args);
    const labels = optionalLabels(args.labels);
    const fixVersions = optionalFixVersions(args.fixVersions);
    const invalidSummary = args.summary !== undefined && summary === undefined;
    if (
      !issueKey ||
      invalidSummary ||
      description === null ||
      labels === null ||
      fixVersions === null
    ) {
      return invalidArguments(id);
    }
    const fields: Record<string, unknown> = {};
    if (summary !== undefined) fields.summary = summary;
    if (description !== undefined) fields.description = description;
    if (labels !== undefined) fields.labels = labels;
    if (fixVersions !== undefined) fields.fixVersions = fixVersions;
    const updatedFields = Object.keys(fields);
    if (updatedFields.length === 0) return invalidArguments(id);
    return {
      method: "PUT",
      url: (base) => new URL(`${base}/issue/${encodeURIComponent(issueKey)}`),
      body: { fields },
      result: () => ({ issueKey, updatedFields }),
    };
  }
  if (name === "assignJiraIssue" && exactKeys(args, ["issueKey", "accountId"])) {
    const issueKey = issueKeyArgument(args.issueKey);
    const accountId = args.accountId;
    if (
      !issueKey ||
      !(accountId === null || (typeof accountId === "string" && JIRA_ACCOUNT_ID.test(accountId)))
    ) {
      return invalidArguments(id);
    }
    return {
      method: "PUT",
      url: (base) => new URL(`${base}/issue/${encodeURIComponent(issueKey)}/assignee`),
      body: { accountId },
      result: () => ({ issueKey, accountId }),
    };
  }
  if (name === "createJiraIssueLink" && exactKeys(args, ["type", "inwardIssue", "outwardIssue"])) {
    const type = boundedString(args.type, 255);
    const inwardIssue = issueKeyArgument(args.inwardIssue);
    const outwardIssue = issueKeyArgument(args.outwardIssue);
    if (!type || !inwardIssue || !outwardIssue) return invalidArguments(id);
    return {
      method: "POST",
      url: (base) => new URL(`${base}/issueLink`),
      body: {
        type: { name: type },
        inwardIssue: issueReference(inwardIssue),
        outwardIssue: issueReference(outwardIssue),
      },
      result: () => ({ type, inwardIssue, outwardIssue }),
    };
  }
  if (name === "addJiraIssueRemoteLink" && exactKeys(args, ["issueKey", "url", "title"])) {
    const issueKey = issueKeyArgument(args.issueKey);
    const url = httpsUrlArgument(args.url);
    const title = typeof args.title === "string" && args.title.trim() ? args.title : undefined;
    if (!issueKey || !url || !title) return invalidArguments(id);
    return {
      method: "POST",
      url: (base) => new URL(`${base}/issue/${encodeURIComponent(issueKey)}/remotelink`),
      // The URL is the global ID, so adding the same link again updates it instead of duplicating it.
      body: { globalId: url, object: { url, title } },
      result: (body) => {
        const remoteLinkId = record(body).id;
        return { issueKey, ...(remoteLinkId === undefined ? {} : { remoteLinkId }) };
      },
    };
  }
  if (
    name === "getJiraProjectIssueTypes" &&
    exactKeys(args, ["projectKey", "issueTypeId", "startAt", "maxResults"])
  ) {
    const projectKey = boundedString(args.projectKey, 64);
    const issueTypeId = args.issueTypeId;
    const page = pageArguments(args);
    if (
      !projectKey ||
      !JIRA_PROJECT_KEY.test(projectKey) ||
      (issueTypeId !== undefined &&
        (typeof issueTypeId !== "string" || !JIRA_ISSUE_TYPE_ID.test(issueTypeId))) ||
      !page
    ) {
      return invalidArguments(id);
    }
    const path = `${encodeURIComponent(projectKey)}/issuetypes${
      issueTypeId === undefined ? "" : `/${encodeURIComponent(issueTypeId)}`
    }`;
    return {
      method: "GET",
      url: (base) => withSearch(new URL(`${base}/issue/createmeta/${path}`), page),
      result: (body) => {
        const response = record(body);
        const paging = pick(response, ["startAt", "maxResults", "total"]);
        if (issueTypeId === undefined) {
          const issueTypes = response.issueTypes;
          return {
            projectKey,
            ...paging,
            issueTypes: Array.isArray(issueTypes)
              ? issueTypes.map((value) =>
                  pick(record(value), ["id", "name", "description", "subtask"]),
                )
              : [],
          };
        }
        const fields = Array.isArray(response.fields) ? response.fields : response.results;
        return {
          projectKey,
          issueTypeId,
          ...paging,
          fields: Array.isArray(fields)
            ? fields.map((value) => {
                const field = record(value);
                return {
                  ...(field.fieldId === undefined
                    ? pick(field, ["key"])
                    : pick(field, ["fieldId"])),
                  ...pick(field, ["name", "required"]),
                  ...(field.schema === undefined
                    ? {}
                    : { schema: pick(record(field.schema), ["type", "items"]) }),
                };
              })
            : [],
        };
      },
    };
  }
  if (name === "listJiraIssueComments" && exactKeys(args, ["issueKey", "startAt", "maxResults"])) {
    const issueKey = issueKeyArgument(args.issueKey);
    const page = pageArguments(args);
    if (!issueKey || !page) return invalidArguments(id);
    return {
      method: "GET",
      url: (base) =>
        withSearch(new URL(`${base}/issue/${encodeURIComponent(issueKey)}/comment`), {
          orderBy: "created",
          ...page,
        }),
      result: (body) => {
        const response = record(body);
        const comments = response.comments;
        return {
          issueKey,
          ...pick(response, ["startAt", "maxResults", "total"]),
          comments: Array.isArray(comments)
            ? comments.map((value) => {
                const comment = record(value);
                return {
                  ...pick(comment, ["id"]),
                  ...(comment.author === undefined
                    ? {}
                    : { author: pick(record(comment.author), ["accountId", "displayName"]) }),
                  ...(comment.body === undefined ? {} : { body: plainText(comment.body) }),
                  ...pick(comment, ["created", "updated"]),
                };
              })
            : [],
        };
      },
    };
  }
  return invalidArguments(id);
}

function issueFieldsArgument(value: unknown): readonly JiraIssueField[] | undefined {
  if (value === undefined) return JIRA_SEARCH_DEFAULT_FIELDS;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    new Set(value).size !== value.length ||
    !value.every((field) => (JIRA_ISSUE_FIELDS as readonly unknown[]).includes(field))
  ) {
    return undefined;
  }
  return value as JiraIssueField[];
}

/** undefined when absent, null when present but not a list of labels without whitespace. */
function optionalLabels(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined;
  return Array.isArray(value) &&
    value.every((label) => typeof label === "string" && JIRA_LABEL.test(label))
    ? (value as string[])
    : null;
}

/**
 * Fix versions as Jira takes them, by name. undefined when absent, null when present but not a list of
 * distinct, non-blank version names within the limits. An empty list is valid: it clears the field.
 */
function optionalFixVersions(value: unknown): { name: string }[] | undefined | null {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length > JIRA_FIX_VERSIONS_LIMIT ||
    new Set(value).size !== value.length ||
    !value.every(
      (name) =>
        typeof name === "string" && name.trim() !== "" && name.length <= JIRA_VERSION_NAME_LIMIT,
    )
  ) {
    return null;
  }
  return (value as string[]).map((name) => ({ name }));
}

/** Optional startAt and maxResults passed to Jira as given; Jira enforces its own page limits. */
function pageArguments(args: Record<string, unknown>): Record<string, string> | undefined {
  const page: Record<string, string> = {};
  for (const [key, minimum] of [
    ["startAt", 0],
    ["maxResults", 1],
  ] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < minimum) return undefined;
    page[key] = String(value);
  }
  return page;
}

function issueReference(issue: string): Record<string, string> {
  return JIRA_ISSUE_KEY.test(issue) ? { key: issue } : { id: issue };
}

function httpsUrlArgument(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname ? value : undefined;
  } catch {
    return undefined;
  }
}

function issueKeyArgument(value: unknown): string | undefined {
  const issueKey = boundedString(value, 128);
  return issueKey && JIRA_ISSUE_KEY_OR_ID.test(issueKey) ? issueKey : undefined;
}

/** undefined when absent, null when present but invalid. */
function optionalText(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === "string" && value.length <= JIRA_TEXT_LIMIT ? value : null;
}

/**
 * The description as the Atlassian document Jira Cloud REST v3 takes. Markdown is converted unless
 * descriptionFormat is "text", which sends each line as a literal paragraph. undefined when there is
 * no description; null when the description, the format, or a format without a description is invalid.
 */
function optionalDescription(
  args: Record<string, unknown>,
): Record<string, unknown> | undefined | null {
  const text = optionalText(args.description);
  const format = args.descriptionFormat;
  if (text === null || (format !== undefined && format !== "markdown" && format !== "text")) {
    return null;
  }
  if (text === undefined) return format === undefined ? undefined : null;
  return format === "text" ? plainTextDocument(text) : markdownDocument(text);
}

function withSearch(url: URL, values: Record<string, string>): URL {
  for (const [key, value] of Object.entries(values)) url.searchParams.set(key, value);
  return url;
}

function providerResponse(
  fetchImpl: JiraFetch,
  url: URL,
  token: string,
  timeoutMs: number,
  method: JiraRestCall["method"] = "GET",
  body?: Record<string, unknown>,
): Promise<Response> {
  const headers: Record<string, string> = {
    accept: "application/json",
    authorization: `Bearer ${token}`,
  };
  if (body) headers["content-type"] = "application/json";
  return fetchImpl(url, {
    method,
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
}

function sanitizedFailure(response: Response): Response {
  const headers = new Headers();
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) headers.set("retry-after", retryAfter);
  return new Response(null, { status: response.status, headers });
}

/** Projects only the requested issue fields, each to its fixed shape. */
function projectIssue(value: unknown, wanted: readonly JiraIssueField[]): Record<string, unknown> {
  const issue = record(value);
  const fields = record(issue.fields);
  const projected: Record<string, unknown> = {};
  for (const field of wanted) {
    if (fields[field] === undefined) continue;
    projected[field] = projectIssueField(field, fields[field]);
  }
  return { ...pick(issue, ["id", "key"]), fields: projected };
}

function projectIssueField(field: JiraIssueField, value: unknown): unknown {
  switch (field) {
    case "summary":
      return value;
    case "status":
    case "issuetype":
    case "priority":
      return pick(record(value), ["id", "name"]);
    case "assignee":
      return value === null ? null : pick(record(value), ["accountId", "displayName"]);
    case "labels":
      return Array.isArray(value) ? value.filter((label) => typeof label === "string") : [];
    case "fixVersions":
      return Array.isArray(value)
        ? value
            .map((version) => record(version).name)
            .filter((name): name is string => typeof name === "string")
        : [];
    case "description":
      return value === null ? null : plainText(value);
    case "parent":
      return value === null ? null : linkedIssue(value);
    case "issuelinks":
      return Array.isArray(value)
        ? value.map((entry) => {
            const link = record(entry);
            const outward = link.outwardIssue !== undefined;
            return {
              ...pick(link, ["id"]),
              type: pick(record(link.type), ["name", "inward", "outward"]),
              direction: outward ? "outward" : "inward",
              issue: linkedIssue(outward ? link.outwardIssue : link.inwardIssue),
            };
          })
        : [];
  }
}

function linkedIssue(value: unknown): Record<string, unknown> {
  const issue = record(value);
  const fields = record(issue.fields);
  return {
    ...pick(issue, ["id", "key"]),
    ...pick(fields, ["summary"]),
    ...(fields.status === undefined ? {} : { status: pick(record(fields.status), ["id", "name"]) }),
  };
}

const ADF_BLOCK_CONTAINERS = new Set([
  "doc",
  "blockquote",
  "listItem",
  "panel",
  "expand",
  "nestedExpand",
  "layoutSection",
  "layoutColumn",
  "tableCell",
  "tableHeader",
]);

/**
 * Plain text from an Atlassian document: one line per block, as create and update write it.
 * The full text is returned; nothing is truncated.
 */
function plainText(value: unknown): string {
  const node = record(value);
  const attrs = record(node.attrs);
  const children = Array.isArray(node.content) ? node.content : [];
  switch (node.type) {
    case "text":
      return typeof node.text === "string" ? node.text : "";
    case "hardBreak":
      return "\n";
    case "mention":
    case "emoji":
      return typeof attrs.text === "string"
        ? attrs.text
        : typeof attrs.shortName === "string"
          ? attrs.shortName
          : "";
    case "inlineCard":
    case "blockCard":
    case "embedCard":
      return typeof attrs.url === "string" ? attrs.url : "";
    case "bulletList":
      return children.map((child) => `- ${plainText(child)}`).join("\n");
    case "orderedList": {
      const start = typeof attrs.order === "number" ? attrs.order : 1;
      return children
        .map((child, index) => `${String(start + index)}. ${plainText(child)}`)
        .join("\n");
    }
    case "table":
      return children.map(plainText).join("\n");
    case "tableRow":
      return children.map(plainText).join(" | ");
    default:
      return typeof node.type === "string" && ADF_BLOCK_CONTAINERS.has(node.type)
        ? children.map(plainText).join("\n")
        : children.map(plainText).join("");
  }
}

function pick(value: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(
    keys.flatMap((key) => (value[key] === undefined ? [] : [[key, value[key]]])),
  );
}

function exactKeys(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function boundedString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max
    ? value
    : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function invalidArguments(id: JsonRpcId): Response {
  return toolError(id, "invalid_arguments", "Invalid tool arguments");
}

function toolError(id: JsonRpcId, error: string, message: string): Response {
  return Response.json({
    jsonrpc: "2.0",
    id,
    result: {
      isError: true,
      content: [{ type: "text", text: message }],
      structuredContent: { error, message },
    },
  });
}
