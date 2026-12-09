/**
 * Markdown to an Atlassian document (ADF), for text an agent writes into Jira.
 *
 * It is a small converter for the constructs agents use, not a full CommonMark implementation. Its
 * rules, in order of importance:
 * - It never throws and never drops text: anything it does not understand stays as literal text.
 * - Text without Markdown comes out exactly as the plain-text writer produces it: one paragraph per
 *   line, and an empty paragraph for a blank line between paragraphs.
 * - It only produces paragraphs, headings, lists, code blocks, block quotes, rules, tables and the
 *   strong, em, code and link marks. No HTML, mentions, media or cards come out of input text.
 * - A link is produced only for an http, https or mailto target; any other target stays text.
 */

export type AdfNode = Record<string, unknown>;

const SAFE_LINK_TARGET = /^(?:https?:\/\/|mailto:)[^\s<>"\\]+$/i;
const CODE_LANGUAGE = /^[A-Za-z0-9+#._-]{1,32}$/;
/** The first word after the fence is the language; the rest of the line (such as a title) is ignored. */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)(?:[ \t][^`]*)?$/;
const HEADING_OPEN = /^ {0,3}(#{1,6})[ \t]/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}>[ \t]?(.*)$/;
const LIST_ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const TABLE_SEPARATOR = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
/** How far ahead an emphasis or link closer is looked for; keeps the work linear in the input. */
const INLINE_LOOKAHEAD = 1_000;
const INLINE_DEPTH = 8;
const LIST_DEPTH = 6;

/** Converts Markdown to an ADF document. Never throws; on any internal error the text is kept as paragraphs. */
export function markdownDocument(markdown: string): AdfNode {
  try {
    return { type: "doc", version: 1, content: blocks(markdown.split(/\r?\n/), false) };
  } catch {
    return plainTextDocument(markdown);
  }
}

/** One paragraph per line; an empty paragraph for an empty line. */
export function plainTextDocument(text: string): AdfNode {
  return {
    type: "doc",
    version: 1,
    content: text
      .split(/\r?\n/)
      .map((line) => (line ? paragraph([textNode(line)]) : paragraph([]))),
  };
}

const BLANK = Symbol("blank line");
type Block = AdfNode | typeof BLANK;

/** `quoted`: inside a block quote, where only paragraphs and lists are produced. */
function blocks(lines: readonly string[], quoted: boolean): AdfNode[] {
  const found: Block[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.trim() === "") {
      found.push(BLANK);
      index += 1;
      continue;
    }
    if (!quoted) {
      const fence = fencedCode(lines, index);
      if (fence) {
        found.push(fence.node);
        index = fence.next;
        continue;
      }
      const heading = HEADING_OPEN.exec(line);
      if (heading) {
        const content = inline(headingText(line.slice(heading[0].length)));
        if (content.length > 0) {
          found.push({ type: "heading", attrs: { level: (heading[1] ?? "#").length }, content });
          index += 1;
          continue;
        }
      }
      if (RULE.test(line)) {
        found.push({ type: "rule" });
        index += 1;
        continue;
      }
      if (QUOTE.test(line)) {
        const inner: string[] = [];
        while (index < lines.length && QUOTE.test(lines[index] ?? "")) {
          inner.push(QUOTE.exec(lines[index] ?? "")?.[1] ?? "");
          index += 1;
        }
        const content = blocks(inner, true);
        found.push(
          content.length > 0 ? { type: "blockquote", content } : paragraph([textNode(">")]),
        );
        continue;
      }
      const table = pipeTable(lines, index);
      if (table) {
        found.push(table.node);
        index = table.next;
        continue;
      }
    }
    if (LIST_ITEM.test(line)) {
      const start = index;
      while (index < lines.length && LIST_ITEM.test(lines[index] ?? "")) index += 1;
      found.push(...lists(lines.slice(start, index)));
      continue;
    }
    found.push(paragraph(inline(line)));
    index += 1;
  }
  // A blank line stays an empty paragraph only between paragraphs (as plain text is written); around
  // any other block it is only a separator.
  const isParagraph = (block: AdfNode | undefined) =>
    block === undefined || block.type === "paragraph";
  // For each position, the next block that is not a blank line.
  const following: (AdfNode | undefined)[] = [];
  let later: AdfNode | undefined;
  for (let position = found.length - 1; position >= 0; position -= 1) {
    following[position] = later;
    const block = found[position];
    if (block !== undefined && block !== BLANK) later = block;
  }
  const result: AdfNode[] = [];
  let previous: AdfNode | undefined;
  found.forEach((block, position) => {
    if (block !== BLANK) {
      result.push(block);
      previous = block;
    } else if (!quoted && isParagraph(previous) && isParagraph(following[position])) {
      result.push(paragraph([]));
    }
  });
  return result;
}

/** A heading's text: surrounding spaces and a closing run of # (after a space) removed. */
function headingText(rest: string): string {
  const text = rest.trim();
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") end -= 1;
  if (end === text.length) return text;
  if (end === 0) return "";
  const before = text[end - 1];
  return before === " " || before === "\t" ? text.slice(0, end).trimEnd() : text;
}

function fencedCode(
  lines: readonly string[],
  start: number,
): { node: AdfNode; next: number } | undefined {
  const open = FENCE_OPEN.exec(lines[start] ?? "");
  if (!open) return undefined;
  const marker = open[1] ?? "```";
  const close = new RegExp(
    `^ {0,3}${marker.startsWith("`") ? "`" : "~"}{${String(marker.length)},}[ \\t]*$`,
  );
  for (let index = start + 1; index < lines.length; index += 1) {
    if (!close.test(lines[index] ?? "")) continue;
    const body = lines.slice(start + 1, index).join("\n");
    const language = open[2] ?? "";
    return {
      node: {
        type: "codeBlock",
        ...(CODE_LANGUAGE.test(language) ? { attrs: { language } } : {}),
        ...(body ? { content: [textNode(body)] } : {}),
      },
      next: index + 1,
    };
  }
  // An unclosed fence is not code: its lines stay text.
  return undefined;
}

function tableCells(line: string): string[] | undefined {
  if (!line.includes("|")) return undefined;
  const trimmed = line.trim();
  const inner = trimmed.slice(trimmed.startsWith("|") ? 1 : 0);
  const body = inner.endsWith("|") && !inner.endsWith("\\|") ? inner.slice(0, -1) : inner;
  const cells: string[] = [];
  let cell = "";
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index] ?? "";
    if (character === "\\" && body[index + 1] === "|") {
      cell += "|";
      index += 1;
    } else if (character === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += character;
    }
  }
  cells.push(cell.trim());
  return cells;
}

