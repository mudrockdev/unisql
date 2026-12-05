import { expect, test } from "bun:test";
import {
  splitStatements,
  statementAt,
  tokenize,
  type Dialect,
} from "../../src/app/sql.ts";

const split = (text: string, dialect: Dialect = "postgres") =>
  splitStatements(text, dialect).map((s) => s.text);

test("tokens cover the text exactly", () => {
  const text = "SELECT 'a''b', \"x\", $1, 1.5e3 -- c\n/* d */ FROM t;";
  const tokens = tokenize(text, "postgres");
  expect(tokens.map((t) => text.slice(t.start, t.end)).join("")).toBe(text);
  expect(tokens.filter((t) => t.kind !== "space").map((t) => t.kind)).toEqual([
    "keyword",
    "string",
    "punctuation",
    "quoted",
    "punctuation",
    "parameter",
    "punctuation",
    "number",
    "comment",
    "comment",
    "keyword",
    "identifier",
    "delimiter",
  ]);
});

test("splits on semicolons outside strings, names and comments", () => {
  expect(
    split(`SELECT ';' AS "a;b"; -- no; split
      SELECT 2 /* ; */ ;;
      SELECT 3`),
  ).toEqual(["SELECT ';' AS \"a;b\"", "SELECT 2", "SELECT 3"]);
});

test("comment-only text has no statements", () => {
  expect(split("-- nothing\n/* here */ ;  ")).toEqual([]);
});

test("PostgreSQL: dollar quotes, E strings, nested comments, BEGIN ATOMIC", () => {
  const fn = `CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $body$
BEGIN
  RAISE NOTICE 'a; b';
  RETURN 1;
END;
$body$`;
  expect(split(`${fn};\nSELECT f();`)).toEqual([fn, "SELECT f()"]);
  expect(split("SELECT $$a;b$$, $x$;$x$; SELECT 2")).toEqual([
    "SELECT $$a;b$$, $x$;$x$",
    "SELECT 2",
  ]);
  expect(split("SELECT E'it\\'s;'; SELECT 2")).toEqual([
    "SELECT E'it\\'s;'",
    "SELECT 2",
  ]);
  expect(split("SELECT 1 /* a /* b; */ c; */ + 1; SELECT 2")).toEqual([
    "SELECT 1 /* a /* b; */ c; */ + 1",
    "SELECT 2",
  ]);
  const atomic = `CREATE FUNCTION g(a int) RETURNS int LANGUAGE sql
BEGIN ATOMIC
  SELECT CASE WHEN a > 0 THEN 1 ELSE 0 END;
  SELECT a;
END`;
  expect(split(`${atomic};\nSELECT g(1)`)).toEqual([atomic, "SELECT g(1)"]);
  // a transaction's BEGIN isn't a block
  expect(split("BEGIN; UPDATE t SET a = 1; COMMIT;")).toEqual([
    "BEGIN",
    "UPDATE t SET a = 1",
    "COMMIT",
  ]);
});

test("MySQL: DELIMITER, backslash escapes, # and -- comments", () => {
  const script = `SELECT 'it\\'s; fine', "dq;";
# comment; here
DELIMITER //
CREATE PROCEDURE p()
BEGIN
  SELECT 1;
END//
DELIMITER ;
SELECT 1--1;
SELECT 2 -- comment; here
;`;
  expect(split(script, "mysql")).toEqual([
    `SELECT 'it\\'s; fine', "dq;"`,
    "CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND",
    "SELECT 1--1",
    "SELECT 2",
  ]);
});

test("MySQL: routine bodies without DELIMITER stay whole", () => {
  const proc = `CREATE DEFINER=root@localhost PROCEDURE p(IN x INT)
BEGIN
  IF x > 0 THEN
    SELECT CASE x WHEN 1 THEN 'one' ELSE 'many' END;
  END IF;
  CASE x WHEN 2 THEN SELECT 2; ELSE BEGIN END; END CASE;
  WHILE x > 0 DO SET x = x - 1; END WHILE;
END`;
  expect(split(`${proc};\nCALL p(1);`, "mysql")).toEqual([proc, "CALL p(1)"]);
});

test("SQLite: trigger bodies, [names] and parameters", () => {
  const trigger = `CREATE TRIGGER t AFTER INSERT ON a BEGIN
  UPDATE b SET n = CASE WHEN n IS NULL THEN 1 ELSE n + 1 END;
  INSERT INTO log VALUES (new.id);
END`;
  expect(
    split(`${trigger}; SELECT [a;b] FROM x WHERE y = :y;`, "sqlite"),
  ).toEqual([trigger, "SELECT [a;b] FROM x WHERE y = :y"]);
  const kinds = tokenize("?1 :a @b $c", "sqlite")
    .filter((t) => t.kind !== "space")
    .map((t) => t.kind);
  expect(kinds).toEqual(["parameter", "parameter", "parameter", "parameter"]);
});

test("statement under the cursor", () => {
  const text = "SELECT 1;\n\nSELECT 2;  SELECT 3";
  const statements = splitStatements(text, "postgres");
  const at = (cursor: number) => statementAt(statements, cursor)?.text;
  expect(at(0)).toBe("SELECT 1");
  expect(at(9)).toBe("SELECT 1"); // right after the semicolon
  expect(at(10)).toBe("SELECT 1"); // on the blank line: the one before
  expect(at(text.indexOf("2"))).toBe("SELECT 2");
  expect(at(text.length)).toBe("SELECT 3");
  expect(statementAt([], 0)).toBeUndefined();
});

test("offsets point into the text", () => {
  const text = "  -- c\n  SELECT 1 ;\nSELECT 2";
  const [a, b] = splitStatements(text, "sqlite");
  expect(text.slice(a!.start, a!.end)).toBe("SELECT 1");
  expect(text.slice(a!.end, a!.until)).toBe(" ;");
  expect(text.slice(b!.start, b!.end)).toBe("SELECT 2");
  expect(b!.until).toBe(text.length);
});
