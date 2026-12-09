import { describe, expect, test } from "bun:test";
import { markdownDocument, plainTextDocument, type AdfNode } from "./markdown-adf";

const content = (markdown: string) => markdownDocument(markdown).content as AdfNode[];
const text = (value: string, ...marks: AdfNode[]) =>
  marks.length > 0 ? { type: "text", text: value, marks } : { type: "text", text: value };
const p = (...children: AdfNode[]) =>
  children.length > 0 ? { type: "paragraph", content: children } : { type: "paragraph" };
const strong = { type: "strong" };
const em = { type: "em" };
const code = { type: "code" };
const link = (href: string) => ({ type: "link", attrs: { href } });
const item = (...children: AdfNode[]) => ({ type: "listItem", content: children });

/** Every piece of text in the document, in order. */
function allText(node: unknown): string {
  if (Array.isArray(node)) return node.map(allText).join("");
  if (typeof node !== "object" || node === null) return "";
  const value = node as AdfNode;
  return (typeof value.text === "string" ? value.text : "") + allText(value.content);
}

function nodeTypes(node: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(node)) node.forEach((child) => nodeTypes(child, found));
  else if (typeof node === "object" && node !== null) {
    const value = node as AdfNode;
    if (typeof value.type === "string") found.add(value.type);
    nodeTypes(value.content, found);
    nodeTypes(value.marks, found);
  }
  return found;
}

