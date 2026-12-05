/**
 * A small SQL lexer, used for syntax highlighting and for splitting a script into statements.
 * It knows enough of each dialect to tell strings, quoted names and comments apart from code:
 *
 * - PostgreSQL: `E'…'` escapes, `$tag$ … $tag$` bodies, nested block comments, `$1` parameters
 * - MySQL / MariaDB: backslash escapes in '…' and "…", `` `names` ``, `#` comments, `-- ` only
 *   before a space, and the client's `DELIMITER` command
 * - SQLite: `[names]`, `?1` / `:name` / `@name` / `$name` parameters
 */

import type { SqlDialect } from "../drivers/types.ts";

export type Dialect = SqlDialect;

export type TokenKind =
  | "keyword"
  | "identifier"
  | "quoted"
  | "string"
  | "number"
  | "comment"
  | "parameter"
  | "operator"
  | "punctuation"
  | "delimiter"
  | "directive"
  | "space";

export interface Token {
  kind: TokenKind;
  start: number;
  end: number;
}

export interface Statement {
  /** The statement without the delimiter, and without comments and space around it. */
  text: string;
  start: number;
  end: number;
  /** End of the delimiter after it (or `end` when there is none). */
  until: number;
}

const KEYWORDS = new Set(
  `add all alter analyze and any as asc atomic authorization begin between by call cascade case
  cast check collate column comment commit constraint create cross current_date current_time
  current_timestamp database deallocate declare default deferrable delete delimiter desc
  distinct do drop each else end escape except exclusive execute exists explain false fetch
  filter first following for foreign from full function grant group having if ilike immediate
  in index inner insert instead intersect interval into is join key language last lateral
  leading left like limit local materialized natural next not nothing notnull null nulls of
  offset on only or order outer over partition plan pragma preceding primary procedure range
  recursive references release rename replace restrict return returning returns revoke right
  rollback row rows savepoint schema select sequence session set show some start table
  temp temporary then ties to transaction trigger true truncate unbounded union unique update
  use using vacuum values view virtual when where window with without`.split(
    /\s+/,
  ),
);

const isSpace = (c: string) =>
  c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
const isDigit = (c: string) => c >= "0" && c <= "9";
const isWordStart = (c: string) => /[\p{L}_]/u.test(c);
const isWord = (c: string) => /[\p{L}\p{N}_$]/u.test(c);

/**
 * Splits `text` into tokens that cover it completely. With `delimiters`, MySQL's `DELIMITER`
 * lines are honoured and the current delimiter comes out as a `delimiter` token.
 */
export function tokenize(text: string, dialect: Dialect): Token[] {
  const tokens: Token[] = [];
  let delimiter = ";";
  let lineStart = true; // only space since the start of the line
  let i = 0;
  const n = text.length;
  const push = (kind: TokenKind, end: number) => {
    tokens.push({ kind, start: i, end });
    if (kind !== "space" || text.slice(i, end).includes("\n"))
      lineStart = kind === "space" && /\n[ \t]*$/.test(text.slice(i, end));
    i = end;
  };

  /** End of a quoted run starting at `from` (the opening quote), with doubled quotes and optional backslashes. */
  const quoted = (from: number, quote: string, backslash: boolean) => {
    let j = from + 1;
    while (j < n) {
      const c = text[j]!;
      if (backslash && c === "\\") j += 2;
      else if (c === quote) {
        if (text[j + 1] === quote) j += 2;
        else return j + 1;
      } else j++;
    }
    return n;
  };

  while (i < n) {
    const c = text[i]!;
    const next = text[i + 1] ?? "";

    if (isSpace(c)) {
      let j = i + 1;
      while (j < n && isSpace(text[j]!)) j++;
      push("space", j);
      continue;
    }

    if (dialect === "mysql" && lineStart) {
      const directive = /^delimiter[ \t]+(\S+)[^\n]*/i.exec(
        text.slice(i, i + 200),
      );
      if (directive) {
        delimiter = directive[1]!;
        push("directive", i + directive[0].length);
        continue;
      }
    }

    if (text.startsWith(delimiter, i)) {
      push("delimiter", i + delimiter.length);
      continue;
    }

    // comments
    if (
      c === "-" &&
      next === "-" &&
      (dialect !== "mysql" || i + 2 >= n || /[\s]/.test(text[i + 2]!))
    ) {
      const j = text.indexOf("\n", i);
      push("comment", j === -1 ? n : j);
      continue;
    }
    if (c === "#" && dialect === "mysql") {
      const j = text.indexOf("\n", i);
      push("comment", j === -1 ? n : j);
      continue;
    }
    if (c === "/" && next === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (text[j] === "*" && text[j + 1] === "/") {
          depth--;
          j += 2;
        } else if (
          dialect === "postgres" &&
          text[j] === "/" &&
          text[j + 1] === "*"
        ) {
          depth++;
          j += 2;
        } else j++;
      }
      push("comment", Math.min(j, n));
      continue;
    }

    // strings and quoted names
    if (c === "'") {
      push("string", quoted(i, "'", dialect === "mysql"));
      continue;
    }
    if ((c === "E" || c === "e") && next === "'" && dialect === "postgres") {
      push("string", quoted(i + 1, "'", true));
      continue;
    }
    if (
      (c === "X" ||
        c === "x" ||
        c === "B" ||
        c === "b" ||
        c === "N" ||
        c === "n") &&
      next === "'"
    ) {
      push("string", quoted(i + 1, "'", false));
      continue;
    }
    if (c === '"') {
      if (dialect === "mysql") push("string", quoted(i, '"', true));
      else push("quoted", quoted(i, '"', false));
      continue;
    }
    if (c === "`" && dialect !== "postgres") {
      push("quoted", quoted(i, "`", false));
      continue;
    }
    if (c === "[" && dialect === "sqlite") {
      const j = text.indexOf("]", i);
      push("quoted", j === -1 ? n : j + 1);
      continue;
    }
    if (c === "$" && dialect === "postgres") {
      const tag = /^\$([\p{L}_][\p{L}\p{N}_]*)?\$/u.exec(text.slice(i, i + 64));
      if (tag) {
        const close = text.indexOf(tag[0], i + tag[0].length);
        push("string", close === -1 ? n : close + tag[0].length);
        continue;
      }
      const param = /^\$\d+/.exec(text.slice(i, i + 12));
      if (param) {
        push("parameter", i + param[0].length);
        continue;
      }
    }

    // parameters
    if (c === "?") {
      let j = i + 1;
      while (j < n && isDigit(text[j]!)) j++;
      // PostgreSQL's ?, ?| and ?& are JSON operators
      push(dialect === "postgres" ? "operator" : "parameter", j);
      continue;
    }
    if (
      dialect === "sqlite" &&
      (c === ":" || c === "@" || c === "$") &&
      isWordStart(next)
    ) {
      let j = i + 1;
      while (j < n && isWord(text[j]!)) j++;
      push("parameter", j);
      continue;
    }

    // numbers
    if (isDigit(c) || (c === "." && isDigit(next))) {
      const number = /^(0x[0-9a-f]+|(\d+\.?\d*|\.\d+)(e[+-]?\d+)?)/i.exec(
        text.slice(i, i + 400),
      )!;
      push("number", i + number[0].length);
      continue;
    }

    // words
    if (isWordStart(c)) {
      let j = i + 1;
      while (j < n && isWord(text[j]!)) j++;
      push(
        KEYWORDS.has(text.slice(i, j).toLowerCase()) ? "keyword" : "identifier",
        j,
      );
      continue;
    }

    if ("(),;.".includes(c)) {
      push("punctuation", i + 1);
      continue;
    }

    let j = i + 1;
    while (
      j < n &&
      "+-*/<>=~!@#%^&|:".includes(text[j]!) &&
      !text.startsWith(delimiter, j) &&
      !(text[j] === "-" && text[j + 1] === "-") &&
      !(text[j] === "/" && text[j + 1] === "*")
    )
      j++;
    push("operator", j);
  }
  return tokens;
}