/** A header row, a separator row and rows with the same number of cells; anything else is not a table. */
function pipeTable(
  lines: readonly string[],
  start: number,
): { node: AdfNode; next: number } | undefined {
  const header = tableCells(lines[start] ?? "");
  const separator = lines[start + 1] ?? "";
  if (!header || !separator.includes("-") || !TABLE_SEPARATOR.test(separator)) return undefined;
  if (tableCells(separator)?.length !== header.length || header.every((cell) => cell === "")) {
    return undefined;
  }
  const row = (type: "tableHeader" | "tableCell", cells: readonly string[]): AdfNode => ({
    type: "tableRow",
    content: cells.map((cell) => ({ type, content: [paragraph(inline(cell))] })),
  });
  const rows = [row("tableHeader", header)];
  let index = start + 2;
  while (index < lines.length) {
    const cells = tableCells(lines[index] ?? "");
    if (cells?.length !== header.length) break;
    rows.push(row("tableCell", cells));
    index += 1;
  }
  return { node: { type: "table", content: rows }, next: index };
}

interface ListItem {
  indent: number;
  ordered: boolean;
  start: number;
  text: string;
  children: ListItem[];
}

function lists(lines: readonly string[]): AdfNode[] {
  const roots: ListItem[] = [];
  const open: ListItem[] = [];
  for (const line of lines) {
    const match = LIST_ITEM.exec(line);
    if (!match) continue;
    const marker = match[2] ?? "-";
    const ordered = /^\d/.test(marker);
    const item: ListItem = {
      indent: (match[1] ?? "").replace(/\t/g, "    ").length,
      ordered,
      start: ordered ? Number.parseInt(marker, 10) : 1,
      text: match[3] ?? "",
      children: [],
    };
    while (open.length > 0 && (open.at(-1)?.indent ?? 0) >= item.indent) open.pop();
    // Deeper than Jira nests: the item joins the deepest list it can, so nothing is lost.
    while (open.length >= LIST_DEPTH) open.pop();
    const parent = open.at(-1);
    (parent ? parent.children : roots).push(item);
    open.push(item);
  }
  return listNodes(roots);
}

