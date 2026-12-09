/**
 * Atlassian Document Format → Markdown, for pulling Jira descriptions (design doc 4.6).
 *
 * Covers the nodes people actually write in issue descriptions: paragraphs, headings, lists and
 * task lists, code, quotes, panels, tables, rules, and inline marks, links, mentions, emoji and
 * cards. Media and anything unknown degrade to their text content. Sync compares normalized
 * text, so small formatting losses on the round trip do not register as edits.
 */

export interface AdfNode {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
  content?: AdfNode[];
}

export function adfToMarkdown(doc: unknown): string {
  if (doc === null || doc === undefined) return "";
  if (typeof doc === "string") return doc;
  if (!isNode(doc)) return "";
  return blocks(doc.content ?? (doc.type === "doc" ? [] : [doc]), "").trim();
}

function isNode(value: unknown): value is AdfNode {
  return typeof value === "object" && value !== null && typeof (value as AdfNode).type === "string";
}

function blocks(nodes: AdfNode[], indent: string): string {
  return nodes
    .map((node) => block(node, indent))
    .filter((text) => text !== "")
    .join("\n\n");
}

function block(node: AdfNode, indent: string): string {
  const children = node.content ?? [];
  switch (node.type) {
    case "paragraph":
      return prefixLines(inline(children), indent);
    case "heading": {
      const level = clamp(Number(node.attrs?.level ?? 1), 1, 6);
      return `${indent}${"#".repeat(level)} ${inline(children)}`;
    }
    case "bulletList":
      return list(children, indent, () => "- ");
    case "orderedList": {
      const start = Number(node.attrs?.order ?? 1) || 1;
      return list(children, indent, (i) => `${start + i}. `);
    }
    case "taskList":
      return list(children, indent, (_i, item) =>
        item.attrs?.state === "DONE" ? "- [x] " : "- [ ] ",
      );
    case "codeBlock": {
      const language = typeof node.attrs?.language === "string" ? node.attrs.language : "";
      const code = children.map((child) => child.text ?? "").join("");
      return prefixLines(`\`\`\`${language}\n${code}\n\`\`\``, indent);
    }
    case "blockquote":
    case "panel":
      return prefixLines(blocks(children, ""), `${indent}> `);
    case "rule":
      return `${indent}---`;
    case "table":
      return table(children, indent);
    case "expand":
    case "nestedExpand": {
      const title =
        typeof node.attrs?.title === "string" && node.attrs.title ? node.attrs.title : "";
      const body = blocks(children, indent);
      return title ? `${indent}**${title}**\n\n${body}` : body;
    }
    case "mediaSingle":
    case "mediaGroup":
    case "media":
      return "";
    case "blockCard":
    case "embedCard": {
      const url = typeof node.attrs?.url === "string" ? node.attrs.url : "";
      return url ? `${indent}<${url}>` : "";
    }
    default:
      // A stray inline node at block level, or something new: keep its text.
      if (node.text !== undefined || isInlineType(node.type)) return indent + inline([node]);
      return blocks(children, indent);
  }
}

function list(
  items: AdfNode[],
  indent: string,
  bullet: (index: number, item: AdfNode) => string,
): string {
  return items
    .map((item, index) => {
      const marker = bullet(index, item);
      const pad = `${indent}${" ".repeat(marker.length)}`;
      const content = item.content ?? [];
      // taskItem holds inline content directly; listItem holds blocks.
      if (item.type === "taskItem") return `${indent}${marker}${inline(content)}`;
      const [first, ...rest] = content;
      const head = first ? block(first, "").split("\n") : [""];
      const lines = [
        `${indent}${marker}${head[0] ?? ""}`,
        ...head.slice(1).map((line) => (line ? pad + line : line)),
      ];
      for (const child of rest) {
        const isList = ["bulletList", "orderedList", "taskList"].includes(child.type);
        lines.push(isList ? block(child, pad) : `\n${block(child, pad)}`);
      }
      return lines.join("\n");
    })
    .join("\n");
}

function table(rows: AdfNode[], indent: string): string {
  const cells = rows.map((row) =>
    (row.content ?? []).map((cell) =>
      blocks(cell.content ?? [], "")
        .replace(/\n+/g, " ")
        .replace(/\|/g, "\\|"),
    ),
  );
  if (cells.length === 0) return "";
  const width = Math.max(...cells.map((row) => row.length));
  const line = (row: string[]) =>
    `${indent}| ${Array.from({ length: width }, (_, i) => row[i] ?? "").join(" | ")} |`;
  const [head = [], ...body] = cells;
  return [line(head), `${indent}|${" --- |".repeat(width)}`, ...body.map(line)].join("\n");
}

function isInlineType(type: string): boolean {
  return [
    "text",
    "hardBreak",
    "mention",
    "emoji",
    "inlineCard",
    "date",
    "status",
    "placeholder",
  ].includes(type);
}

function inline(nodes: AdfNode[]): string {
  return nodes.map(inlineNode).join("");
}

function inlineNode(node: AdfNode): string {
  const attrs = node.attrs ?? {};
  switch (node.type) {
    case "text":
      return applyMarks(node.text ?? "", node.marks ?? []);
    case "hardBreak":
      return "\n";
    case "mention": {
      const text = typeof attrs.text === "string" && attrs.text ? attrs.text : `@${attrs.id ?? ""}`;
      return text.startsWith("@") ? text : `@${text}`;
    }
    case "emoji":
      return String(attrs.text ?? attrs.shortName ?? "");
    case "inlineCard":
      return typeof attrs.url === "string" ? `<${attrs.url}>` : "";
    case "date": {
      const timestamp = Number(attrs.timestamp);
      return Number.isFinite(timestamp) ? new Date(timestamp).toISOString().slice(0, 10) : "";
    }
    case "status":
      return String(attrs.text ?? "");
    case "placeholder":
      return "";
    default:
      return node.content ? inline(node.content) : (node.text ?? "");
  }
}

function applyMarks(text: string, marks: NonNullable<AdfNode["marks"]>): string {
  if (text === "") return "";
  const has = (type: string) => marks.some((mark) => mark.type === type);
  let out = text;
  if (has("code")) {
    const ticks = out.includes("`") ? "``" : "`";
    out = `${ticks}${out}${ticks}`;
  } else {
    if (has("strike")) out = `~~${out}~~`;
    if (has("em")) out = `_${out}_`;
    if (has("strong")) out = `**${out}**`;
  }
  const link = marks.find((mark) => mark.type === "link");
  const href = link?.attrs?.href;
  if (typeof href === "string" && href) out = `[${out}](${href})`;
  return out;
}

function prefixLines(text: string, prefix: string): string {
  if (!prefix) return text;
  return text
    .split("\n")
    .map((line) => (line || !prefix.trim() ? prefix + line : prefix.trimEnd()))
    .join("\n");
}

function clamp(value: number, low: number, high: number): number {
  return Number.isFinite(value) ? Math.min(high, Math.max(low, value)) : low;
}
