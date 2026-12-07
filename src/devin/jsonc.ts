/**
 * Just enough JSONC (JSON with comments and trailing commas, as in VS Code's settings.json) to read
 * a file and add or remove one object member while leaving the rest of the text, comments included,
 * as it was.
 */

export type JsoncNode =
  | { readonly kind: "object"; readonly start: number; readonly end: number; readonly members: JsoncMember[] }
  | { readonly kind: "array"; readonly start: number; readonly end: number; readonly items: JsoncNode[] }
  | { readonly kind: "value"; readonly start: number; readonly end: number; readonly value: unknown };

export interface JsoncMember {
  readonly key: string;
  readonly keyStart: number;
  readonly value: JsoncNode;
  /** The offset of the comma after the value, if there is one. */
  comma?: number;
}

interface Token {
  readonly type: "{" | "}" | "[" | "]" | ":" | "," | "string" | "literal";
  readonly start: number;
  readonly end: number;
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char === " " || char === "\t" || char === "\n" || char === "\r" || char === "﻿") {
      index += 1;
    } else if (char === "/" && text[index + 1] === "/") {
      const end = text.indexOf("\n", index);
      index = end === -1 ? text.length : end + 1;
    } else if (char === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2);
      if (end === -1) throw new Error("unclosed comment");
      index = end + 2;
    } else if (char === '"') {
      let cursor = index + 1;
      while (cursor < text.length && text[cursor] !== '"') cursor += text[cursor] === "\\" ? 2 : 1;
      if (cursor >= text.length) throw new Error("unclosed string");
      tokens.push({ type: "string", start: index, end: cursor + 1 });
      index = cursor + 1;
    } else if ("{}[]:,".includes(char)) {
      tokens.push({ type: char as Token["type"], start: index, end: index + 1 });
      index += 1;
    } else {
      const match = /^[-+0-9.eEa-zA-Z]+/u.exec(text.slice(index));
      if (match === null) throw new Error(`unexpected ${JSON.stringify(char)} at ${index}`);
      tokens.push({ type: "literal", start: index, end: index + match[0].length });
      index += match[0].length;
    }
  }
  return tokens;
}

/** Parses JSONC into nodes that keep their offsets; throws on anything malformed. */
export function parseJsonc(text: string): JsoncNode {
  const tokens = tokenize(text);
  let position = 0;
  const next = (): Token => {
    const token = tokens[position];
    if (token === undefined) throw new Error("unexpected end of file");
    position += 1;
    return token;
  };
  const peek = (): Token | undefined => tokens[position];

  const value = (): JsoncNode => {
    const token = next();
    if (token.type === "string" || token.type === "literal") {
      return { kind: "value", start: token.start, end: token.end, value: JSON.parse(text.slice(token.start, token.end)) as unknown };
    }
    if (token.type === "{") {
      const members: JsoncMember[] = [];
      for (;;) {
        if (peek()?.type === "}") return { kind: "object", start: token.start, end: next().end, members };
        const key = next();
        if (key.type !== "string") throw new Error(`expected a key at ${key.start}`);
        if (next().type !== ":") throw new Error(`expected : after the key at ${key.start}`);
        const entry: JsoncMember = { key: JSON.parse(text.slice(key.start, key.end)) as string, keyStart: key.start, value: value() };
        members.push(entry);
        const after = next();
        if (after.type === "}") return { kind: "object", start: token.start, end: after.end, members };
        if (after.type !== ",") throw new Error(`expected , or } at ${after.start}`);
        entry.comma = after.start;
      }
    }
    if (token.type === "[") {
      const items: JsoncNode[] = [];
      for (;;) {
        if (peek()?.type === "]") return { kind: "array", start: token.start, end: next().end, items };
        items.push(value());
        const after = next();
        if (after.type === "]") return { kind: "array", start: token.start, end: after.end, items };
        if (after.type !== ",") throw new Error(`expected , or ] at ${after.start}`);
      }
    }
    throw new Error(`unexpected ${token.type} at ${token.start}`);
  };

  const root = value();
  if (position !== tokens.length) throw new Error("extra content after the value");
  return root;
}

export function member(node: JsoncNode | undefined, key: string): JsoncMember | undefined {
  return node?.kind === "object" ? node.members.find((entry) => entry.key === key) : undefined;
}

function lineIndent(text: string, offset: number): string {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  return /^[ \t]*/u.exec(text.slice(lineStart))![0];
}

/** Adds `"key": <valueText>` as the object's first member, on its own line right after the `{`. */
export function insertMember(text: string, object: JsoncNode & { kind: "object" }, key: string, valueText: string): string {
  const first = object.members[0];
  const indent = first === undefined ? `${lineIndent(text, object.start)}  ` : lineIndent(text, first.keyStart);
  const entry = `${JSON.stringify(key)}: ${valueText}`;
  const inside = text.slice(object.start + 1, object.end - 1);
  if (first === undefined && inside.trim() === "") {
    return `${text.slice(0, object.start + 1)}\n${indent}${entry}\n${lineIndent(text, object.start)}${text.slice(object.end - 1)}`;
  }
  // Anything already inside (members, or only comments) stays after the new member.
  return `${text.slice(0, object.start + 1)}\n${indent}${entry}${first === undefined ? "" : ","}${text.slice(object.start + 1)}`;
}

/** Widens [start, end) to whole lines when nothing else shares them, so no blank line is left. */
function wholeLines(text: string, start: number, end: number): [number, number] {
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const newline = text.indexOf("\n", end);
  const lineEnd = newline === -1 ? text.length : newline + 1;
  if (text.slice(lineStart, start).trim() === "" && text.slice(end, lineEnd).trim() === "") return [lineStart, lineEnd];
  // Same line as something else: take the spaces before it, so `{ "a": 1, "b": 2 }` stays tidy.
  let from = start;
  while (from > 0 && (text[from - 1] === " " || text[from - 1] === "\t")) from -= 1;
  return [from, end];
}

/** Removes one member and the comma that joined it to its neighbors; comments around it stay. */
export function removeMember(text: string, object: JsoncNode & { kind: "object" }, key: string): string {
  const index = object.members.findIndex((entry) => entry.key === key);
  if (index === -1) return text;
  const entry = object.members[index]!;
  const end = entry.comma === undefined ? entry.value.end : entry.comma + 1;
  const [from, to] = wholeLines(text, entry.keyStart, end);
  let result = text.slice(0, from) + text.slice(to);
  if (object.members.length === 1) {
    // Now empty: `{}` rather than `{ }`, unless comments are left inside.
    const close = object.end - 1 - (to - from);
    if (result.slice(object.start + 1, close).trim() === "") return result.slice(0, object.start + 1) + result.slice(close);
    return result;
  }
  // The last member, after others: the comma before it would now trail. Trailing commas are valid
  // JSONC, but VS Code warns about them, so drop it.
  const previous = object.members[index - 1];
  if (index === object.members.length - 1 && entry.comma === undefined && previous?.comma !== undefined) {
    result = result.slice(0, previous.comma) + result.slice(previous.comma + 1);
  }
  return result;
}