const BLOCK_OBJECTS = new Set(["trigger", "procedure", "function", "event"]);
/** `END IF`, `END LOOP`, … close blocks that aren't counted (MySQL routines). */
const UNCOUNTED_ENDS = new Set(["if", "loop", "while", "repeat"]);

/**
 * Splits a script into statements on the delimiter, outside strings and comments. A routine
 * or trigger body (`CREATE TRIGGER … BEGIN … END`, `BEGIN ATOMIC … END`) stays in one piece,
 * and so does everything between MySQL `DELIMITER` lines. Empty statements are dropped.
 */
export function splitStatements(
  text: string,
  dialect: Dialect,
  tokens: Token[] = tokenize(text, dialect),
): Statement[] {
  const statements: Statement[] = [];
  let first = -1; // first significant token of the current statement
  let last = -1;
  let words: string[] = []; // the statement's leading words, to spot CREATE … TRIGGER
  let depth = 0;
  let previous = ""; // the word before, if the token before was a word

  const word = (t: Token) => text.slice(t.start, t.end).toLowerCase();
  const nextWord = (index: number) => {
    for (let k = index + 1; k < tokens.length; k++) {
      const t = tokens[k]!;
      if (t.kind === "space" || t.kind === "comment") continue;
      return t.kind === "keyword" || t.kind === "identifier" ? word(t) : "";
    }
    return "";
  };
  const finish = (until: number) => {
    if (first !== -1) {
      const start = tokens[first]!.start;
      const end = tokens[last]!.end;
      statements.push({ text: text.slice(start, end), start, end, until });
    }
    first = last = -1;
    words = [];
    depth = 0;
    previous = "";
  };

  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (t.kind === "space" || t.kind === "comment") continue;
    if (t.kind === "directive") {
      finish(t.start);
      continue;
    }
    if (t.kind === "delimiter" && depth === 0) {
      finish(t.end);
      continue;
    }
    if (first === -1) first = k;
    last = k;
    const before = previous;
    previous = "";
    if (t.kind !== "keyword" && t.kind !== "identifier") continue;
    const w = word(t);
    previous = w;
    if (words.length < 8) words.push(w);
    const block =
      words[0] === "create" && words.some((x) => BLOCK_OBJECTS.has(x));
    if (!block) continue;
    if (w === "begin") depth++;
    // END CASE was counted at END
    else if (w === "case" && depth > 0 && before !== "end") depth++;
    else if (w === "end" && depth > 0 && !UNCOUNTED_ENDS.has(nextWord(k)))
      depth--;
  }
  finish(text.length);
  return statements;
}

/**
 * The statement the cursor is in, or the one just before it when the cursor is between
 * statements; the first one when the cursor is before them all.
 */
export function statementAt(
  statements: readonly Statement[],
  cursor: number,
): Statement | undefined {
  let found: Statement | undefined;
  for (const statement of statements) {
    if (statement.start > cursor) break;
    found = statement;
  }
  return found ?? statements[0];
}