/** Sibling items become one list per run of the same kind (bullet or numbered). */
function listNodes(items: readonly ListItem[]): AdfNode[] {
  const nodes: AdfNode[] = [];
  let run: ListItem[] = [];
  const flush = () => {
    const first = run[0];
    if (!first) return;
    nodes.push({
      type: first.ordered ? "orderedList" : "bulletList",
      ...(first.ordered && first.start !== 1 ? { attrs: { order: first.start } } : {}),
      content: run.map((item) => ({
        type: "listItem",
        content: [paragraph(inline(item.text)), ...listNodes(item.children)],
      })),
    });
    run = [];
  };
  for (const item of items) {
    if (run[0] && run[0].ordered !== item.ordered) flush();
    run.push(item);
  }
  flush();
  return nodes;
}

function paragraph(content: AdfNode[]): AdfNode {
  return content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" };
}

function textNode(text: string, marks: readonly AdfNode[] = []): AdfNode {
  return marks.length > 0 ? { type: "text", text, marks: [...marks] } : { type: "text", text };
}

/** Inline Markdown: code spans, links, strong and emphasis. Everything else is literal text. */
function inline(source: string, marks: readonly AdfNode[] = [], depth = 0): AdfNode[] {
  const nodes: AdfNode[] = [];
  let literal = "";
  const push = (node: AdfNode) => {
    const last = nodes.at(-1);
    if (last && JSON.stringify(last.marks ?? []) === JSON.stringify(node.marks ?? [])) {
      last.text = `${String(last.text)}${String(node.text)}`;
    } else {
      nodes.push(node);
    }
  };
  const flush = () => {
    if (literal) push(textNode(literal, marks));
    literal = "";
  };
  const linked = marks.some((mark) => mark.type === "link");
  // Once a closer is not found from one position, it is not there from any later one either.
  const missing = new Set<string>();
  const nested = depth < INLINE_DEPTH;
  let index = 0;
  while (index < source.length) {
    const character = source[index] ?? "";
    const next = source[index + 1] ?? "";
    // A backslash is an escape, and is removed, only before a character that would be formatting at
    // that position. Every other backslash is text: paths and regular expressions keep theirs.
    if (character === "\\" && formatsAt(source, index + 1, linked || !nested)) {
      literal += next;
      index += 2;
      continue;
    }
    if (character === "`") {
      let length = 1;
      while (source[index + length] === "`") length += 1;
      const close = missing.has(`code${String(length)}`)
        ? -1
        : backtickRun(source, index + length, length);
      if (close === -1) missing.add(`code${String(length)}`);
      const code = close === -1 ? "" : unpadCode(source.slice(index + length, close));
      if (code) {
        flush();
        // A code mark combines only with a link.
        push(textNode(code, [...marks.filter((mark) => mark.type === "link"), { type: "code" }]));
        index = close + length;
        continue;
      }
      literal += source.slice(index, index + length);
      index += length;
      continue;
    }
    if (character === "[" && !linked && nested && source[index - 1] !== "!") {
      const link = linkAt(source, index);
      if (link) {
        flush();
        const label = inline(
          link.label,
          [...marks, { type: "link", attrs: { href: link.href } }],
          depth + 1,
        );
        label.forEach(push);
        index = link.end;
        continue;
      }
    }
    if ((character === "*" || character === "_") && nested) {
      const double = next === character;
      const delimiter = double ? character + character : character;
      const close = missing.has(delimiter) ? -1 : emphasisClose(source, index, delimiter);
      if (close === -2) missing.add(delimiter);
      if (close >= 0) {
        flush();
        const mark = { type: double ? "strong" : "em" };
        const content = source.slice(index + delimiter.length, close);
        inline(
          content,
          marks.some((existing) => existing.type === mark.type) ? marks : [...marks, mark],
          depth + 1,
        ).forEach(push);
        index = close + delimiter.length;
        continue;
      }
      literal += delimiter;
      index += delimiter.length;
      continue;
    }
    literal += character;
    index += 1;
  }
  flush();
  return nodes;
}