describe("Markdown to an Atlassian document", () => {
  test("headings, levels one to six", () => {
    expect(content("# Title\n### Part ###\n###### Deep")).toEqual([
      { type: "heading", attrs: { level: 1 }, content: [text("Title")] },
      { type: "heading", attrs: { level: 3 }, content: [text("Part")] },
      { type: "heading", attrs: { level: 6 }, content: [text("Deep")] },
    ]);
    // Not headings: no space, seven marks, or nothing after the marks.
    expect(content("#tag\n####### seven\n#")).toEqual([
      p(text("#tag")),
      p(text("####### seven")),
      p(text("#")),
    ]);
  });

  test("paragraphs: one per line, and a blank line between paragraphs stays an empty paragraph", () => {
    expect(content("One\nTwo\n\nThree")).toEqual([
      p(text("One")),
      p(text("Two")),
      p(),
      p(text("Three")),
    ]);
  });

  test("bold, italic and inline code, alone and combined", () => {
    expect(content("a **bold** and __bold__, *it* and _it_, `code`")).toEqual([
      p(
        text("a "),
        text("bold", strong),
        text(" and "),
        text("bold", strong),
        text(", "),
        text("it", em),
        text(" and "),
        text("it", em),
        text(", "),
        text("code", code),
      ),
    ]);
    expect(content("***both*** and **a *nested* one**")).toEqual([
      p(
        text("both", strong, em),
        text(" and "),
        text("a ", strong),
        text("nested", strong, em),
        text(" one", strong),
      ),
    ]);
    // Code keeps its contents literal, including Markdown and backticks.
    expect(content("`**not bold**` and ``a ` b``")).toEqual([
      p(text("**not bold**", code), text(" and "), text("a ` b", code)),
    ]);
  });

  test("links to http, https and mailto targets, with marks inside the label", () => {
    expect(
      content(
        "See [the **docs**](https://example.test/a_(b)?q=1) or [mail](mailto:a@example.test).",
      ),
    ).toEqual([
      p(
        text("See "),
        text("the ", link("https://example.test/a_(b)?q=1")),
        text("docs", link("https://example.test/a_(b)?q=1"), strong),
        text(" or "),
        text("mail", link("mailto:a@example.test")),
        text("."),
      ),
    ]);
    expect(content("[`cmd`](http://example.test)")).toEqual([
      p(text("cmd", link("http://example.test"), code)),
    ]);
  });

  test("bullet and numbered lists, nested, with the starting number kept", () => {
    expect(content("- one\n- two\n  - inner\n    1. deep\n* three")).toEqual([
      {
        type: "bulletList",
        content: [
          item(p(text("one"))),
          item(p(text("two")), {
            type: "bulletList",
            content: [
              item(p(text("inner")), {
                type: "orderedList",
                content: [item(p(text("deep")))],
              }),
            ],
          }),
          item(p(text("three"))),
        ],
      },
    ]);
    expect(content("3. three\n4) four\n- bullet")).toEqual([
      {
        type: "orderedList",
        attrs: { order: 3 },
        content: [item(p(text("three"))), item(p(text("four")))],
      },
      { type: "bulletList", content: [item(p(text("bullet")))] },
    ]);
  });

  test("task lists stay lists with their checkboxes as text", () => {
    expect(content("- [ ] open **now**\n- [x] done")).toEqual([
      {
        type: "bulletList",
        content: [item(p(text("[ ] open "), text("now", strong))), item(p(text("[x] done")))],
      },
    ]);
  });

  test("fenced code blocks, with and without a language", () => {
    expect(content("```ts\nconst a = 1;\n\n**raw**\n```\n~~~\nplain\n~~~")).toEqual([
      {
        type: "codeBlock",
        attrs: { language: "ts" },
        content: [text("const a = 1;\n\n**raw**")],
      },
      { type: "codeBlock", content: [text("plain")] },
    ]);
    expect(content("```\n```")).toEqual([{ type: "codeBlock" }]);
  });

  test("block quotes, with lists inside", () => {
    expect(content("> quoted *text*\n> - point\n>\n> more")).toEqual([
      {
        type: "blockquote",
        content: [
          p(text("quoted "), text("text", em)),
          { type: "bulletList", content: [item(p(text("point")))] },
          p(text("more")),
        ],
      },
    ]);
  });

  test("horizontal rules", () => {
    expect(content("above\n\n---\n***\n_ _ _\nbelow")).toEqual([
      p(text("above")),
      { type: "rule" },
      { type: "rule" },
      { type: "rule" },
      p(text("below")),
    ]);
  });

  test("simple pipe tables", () => {
    const cell = (type: string, ...children: AdfNode[]) => ({ type, content: [p(...children)] });
    expect(content("| Name | Value |\n|---|:-:|\n| a | **1** |\n| b \\| c | |\nafter")).toEqual([
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [cell("tableHeader", text("Name")), cell("tableHeader", text("Value"))],
          },
          {
            type: "tableRow",
            content: [cell("tableCell", text("a")), cell("tableCell", text("1", strong))],
          },
          { type: "tableRow", content: [cell("tableCell", text("b | c")), cell("tableCell")] },
        ],
      },
      p(text("after")),
    ]);
  });

  test("plain text comes out exactly as the plain-text writer produces it", () => {
    for (const plain of [
      "One line",
      "One\n\nTwo",
      "\nleading and trailing blank\n",
      "a\r\nb",
      "Costs 5 * 3 and 2 * 4 dollars, see file_name_here.txt and a_b_c",
      "Ratio is 3 < 4 > 2; email a@example.test; path C:\\temp\\x",
      "",
      "   indented line",
    ]) {
      expect(markdownDocument(plain)).toEqual(plainTextDocument(plain));
    }
  });

  test("keeps every backslash that is not escaping Markdown at that position", () => {
    for (const plain of [
      "C:\\Users\\.config",
      "\\\\server\\share\\file.txt",
      "\\d+\\.\\d+ and \\w+\\(x\\) and [a-z\\]\\-]",
      "ends with a backslash\\",
      "a \\* lone star, a \\_ lone underscore, a \\` lone tick, a \\[ lone bracket",
      "\\# not a heading and \\- not a list",
    ]) {
      expect(markdownDocument(plain)).toEqual(plainTextDocument(plain));
    }
    // An escape is honoured, and its backslash removed, only where the character would have been formatting.
    expect(
      content("\\*not emphasis* and \\[not a link](https://example.test) and \\`not code`"),
    ).toEqual([p(text("*not emphasis* and [not a link](https://example.test) and `not code`"))]);
    expect(content("path C:\\dir\\*.txt with **bold**")).toEqual([
      p(text("path C:\\dir\\*.txt with "), text("bold", strong)),
    ]);
  });

  test("takes the first word after a fence as the language, so the code stays code", () => {
    expect(content("```ts title=x.ts\n# not a heading\n```\nafter")).toEqual([
      { type: "codeBlock", attrs: { language: "ts" }, content: [text("# not a heading")] },
      p(text("after")),
    ]);
  });

  test("unsupported or malformed Markdown stays text, and nothing is dropped", () => {
    expect(content("```js\nnever closed")).toEqual([p(text("```js")), p(text("never closed"))]);
    expect(content("**open and `tick")).toEqual([p(text("**open and `tick"))]);
    expect(content("a * b and _ c _ d")).toEqual([p(text("a * b and _ c _ d"))]);
    expect(content("[no target] and [empty]() and [](https://example.test)")).toEqual([
      p(text("[no target] and [empty]() and [](https://example.test)")),
    ]);
    // A table whose rows don't match its header is not a table.
    expect(content("| a | b |\n|---|\n| 1 | 2 |")).toEqual([
      p(text("| a | b |")),
      p(text("|---|")),
      p(text("| 1 | 2 |")),
    ]);
    // A row with another number of cells ends the table and stays text.
    expect(allText(content("| a | b |\n|---|---|\n| 1 | 2 |\n| only one |"))).toBe(
      "ab12| only one |",
    );
    // HTML, images and mentions are text.
    expect(content('<script>alert(1)</script> <a href="https://example.test">x</a>')).toEqual([
      p(text('<script>alert(1)</script> <a href="https://example.test">x</a>')),
    ]);
    expect(content("![alt](https://example.test/a.png) @someone")).toEqual([
      p(text("![alt](https://example.test/a.png) @someone")),
    ]);
  });

  test("a link is made only for http, https and mailto targets", () => {
    for (const target of [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html;base64,AAAA",
      "vbscript:x",
      "file:///etc/passwd",
      "ftp://example.test/x",
      "//example.test/x",
      "/relative/path",
      "#anchor",
      "https://",
      "https://example.test/a b",
      'https://example.test/"onmouseover="x',
      " javascript:alert(1)",
      "java\tscript:alert(1)",
    ]) {
      const document = markdownDocument(`before [label](${target}) after`);
      expect({ target, marks: [...nodeTypes(document)].includes("link") }).toEqual({
        target,
        marks: false,
      });
      expect(allText(document)).toBe(`before [label](${target}) after`);
    }
    expect(nodeTypes(markdownDocument("[ok](HTTPS://example.test)")).has("link")).toBe(true);
  });

  test("produces only the node and mark types it is meant to", () => {
    const everything = [
      "# H",
      "text **b** *i* `c` [l](https://example.test) <b>html</b> ![i](https://example.test/i.png)",
      "- a\n  1. b\n- [ ] c",
      "> q",
      "---",
      "```sh\nls\n```",
      "| a | b |\n|---|---|\n| 1 | 2 |",
      "@mention :emoji: {panel} <!-- comment -->",
    ].join("\n\n");
    expect([...nodeTypes(markdownDocument(everything))].sort()).toEqual(
      [
        "blockquote",
        "bulletList",
        "code",
        "codeBlock",
        "doc",
        "em",
        "heading",
        "link",
        "listItem",
        "orderedList",
        "paragraph",
        "rule",
        "strong",
        "table",
        "tableCell",
        "tableHeader",
        "tableRow",
        "text",
      ].sort(),
    );
  });

  test("never throws, never produces an empty text node, and stays fast on hostile input", () => {
    const hostile = [
      "*".repeat(32_000),
      "_".repeat(32_000),
      "`".repeat(32_000),
      "[".repeat(32_000),
      "[a](".repeat(8_000),
      "**a ".repeat(8_000),
      "> ".repeat(16_000),
      "- ".repeat(16_000),
      `${"  ".repeat(200)}- deep`,
      Array.from({ length: 2_000 }, (_, depth) => `${" ".repeat(depth)}- x`).join("\n"),
      "|".repeat(32_000),
      "\n".repeat(32_000),
      `# ${" ".repeat(32_000)}x`,
      `#${" ".repeat(32_000)}`,
      "\\".repeat(32_000),
      "\\*".repeat(16_000),
      "| a |\n|---|\n".repeat(3_000),
      "\u0000\ud800 \\",
    ];
    const emptyText = (node: unknown): boolean => {
      if (Array.isArray(node)) return node.some(emptyText);
      if (typeof node !== "object" || node === null) return false;
      const value = node as AdfNode;
      return (value.type === "text" && !value.text) || emptyText(value.content);
    };
    const started = Date.now();
    for (const input of hostile) {
      const document = markdownDocument(input);
      expect(document.type).toBe("doc");
      expect(emptyText(document)).toBe(false);
    }
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("the document's text is never longer than the Markdown it came from", () => {
    const markdown =
      "# T\n\n- **a** [b](https://example.test)\n\n```x\ncode\n```\n| a | b |\n|-|-|\n| 1 | 2 |";
    expect(allText(markdownDocument(markdown)).length).toBeLessThanOrEqual(markdown.length);
  });
});