/** Whether the character at `index` would start a code span, a link or emphasis there. */
function formatsAt(source: string, index: number, noLinks: boolean): boolean {
  const character = source[index];
  if (character === "`") {
    let length = 1;
    while (source[index + length] === "`") length += 1;
    const close = backtickRun(source, index + length, length);
    return close !== -1 && unpadCode(source.slice(index + length, close)) !== "";
  }
  if (character === "[") return !noLinks && linkAt(source, index) !== undefined;
  if (character === "*" || character === "_") {
    const delimiter = source[index + 1] === character ? character + character : character;
    return emphasisClose(source, index, delimiter) >= 0;
  }
  return false;
}

function backtickRun(source: string, from: number, length: number): number {
  let index = from;
  while (index < source.length) {
    if (source[index] !== "`") {
      index += 1;
      continue;
    }
    let run = 1;
    while (source[index + run] === "`") run += 1;
    if (run === length) return index;
    index += run;
  }
  return -1;
}

function unpadCode(code: string): string {
  return code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim() !== ""
    ? code.slice(1, -1)
    : code;
}

const WORD = /[\p{L}\p{N}]/u;

/** Index of the closing delimiter, -1 when this opener can't open emphasis, -2 when no closer exists at all. */
function emphasisClose(source: string, open: number, delimiter: string): number {
  const size = delimiter.length;
  const first = source[open + size] ?? "";
  const before = source[open - 1] ?? "";
  if (first === "" || /\s/.test(first)) return -1;
  // An underscore inside a word (snake_case) is not emphasis.
  if (delimiter.startsWith("_") && WORD.test(before)) return -1;
  let from = open + size + 1;
  const limit = Math.min(source.length, open + INLINE_LOOKAHEAD);
  let any = false;
  while (from < limit) {
    let close = source.indexOf(delimiter, from);
    if (close === -1 || close >= limit) break;
    any = true;
    // "***both***": the closer of the outer pair is the last of the run.
    if (size === 2)
      while (source[close + 2] === delimiter[0] && source[close + 3] !== delimiter[0]) close += 1;
    const last = source[close - 1] ?? "";
    const after = source[close + size] ?? "";
    const escaped = last === "\\";
    const single = size === 1 && (after === delimiter || last === delimiter);
    const insideWord = delimiter.startsWith("_") && WORD.test(after);
    if (!/\s/.test(last) && !escaped && !single && !insideWord) return close;
    from = close + 1;
  }
  return any || source.includes(delimiter, open + size + 1) ? -1 : -2;
}

/** `[label](target)` at `open`, when the target is one a link may point to. */
function linkAt(
  source: string,
  open: number,
): { label: string; href: string; end: number } | undefined {
  const limit = Math.min(source.length, open + INLINE_LOOKAHEAD);
  let depth = 0;
  let labelEnd = -1;
  for (let index = open; index < limit; index += 1) {
    const character = source[index];
    if (character === "\\") index += 1;
    else if (character === "[") depth += 1;
    else if (character === "]") {
      depth -= 1;
      if (depth === 0) {
        labelEnd = index;
        break;
      }
    }
  }
  if (labelEnd === -1 || source[labelEnd + 1] !== "(") return undefined;
  let parentheses = 0;
  let end = -1;
  for (let index = labelEnd + 1; index < Math.min(source.length, labelEnd + 2_100); index += 1) {
    const character = source[index] ?? "";
    if (/\s/.test(character)) return undefined;
    if (character === "(") parentheses += 1;
    else if (character === ")") {
      parentheses -= 1;
      if (parentheses === 0) {
        end = index;
        break;
      }
    }
  }
  if (end === -1) return undefined;
  const label = source.slice(open + 1, labelEnd);
  const target = source.slice(labelEnd + 2, end);
  const href = target.startsWith("<") && target.endsWith(">") ? target.slice(1, -1) : target;
  if (label.trim() === "" || !SAFE_LINK_TARGET.test(href)) return undefined;
  return { label, href, end: end + 1 };
}
