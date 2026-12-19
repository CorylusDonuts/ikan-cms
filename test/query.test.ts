import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '../src/errors.ts';
import type {
  ColumnSchema,
  Dialect,
  FilterExpr,
  SelectQuery,
  TableSchema,
} from '../src/types.ts';
import { tokenize } from '../src/core/query/lexer.ts';
import { parseFilter } from '../src/core/query/parser.ts';
import { collectColumns, validateFilter, validateSelectQuery } from '../src/core/query/validate.ts';
import {
  compileDelete,
  compileInsert,
  compileSelect,
  compileUpdate,
  compileAggregate,
} from '../src/core/query/compile.ts';
import { makeDb } from './helpers/index.ts';

const dialect = makeDb().dialect;

const numberedDialect: Dialect = {
  quote: (id: string): string => `"${id.replaceAll('"', '""')}"`,
  placeholder: (index: number): string => `$${index}`,
};

function col(name: string, type: string, overrides: Partial<ColumnSchema> = {}): ColumnSchema {
  return {
    name,
    type,
    notNull: false,
    pk: false,
    autoIncrement: false,
    default: null,
    ...overrides,
  };
}

function makeSchema(overrides: Partial<TableSchema> = {}): TableSchema {
  return {
    name: 'posts',
    columns: [
      col('id', 'INTEGER', { pk: true, autoIncrement: true }),
      col('title', 'TEXT', { notNull: true }),
      col('body', 'TEXT'),
      col('views', 'INTEGER', { notNull: true, default: '0' }),
      col('published', 'INTEGER', { notNull: true, default: '0' }),
    ],
    primaryKey: ['id'],
    indexes: [],
    ...overrides,
  };
}

function expectValidation(fn: () => unknown): HttpError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught !== undefined, 'expected HttpError to be thrown');
  assert.ok(caught instanceof HttpError, `expected HttpError, got ${String(caught)}`);
  assert.equal(caught.status, 400);
  assert.equal(caught.code, 'VALIDATION');
  return caught;
}

function emptyQuery(overrides: Partial<SelectQuery> = {}): SelectQuery {
  return {
    filter: null,
    select: null,
    sort: [],
    limit: 50,
    offset: 0,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

test('lexer: tokens with positions for a full expression', () => {
  const tokens = tokenize("title == 'Hi' && views >= -2.5 || id != null");
  assert.deepEqual(tokens, [
    { type: 'ident', value: 'title', pos: 0 },
    { type: 'op', value: '==', pos: 6 },
    { type: 'string', value: 'Hi', pos: 9 },
    { type: 'op', value: '&&', pos: 14 },
    { type: 'ident', value: 'views', pos: 17 },
    { type: 'op', value: '>=', pos: 23 },
    { type: 'number', value: -2.5, pos: 26 },
    { type: 'op', value: '||', pos: 31 },
    { type: 'ident', value: 'id', pos: 34 },
    { type: 'op', value: '!=', pos: 37 },
    { type: 'null', pos: 40 },
  ]);
});

test('lexer: single and double quoted strings with doubled-quote escapes', () => {
  const tokens = tokenize(`'it''s' "say ""hi""" '' "" 'a\\b'`);
  assert.deepEqual(
    tokens.map((t) => (t.type === 'string' ? t.value : t.type)),
    ["it's", 'say "hi"', '', '', 'a\\b'],
  );
  assert.deepEqual(
    tokens.map((t) => t.pos),
    [0, 8, 21, 24, 27],
  );
});

test('lexer: keywords null/true/false are case-insensitive', () => {
  const tokens = tokenize('NULL True FALSE nUlL tRuE fAlSe');
  assert.deepEqual(tokens, [
    { type: 'null', pos: 0 },
    { type: 'bool', value: true, pos: 5 },
    { type: 'bool', value: false, pos: 10 },
    { type: 'null', pos: 16 },
    { type: 'bool', value: true, pos: 21 },
    { type: 'bool', value: false, pos: 26 },
  ]);
});

test('lexer: identifiers, all operators, whitespace and numbers', () => {
  assert.deepEqual(
    tokenize(' \t\n_a1 ( ) ! ~ < > <= >= == != && || ').map((t) =>
      t.type === 'op' ? t.value : t.type,
    ),
    ['ident', '(', ')', '!', '~', '<', '>', '<=', '>=', '==', '!=', '&&', '||'],
  );
  assert.deepEqual(
    tokenize('0 12 -7 -0.5 3.25').map((t) => (t.type === 'number' ? t.value : t.type)),
    [0, 12, -7, -0.5, 3.25],
  );
  assert.deepEqual(
    tokenize('_a A_b1').map((t) => (t.type === 'ident' ? t.value : t.type)),
    ['_a', 'A_b1'],
  );
});

test('lexer: tokenization errors carry VALIDATION and position', () => {
  let err = expectValidation(() => tokenize('a @'));
  assert.equal(err.message, 'filter: unexpected character "@" at position 2');

  err = expectValidation(() => tokenize('a = 1'));
  assert.equal(err.message, 'filter: unexpected character "=" at position 2');

  err = expectValidation(() => tokenize('a & b'));
  assert.equal(err.message, 'filter: unexpected character "&" at position 2');

  err = expectValidation(() => tokenize('a | b'));
  assert.equal(err.message, 'filter: unexpected character "|" at position 2');

  err = expectValidation(() => tokenize("title == 'abc"));
  assert.equal(err.message, 'filter: unterminated string at position 9');

  err = expectValidation(() => tokenize('title == "abc'));
  assert.equal(err.message, 'filter: unterminated string at position 9');

  err = expectValidation(() => tokenize('-x'));
  assert.equal(err.message, "filter: unexpected character '-' at position 0");

  err = expectValidation(() => tokenize('-.5'));
  assert.equal(err.message, "filter: unexpected character '-' at position 0");

  err = expectValidation(() => tokenize('1.'));
  assert.equal(err.message, 'filter: unexpected character "." at position 1');
});

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

test('parser: precedence of && over || and parentheses', () => {
  assert.deepEqual(parseFilter('a == 1 || b == 2 && c == 3'), {
    kind: 'or',
    left: { kind: 'cmp', column: 'a', op: '==', value: 1 },
    right: {
      kind: 'and',
      left: { kind: 'cmp', column: 'b', op: '==', value: 2 },
      right: { kind: 'cmp', column: 'c', op: '==', value: 3 },
    },
  });
  assert.deepEqual(parseFilter('(a == 1 || b == 2) && c == 3'), {
    kind: 'and',
    left: {
      kind: 'or',
      left: { kind: 'cmp', column: 'a', op: '==', value: 1 },
      right: { kind: 'cmp', column: 'b', op: '==', value: 2 },
    },
    right: { kind: 'cmp', column: 'c', op: '==', value: 3 },
  });
});

test('parser: && and || are left-associative', () => {
  assert.deepEqual(parseFilter('a == 1 && b == 2 && c == 3'), {
    kind: 'and',
    left: {
      kind: 'and',
      left: { kind: 'cmp', column: 'a', op: '==', value: 1 },
      right: { kind: 'cmp', column: 'b', op: '==', value: 2 },
    },
    right: { kind: 'cmp', column: 'c', op: '==', value: 3 },
  });
  assert.deepEqual(parseFilter('a == 1 || b == 2 || c == 3'), {
    kind: 'or',
    left: {
      kind: 'or',
      left: { kind: 'cmp', column: 'a', op: '==', value: 1 },
      right: { kind: 'cmp', column: 'b', op: '==', value: 2 },
    },
    right: { kind: 'cmp', column: 'c', op: '==', value: 3 },
  });
});

test('parser: ! binds tighter than && and ||', () => {
  assert.deepEqual(parseFilter('!a == 1'), {
    kind: 'not',
    expr: { kind: 'cmp', column: 'a', op: '==', value: 1 },
  });
  assert.deepEqual(parseFilter('!(a == 1 && b == 2)'), {
    kind: 'not',
    expr: {
      kind: 'and',
      left: { kind: 'cmp', column: 'a', op: '==', value: 1 },
      right: { kind: 'cmp', column: 'b', op: '==', value: 2 },
    },
  });
  assert.deepEqual(parseFilter('!!a == null'), {
    kind: 'not',
    expr: { kind: 'not', expr: { kind: 'isNull', column: 'a', negated: false } },
  });
  assert.deepEqual(parseFilter('!a == 1 && b == 2'), {
    kind: 'and',
    left: { kind: 'not', expr: { kind: 'cmp', column: 'a', op: '==', value: 1 } },
    right: { kind: 'cmp', column: 'b', op: '==', value: 2 },
  });
});

test('parser: null comparisons become isNull, keywords case-insensitive', () => {
  assert.deepEqual(parseFilter('x == null'), { kind: 'isNull', column: 'x', negated: false });
  assert.deepEqual(parseFilter('x != null'), { kind: 'isNull', column: 'x', negated: true });
  assert.deepEqual(parseFilter('x == NULL'), { kind: 'isNull', column: 'x', negated: false });
  assert.deepEqual(parseFilter('x != NuLl'), { kind: 'isNull', column: 'x', negated: true });
});

test('parser: contains, booleans, numbers, strings and all comparison ops', () => {
  assert.deepEqual(parseFilter("title ~ 'foo'"), {
    kind: 'contains',
    column: 'title',
    value: 'foo',
  });
  assert.deepEqual(parseFilter('title ~ "a""b"'), {
    kind: 'contains',
    column: 'title',
    value: 'a"b',
  });
  assert.deepEqual(parseFilter('a == true && b != FALSE'), {
    kind: 'and',
    left: { kind: 'cmp', column: 'a', op: '==', value: true },
    right: { kind: 'cmp', column: 'b', op: '!=', value: false },
  });
  assert.deepEqual(parseFilter("a < -2.5 && b <= 0 && c > 1 && d >= 2.25 && e == 'it''s'"), {
    kind: 'and',
    left: {
      kind: 'and',
      left: {
        kind: 'and',
        left: {
          kind: 'and',
          left: { kind: 'cmp', column: 'a', op: '<', value: -2.5 },
          right: { kind: 'cmp', column: 'b', op: '<=', value: 0 },
        },
        right: { kind: 'cmp', column: 'c', op: '>', value: 1 },
      },
      right: { kind: 'cmp', column: 'd', op: '>=', value: 2.25 },
    },
    right: { kind: 'cmp', column: 'e', op: '==', value: "it's" },
  });
});

test('parser: errors are VALIDATION with detail and position', () => {
  const cases: Array<[string, string]> = [
    ['', 'filter: unexpected end of filter at position 0'],
    ['   ', 'filter: unexpected end of filter at position 3'],
    ['true', "filter: unexpected token 'true' at position 0"],
    ["'x'", 'filter: unexpected token string literal at position 0'],
    ['1', 'filter: unexpected token number 1 at position 0'],
    ['null', "filter: unexpected token 'null' at position 0"],
    ['()', "filter: unexpected token ')' at position 1"],
    ['(a == 1', "filter: expected ')' at position 7"],
    ['a == 1)', "filter: unexpected token ')' at position 6"],
    ['a == b', "filter: expected value but found identifier 'b' at position 5"],
    ['a == 1 == 2', "filter: unexpected token '==' at position 7"],
    ['a == 1 < 2', "filter: unexpected token '<' at position 7"],
    ['a ~ 1', "filter: expected string literal after '~' but found number 1 at position 4"],
    ['a ~ null', "filter: expected string literal after '~' but found 'null' at position 4"],
    ['a ~', "filter: expected string literal after '~' at position 3"],
    ['a < null', "filter: null is only allowed with '==' or '!=' at position 4"],
    ['a >= null', "filter: null is only allowed with '==' or '!=' at position 5"],
    ['null == a', "filter: unexpected token 'null' at position 0"],
    ['null != null', "filter: unexpected token 'null' at position 0"],
    ['a == 1 b == 2', "filter: unexpected token identifier 'b' at position 7"],
    ['a', 'filter: expected comparison operator at position 1'],
    ['a &&', "filter: expected comparison operator but found '&&' at position 2"],
    ['a ==', 'filter: expected value at position 4'],
    ['!a', 'filter: expected comparison operator at position 2'],
    ['!', 'filter: unexpected end of filter at position 1'],
    ['a == 1 ||', 'filter: unexpected end of filter at position 9'],
    ['a == 1 &&', 'filter: unexpected end of filter at position 9'],
    ['a == 1 && !', 'filter: unexpected end of filter at position 11'],
  ];
  for (const [input, message] of cases) {
    const err = expectValidation(() => parseFilter(input));
    assert.equal(err.message, message, `input: ${JSON.stringify(input)}`);
  }
});

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

test('validateFilter: resolves columns case-insensitively and returns a new tree', () => {
  const schema = makeSchema();
  const parsed = parseFilter("TITLE == 'x' && (ID != null || BODY ~ 'y')");
  const validated = validateFilter(parsed, schema);
  assert.deepEqual(validated, {
    kind: 'and',
    left: { kind: 'cmp', column: 'title', op: '==', value: 'x' },
    right: {
      kind: 'or',
      left: { kind: 'isNull', column: 'id', negated: true },
      right: { kind: 'contains', column: 'body', value: 'y' },
    },
  });
  assert.notEqual(validated, parsed);
  assert.equal(parsed.kind, 'and');
  assert.equal(parsed.kind === 'and' && parsed.left.kind === 'cmp' ? parsed.left.column : '', 'TITLE');
});

test('validateFilter: rejects unknown columns', () => {
  const schema = makeSchema();
  let err = expectValidation(() => validateFilter(parseFilter('nope == 1'), schema));
  assert.equal(err.message, 'filter: unknown column "nope"');

  err = expectValidation(() => validateFilter(parseFilter('id == 1 && NOPE != null'), schema));
  assert.equal(err.message, 'filter: unknown column "NOPE"');
});

test('validateSelectQuery: canonicalizes a copy and leaves the input unchanged', () => {
  const schema = makeSchema();
  const input: SelectQuery = {
    filter: parseFilter('TITLE ~ "hi" && VIEWS > 0'),
    select: ['ID', 'Title'],
    sort: [
      { column: 'VIEWS', direction: 'desc' },
      { column: 'title', direction: 'asc' },
    ],
    limit: 10,
    offset: 2,
  };
  const out = validateSelectQuery(input, schema);
  assert.deepEqual(out, {
    filter: {
      kind: 'and',
      left: { kind: 'contains', column: 'title', value: 'hi' },
      right: { kind: 'cmp', column: 'views', op: '>', value: 0 },
    },
    select: ['id', 'title'],
    sort: [
      { column: 'views', direction: 'desc' },
      { column: 'title', direction: 'asc' },
    ],
    limit: 10,
    offset: 2,
  });
  assert.notEqual(out, input);
  assert.notEqual(out.sort, input.sort);
  assert.notEqual(out.sort[0], input.sort[0]);
  assert.notEqual(out.select, input.select);
  assert.equal(input.select![0], 'ID');
  assert.equal(input.sort[0]!.column, 'VIEWS');
  assert.equal(input.limit, 10);
});

test('validateSelectQuery: accepts null select/filter and zero limit/offset', () => {
  const schema = makeSchema();
  const out = validateSelectQuery(emptyQuery({ limit: 0, offset: 0 }), schema);
  assert.deepEqual(out, emptyQuery({ limit: 0, offset: 0 }));
});

test('validateSelectQuery: rejects unknown select/sort/filter columns', () => {
  const schema = makeSchema();
  let err = expectValidation(() =>
    validateSelectQuery(emptyQuery({ select: ['id', 'nope'] }), schema),
  );
  assert.equal(err.message, 'select: unknown column "nope"');

  err = expectValidation(() =>
    validateSelectQuery(emptyQuery({ sort: [{ column: 'nope', direction: 'asc' }] }), schema),
  );
  assert.equal(err.message, 'sort: unknown column "nope"');

  err = expectValidation(() =>
    validateSelectQuery(emptyQuery({ filter: parseFilter('nope == 1') }), schema),
  );
  assert.equal(err.message, 'filter: unknown column "nope"');
});

test('validateSelectQuery: rejects bad limit/offset, sort direction and empty select', () => {
  const schema = makeSchema();
  for (const limit of [
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    1e21,
  ]) {
    const err = expectValidation(() => validateSelectQuery(emptyQuery({ limit }), schema));
    assert.equal(err.message, 'limit: must be a non-negative safe integer');
  }
  for (const offset of [
    -1,
    0.5,
    Number.NaN,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 2,
    1e21,
  ]) {
    const err = expectValidation(() => validateSelectQuery(emptyQuery({ offset }), schema));
    assert.equal(err.message, 'offset: must be a non-negative safe integer');
  }
  const safe = validateSelectQuery(
    emptyQuery({ limit: Number.MAX_SAFE_INTEGER, offset: Number.MAX_SAFE_INTEGER }),
    schema,
  );
  assert.equal(safe.limit, Number.MAX_SAFE_INTEGER);
  assert.equal(safe.offset, Number.MAX_SAFE_INTEGER);
  const dirErr = expectValidation(() =>
    validateSelectQuery(
      emptyQuery({ sort: [{ column: 'id', direction: 'sideways' as 'asc' }] }),
      schema,
    ),
  );
  assert.equal(dirErr.message, 'sort: direction must be "asc" or "desc"');

  const selErr = expectValidation(() => validateSelectQuery(emptyQuery({ select: [] }), schema));
  assert.equal(selErr.message, 'select: at least one column is required');
});

test('collectColumns: unique columns in first-occurrence order as parsed', () => {
  const expr = parseFilter("a == 1 && (B == 2 || a != null) || c ~ 'x' || a == true");
  assert.deepEqual(collectColumns(expr), ['a', 'B', 'c']);
  assert.deepEqual(collectColumns(parseFilter('Title == null')), ['Title']);
  assert.deepEqual(collectColumns(parseFilter("!title ~ 'x'")), ['title']);
});

// ---------------------------------------------------------------------------
// compileSelect
// ---------------------------------------------------------------------------

test('compileSelect: select null uses all schema columns; limit/offset bound last', () => {
  const frag = compileSelect(dialect, makeSchema(), {
    filter: null,
    select: null,
    sort: [],
    limit: 50,
    offset: 0,
  });
  assert.equal(
    frag.sql,
    'SELECT "id","title","body","views","published" FROM "posts" LIMIT ? OFFSET ?',
  );
  assert.deepEqual(frag.params, [50, 0]);
});

test('compileSelect: select, filter, sort, limit and offset with binding order', () => {
  const frag = compileSelect(dialect, makeSchema(), {
    filter: parseFilter("title ~ 'hi' && views >= 10 || id == null"),
    select: ['id', 'title'],
    sort: [
      { column: 'title', direction: 'asc' },
      { column: 'views', direction: 'desc' },
    ],
    limit: 5,
    offset: 2,
  });
  assert.equal(
    frag.sql,
    'SELECT "id","title" FROM "posts" WHERE ((instr(lower("title"), lower(?)) > 0 AND "views" >= ?) OR "id" IS NULL) ORDER BY "title" ASC, "views" DESC LIMIT ? OFFSET ?',
  );
  assert.deepEqual(frag.params, ['hi', 10, 5, 2]);
});

test('compileSelect: booleans, not, isNull, negative numbers and 1-based placeholders', () => {
  const frag = compileSelect(numberedDialect, makeSchema(), {
    filter: parseFilter("title ~ 'a' && views > 2 || id == null && !title ~ 'b'"),
    select: ['id'],
    sort: [],
    limit: 7,
    offset: 3,
  });
  assert.equal(
    frag.sql,
    'SELECT "id" FROM "posts" WHERE ((instr(lower("title"), lower($1)) > 0 AND "views" > $2) OR ("id" IS NULL AND (NOT (instr(lower("title"), lower($3)) > 0)))) LIMIT $4 OFFSET $5',
  );
  assert.deepEqual(frag.params, ['a', 2, 'b', 7, 3]);

  const boolFrag = compileSelect(dialect, makeSchema(), {
    filter: parseFilter('published == true && !(id != null) && views > -1.5'),
    select: ['id'],
    sort: [],
    limit: 5,
    offset: 0,
  });
  assert.equal(
    boolFrag.sql,
    'SELECT "id" FROM "posts" WHERE (("published" = ? AND (NOT ("id" IS NOT NULL))) AND "views" > ?) LIMIT ? OFFSET ?',
  );
  assert.deepEqual(boolFrag.params, [1, -1.5, 5, 0]);

  const falseFrag = compileSelect(dialect, makeSchema(), {
    filter: parseFilter('published != false'),
    select: null,
    sort: [],
    limit: 0,
    offset: 0,
  });
  assert.deepEqual(falseFrag.params, [0, 0, 0]);
});

test('compileSelect: resolves case-insensitive select/sort/filter columns', () => {
  const frag = compileSelect(dialect, makeSchema(), {
    filter: parseFilter("TITLE == 'x'"),
    select: ['ID', 'TITLE'],
    sort: [{ column: 'VIEWS', direction: 'desc' }],
    limit: 1,
    offset: 0,
  });
  assert.equal(
    frag.sql,
    'SELECT "id","title" FROM "posts" WHERE "title" = ? ORDER BY "views" DESC LIMIT ? OFFSET ?',
  );
  assert.deepEqual(frag.params, ['x', 1, 0]);
});

test('compileSelect: injection-ish strings and identifiers stay quoted/bound', () => {
  const evil = "'; DROP TABLE posts; --";
  const frag = compileSelect(dialect, makeSchema(), {
    filter: parseFilter(`title == ${JSON.stringify(evil)}`),
    select: null,
    sort: [],
    limit: 10,
    offset: 0,
  });
  assert.equal(
    frag.sql,
    'SELECT "id","title","body","views","published" FROM "posts" WHERE "title" = ? LIMIT ? OFFSET ?',
  );
  assert.deepEqual(frag.params, [evil, 10, 0]);
  assert.ok(!frag.sql.includes('DROP TABLE'));

  const containsFrag = compileSelect(dialect, makeSchema(), {
    filter: parseFilter(`title ~ ${JSON.stringify(evil)}`),
    select: ['id'],
    sort: [],
    limit: 10,
    offset: 0,
  });
  assert.ok(!containsFrag.sql.includes('DROP TABLE'));
  assert.deepEqual(containsFrag.params, [evil, 10, 0]);
  assert.equal(
    containsFrag.sql,
    'SELECT "id" FROM "posts" WHERE instr(lower("title"), lower(?)) > 0 LIMIT ? OFFSET ?',
  );

  const weirdSchema = makeSchema({ name: 'we"ird' });
  const weirdFrag = compileSelect(dialect, weirdSchema, emptyQuery({ select: ['id'] }));
  assert.equal(
    weirdFrag.sql,
    'SELECT "id" FROM "we""ird" LIMIT ? OFFSET ?',
  );
});

test('compileSelect: rejects invalid queries', () => {
  const schema = makeSchema();
  let err = expectValidation(() =>
    compileSelect(dialect, schema, emptyQuery({ filter: parseFilter('nope == 1') })),
  );
  assert.equal(err.message, 'filter: unknown column "nope"');

  err = expectValidation(() =>
    compileSelect(dialect, schema, emptyQuery({ select: ['nope'] })),
  );
  assert.equal(err.message, 'select: unknown column "nope"');

  err = expectValidation(() =>
    compileSelect(dialect, schema, emptyQuery({ sort: [{ column: 'nope', direction: 'asc' }] })),
  );
  assert.equal(err.message, 'sort: unknown column "nope"');

  err = expectValidation(() => compileSelect(dialect, schema, emptyQuery({ limit: -1 })));
  assert.equal(err.message, 'limit: must be a non-negative safe integer');

  err = expectValidation(() => compileSelect(dialect, schema, emptyQuery({ offset: -1 })));
  assert.equal(err.message, 'offset: must be a non-negative safe integer');

  err = expectValidation(() => compileSelect(dialect, schema, emptyQuery({ limit: 1e21 })));
  assert.equal(err.message, 'limit: must be a non-negative safe integer');

  err = expectValidation(() => compileSelect(dialect, schema, emptyQuery({ offset: 1e21 })));
  assert.equal(err.message, 'offset: must be a non-negative safe integer');
});

test('compileSelect: executes correctly against sqlite', async () => {
  const db = makeDb();
  await db.exec(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      body TEXT,
      views INTEGER NOT NULL DEFAULT 0,
      published INTEGER NOT NULL DEFAULT 0
    );
  `);
  await db.run('INSERT INTO posts (title, body, views, published) VALUES (?,?,?,?)', [
    'Hello World',
    'first',
    10,
    1,
  ]);
  await db.run('INSERT INTO posts (title, body, views, published) VALUES (?,?,?,?)', [
    'Other',
    'hello again',
    30,
    1,
  ]);
  await db.run('INSERT INTO posts (title, body, views, published) VALUES (?,?,?,?)', [
    'Hello Third',
    null,
    20,
    1,
  ]);
  await db.run('INSERT INTO posts (title, body, views, published) VALUES (?,?,?,?)', [
    'Hello Hidden',
    'x',
    40,
    0,
  ]);

  const schema = makeSchema();
  const q: SelectQuery = {
    filter: parseFilter("(title ~ 'hello' || body ~ 'hello') && published == true && body != null"),
    select: ['id', 'title'],
    sort: [{ column: 'views', direction: 'desc' }],
    limit: 10,
    offset: 0,
  };
  const frag = compileSelect(db.dialect, schema, q);
  const rows = await db.all(frag.sql, frag.params);
  assert.deepEqual(rows, [
    { id: 2, title: 'Other' },
    { id: 1, title: 'Hello World' },
  ]);

  const page: SelectQuery = { ...q, sort: [{ column: 'views', direction: 'desc' }], limit: 1, offset: 1 };
  const pageFrag = compileSelect(db.dialect, schema, page);
  assert.deepEqual(await db.all(pageFrag.sql, pageFrag.params), [{ id: 1, title: 'Hello World' }]);

  const noneFrag = compileSelect(db.dialect, schema, emptyQuery({ filter: parseFilter('id == null') }));
  assert.deepEqual(await db.all(noneFrag.sql, noneFrag.params), []);

  const allFrag = compileSelect(db.dialect, schema, emptyQuery({ filter: parseFilter('id != null') }));
  assert.equal((await db.all(allFrag.sql, allFrag.params)).length, 4);
});

// ---------------------------------------------------------------------------
// compileInsert
// ---------------------------------------------------------------------------

test('compileInsert: binds values, normalizes booleans and null, skips undefined', () => {
  const schema = makeSchema();
  let frag = compileInsert(dialect, schema, {
    title: 'Hi',
    views: 3,
    published: true,
    body: null,
  });
  assert.equal(
    frag.sql,
    'INSERT INTO "posts" ("title","views","published","body") VALUES (?,?,?,?) RETURNING *',
  );
  assert.deepEqual(frag.params, ['Hi', 3, 1, null]);

  frag = compileInsert(dialect, schema, {
    title: 'x',
    body: undefined,
    views: 0,
    published: false,
  });
  assert.equal(frag.sql, 'INSERT INTO "posts" ("title","views","published") VALUES (?,?,?) RETURNING *');
  assert.deepEqual(frag.params, ['x', 0, 0]);

  frag = compileInsert(dialect, schema, { TITLE: 'case', VIEWS: 2 });
  assert.equal(frag.sql, 'INSERT INTO "posts" ("title","views") VALUES (?,?) RETURNING *');
  assert.deepEqual(frag.params, ['case', 2]);
});

test('compileInsert: zero-column insert uses DEFAULT VALUES', () => {
  const schema = makeSchema();
  let frag = compileInsert(dialect, schema, {});
  assert.equal(frag.sql, 'INSERT INTO "posts" DEFAULT VALUES RETURNING *');
  assert.deepEqual(frag.params, []);

  frag = compileInsert(dialect, schema, { title: undefined, body: undefined });
  assert.equal(frag.sql, 'INSERT INTO "posts" DEFAULT VALUES RETURNING *');
  assert.deepEqual(frag.params, []);
});

test('compileInsert: rejects unknown/duplicate columns and unsupported values', () => {
  const schema = makeSchema();
  let err = expectValidation(() => compileInsert(dialect, schema, { nope: 1 }));
  assert.equal(err.message, 'values: unknown column "nope"');

  err = expectValidation(() => compileInsert(dialect, schema, { title: 'x', nope: 1 }));
  assert.equal(err.message, 'values: unknown column "nope"');

  err = expectValidation(() => compileInsert(dialect, schema, { title: 'a', TITLE: 'b' }));
  assert.equal(err.message, 'values: duplicate column "title"');

  err = expectValidation(() => compileInsert(dialect, schema, { title: { nested: true } }));
  assert.equal(err.message, 'values: unsupported value for column "title"');

  err = expectValidation(() => compileInsert(dialect, schema, { title: ['x'] }));
  assert.equal(err.message, 'values: unsupported value for column "title"');
});

test('compileInsert: injection-ish values stay bound params', () => {
  const evil = "'; DROP TABLE posts; --";
  const frag = compileInsert(dialect, makeSchema(), { title: evil, body: 'ok' });
  assert.equal(frag.sql, 'INSERT INTO "posts" ("title","body") VALUES (?,?) RETURNING *');
  assert.deepEqual(frag.params, [evil, 'ok']);
  assert.ok(!frag.sql.includes('DROP TABLE'));
});

test('compileInsert: executes against sqlite and returns the row', async () => {
  const db = makeDb();
  await db.exec(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT 'untitled',
      body TEXT,
      views INTEGER NOT NULL DEFAULT 0,
      published INTEGER NOT NULL DEFAULT 0
    );
  `);
  const frag = compileInsert(db.dialect, makeSchema(), {
    title: 'Hello',
    views: 3,
    published: true,
    body: null,
  });
  const rows = await db.all(frag.sql, frag.params);
  assert.deepEqual(rows, [
    { id: 1, title: 'Hello', body: null, views: 3, published: 1 },
  ]);

  const defaultsFrag = compileInsert(db.dialect, makeSchema(), {});
  const defaultRows = await db.all(defaultsFrag.sql, defaultsFrag.params);
  assert.equal(defaultRows.length, 1);
  assert.equal(defaultRows[0]!.id, 2);
  assert.equal(defaultRows[0]!.title, 'untitled');
});

// ---------------------------------------------------------------------------
// compileUpdate
// ---------------------------------------------------------------------------

test('compileUpdate: binds SET values then pk', () => {
  const schema = makeSchema();
  let frag = compileUpdate(dialect, schema, 7, {
    title: 'New',
    views: 2,
    published: false,
  });
  assert.equal(
    frag.sql,
    'UPDATE "posts" SET "title"=?, "views"=?, "published"=? WHERE "id"=? RETURNING *',
  );
  assert.deepEqual(frag.params, ['New', 2, 0, 7]);

  frag = compileUpdate(dialect, schema, 'abc', { TITLE: 'case', body: null });
  assert.equal(frag.sql, 'UPDATE "posts" SET "title"=?, "body"=? WHERE "id"=? RETURNING *');
  assert.deepEqual(frag.params, ['case', null, 'abc']);
});

test('compileUpdate: rejects unknown, empty, undefined, pk and unsupported values', () => {
  const schema = makeSchema();

  let err = expectValidation(() => compileUpdate(dialect, schema, 1, {}));
  assert.equal(err.message, 'update: no values provided');

  err = expectValidation(() => compileUpdate(dialect, schema, 1, { title: undefined }));
  assert.equal(err.message, 'values: undefined value for column "title"');

  err = expectValidation(() => compileUpdate(dialect, schema, 1, { nope: 1 }));
  assert.equal(err.message, 'values: unknown column "nope"');

  err = expectValidation(() => compileUpdate(dialect, schema, 1, { id: 5 }));
  assert.equal(err.message, 'values: cannot update primary key "id"');

  err = expectValidation(() => compileUpdate(dialect, schema, 1, { ID: 5 }));
  assert.equal(err.message, 'values: cannot update primary key "id"');

  err = expectValidation(() => compileUpdate(dialect, schema, 1, { title: 'a', TITLE: 'b' }));
  assert.equal(err.message, 'values: duplicate column "title"');

  err = expectValidation(() => compileUpdate(dialect, schema, 1, { title: { bad: true } }));
  assert.equal(err.message, 'values: unsupported value for column "title"');

  err = expectValidation(() => compileUpdate(dialect, schema, undefined, { title: 'x' }));
  assert.equal(err.message, 'missing primary key value');

  err = expectValidation(() => compileUpdate(dialect, schema, { id: 1 }, { title: 'x' }));
  assert.equal(err.message, 'invalid primary key value');
});

test('compileUpdate: rejects tables without a single primary key', () => {
  const noPk = makeSchema({
    columns: [col('title', 'TEXT'), col('views', 'INTEGER')],
    primaryKey: [],
  });
  let err = expectValidation(() => compileUpdate(dialect, noPk, 1, { title: 'x' }));
  assert.equal(err.message, 'table has no single primary key');

  const composite = makeSchema({
    columns: [col('a', 'TEXT', { pk: true }), col('b', 'TEXT', { pk: true }), col('title', 'TEXT')],
    primaryKey: ['a', 'b'],
  });
  err = expectValidation(() => compileUpdate(dialect, composite, 'a', { title: 'x' }));
  assert.equal(err.message, 'table has no single primary key');
});

test('compileUpdate: injection-ish pk and values stay bound params', () => {
  const evil = "1 OR 1=1; DROP TABLE posts; --";
  const frag = compileUpdate(dialect, makeSchema(), evil, { title: evil });
  assert.equal(frag.sql, 'UPDATE "posts" SET "title"=? WHERE "id"=? RETURNING *');
  assert.deepEqual(frag.params, [evil, evil]);
  assert.ok(!frag.sql.includes('DROP TABLE'));
});

test('compileUpdate: executes against sqlite', async () => {
  const db = makeDb();
  await db.exec(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      body TEXT,
      views INTEGER NOT NULL DEFAULT 0,
      published INTEGER NOT NULL DEFAULT 0
    );
  `);
  await db.run('INSERT INTO posts (title, views, published) VALUES (?,?,?)', ['Old', 1, 1]);

  const frag = compileUpdate(db.dialect, makeSchema(), 1, { title: 'New', published: false });
  const rows = await db.all(frag.sql, frag.params);
  assert.deepEqual(rows, [
    { id: 1, title: 'New', body: null, views: 1, published: 0 },
  ]);

  const missingFrag = compileUpdate(db.dialect, makeSchema(), 999, { title: 'Nobody' });
  assert.deepEqual(await db.all(missingFrag.sql, missingFrag.params), []);
});

// ---------------------------------------------------------------------------
// compileDelete
// ---------------------------------------------------------------------------

test('compileDelete: binds pk', () => {
  let frag = compileDelete(dialect, makeSchema(), 7);
  assert.equal(frag.sql, 'DELETE FROM "posts" WHERE "id"=?');
  assert.deepEqual(frag.params, [7]);

  const evil = "1 OR 1=1; DROP TABLE posts; --";
  frag = compileDelete(dialect, makeSchema(), evil);
  assert.equal(frag.sql, 'DELETE FROM "posts" WHERE "id"=?');
  assert.deepEqual(frag.params, [evil]);
  assert.ok(!frag.sql.includes('DROP TABLE'));
});

test('compileDelete: rejects tables without a single primary key and bad pk values', () => {
  const noPk = makeSchema({
    columns: [col('title', 'TEXT')],
    primaryKey: [],
  });
  let err = expectValidation(() => compileDelete(dialect, noPk, 1));
  assert.equal(err.message, 'table has no single primary key');

  const composite = makeSchema({
    columns: [col('a', 'TEXT', { pk: true }), col('b', 'TEXT', { pk: true })],
    primaryKey: ['a', 'b'],
  });
  err = expectValidation(() => compileDelete(dialect, composite, 'a'));
  assert.equal(err.message, 'table has no single primary key');

  err = expectValidation(() => compileDelete(dialect, makeSchema(), undefined));
  assert.equal(err.message, 'missing primary key value');

  err = expectValidation(() => compileDelete(dialect, makeSchema(), { id: 1 }));
  assert.equal(err.message, 'invalid primary key value');
});

test('compileDelete: executes against sqlite', async () => {
  const db = makeDb();
  await db.exec(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL
    );
  `);
  await db.run('INSERT INTO posts (title) VALUES (?)', ['one']);
  await db.run('INSERT INTO posts (title) VALUES (?)', ['two']);

  const frag = compileDelete(db.dialect, makeSchema(), 1);
  const result = await db.run(frag.sql, frag.params);
  assert.equal(result.changes, 1);
  assert.deepEqual(await db.all('SELECT id, title FROM posts'), [{ id: 2, title: 'two' }]);

  const missing = compileDelete(db.dialect, makeSchema(), 99);
  const missingResult = await db.run(missing.sql, missing.params);
  assert.equal(missingResult.changes, 0);
});

test('FilterExpr type is constructible from parser output', () => {
  const expr: FilterExpr = parseFilter("title != null && views > 0");
  assert.equal(expr.kind, 'and');
});

// ---------------------------------------------------------------------------
// Non-finite numbers, generated columns and complexity limits (Wave A2)
// ---------------------------------------------------------------------------

function deepNot(depth: number, leaf?: FilterExpr): FilterExpr {
  let expr: FilterExpr = leaf ?? { kind: 'cmp', column: 'title', op: '==', value: 'x' };
  for (let i = 0; i < depth; i += 1) expr = { kind: 'not', expr };
  return expr;
}

function deepAnd(terms: number): FilterExpr {
  let expr: FilterExpr = { kind: 'cmp', column: 'title', op: '==', value: 'x' };
  for (let i = 1; i < terms; i += 1) {
    expr = {
      kind: 'and',
      left: expr,
      right: { kind: 'cmp', column: 'title', op: '==', value: 'x' },
    };
  }
  return expr;
}

test('lexer: numeric literals overflowing to non-finite throw VALIDATION', () => {
  for (const digits of ['9'.repeat(309), '9'.repeat(400)]) {
    let err = expectValidation(() => tokenize(digits));
    assert.equal(err.message, 'filter: number out of range at position 0');
    err = expectValidation(() => tokenize(`-${digits}`));
    assert.equal(err.message, 'filter: number out of range at position 0');
  }
  // Finite large values still tokenize as numbers.
  const tokens = tokenize('9'.repeat(30));
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0]!.type, 'number');
  assert.ok(Number.isFinite((tokens[0] as { value: number }).value));
});

test('lexer: token count over 4096 throws VALIDATION', () => {
  assert.equal(tokenize('a '.repeat(4096)).length, 4096);
  const err = expectValidation(() => tokenize('a '.repeat(4097)));
  assert.equal(err.message, 'filter: too many tokens at position 8192');
});

test('parser: nesting depth limit of 100 applies to parens and unary !', () => {
  for (const depth of [99, 100]) {
    const parens = `${'('.repeat(depth)}a == 1${')'.repeat(depth)}`;
    const ast = parseFilter(parens);
    assert.equal(ast.kind, 'cmp');
    const bangs = `${'!'.repeat(depth)}a == 1`;
    const negated = parseFilter(bangs);
    assert.equal(negated.kind, 'not');
  }
  for (const input of [
    `${'('.repeat(101)}a == 1${')'.repeat(101)}`,
    `${'!'.repeat(101)}a == 1`,
  ]) {
    const err = expectValidation(() => parseFilter(input));
    assert.match(err.message, /^filter: expression too deeply nested at position \d+$/);
  }
});

test('parser: AST node limit rejects >2000 nodes without RangeError', () => {
  // 1001 comparisons + 1000 && nodes = 2001 nodes > 2000.
  const input = `${'a == 1 && '.repeat(1000)}a == 1`;
  const err = expectValidation(() => parseFilter(input));
  assert.match(err.message, /^filter: expression too complex at position \d+$/);
});

test('validateFilter: hand-built deep ASTs throw VALIDATION, not RangeError', () => {
  const schema = makeSchema();
  expectValidation(() => validateFilter(deepNot(5000), schema));
  expectValidation(() => validateFilter(deepAnd(5000), schema));
  // Depth > 100 even when node count is small.
  expectValidation(() => validateFilter(deepNot(101), schema));
  // Within limits works.
  assert.equal(validateFilter(deepNot(100), schema).kind, 'not');
});

test('collectColumns and compileSelect reject hostile deep ASTs with VALIDATION', () => {
  const schema = makeSchema();
  const hostile = deepNot(5000);
  expectValidation(() => collectColumns(hostile));
  expectValidation(() =>
    compileSelect(dialect, schema, emptyQuery({ filter: hostile })),
  );
  expectValidation(() =>
    compileSelect(dialect, schema, emptyQuery({ filter: deepAnd(5000) })),
  );
  // Valid parse output within limits still compiles.
  const frag = compileSelect(
    dialect,
    schema,
    emptyQuery({ filter: parseFilter(`${'!'.repeat(100)}title == 'x'`) }),
  );
  assert.equal(frag.params.length, 3);
});

test('generated columns: insert/update reject writes case-insensitively', () => {
  const schema = makeSchema({
    columns: [
      ...makeSchema().columns,
      col('slug', 'TEXT', { generated: true }),
    ],
  });
  for (const key of ['slug', 'SLUG', 'Slug']) {
    let err = expectValidation(() => compileInsert(dialect, schema, { title: 'x', [key]: 'y' }));
    assert.equal(err.message, 'column slug is generated and cannot be written');
    err = expectValidation(() => compileUpdate(dialect, schema, 1, { [key]: 'y' }));
    assert.equal(err.message, 'column slug is generated and cannot be written');
  }
  // Undefined keys are still skipped on insert.
  const frag = compileInsert(dialect, schema, { title: 'x', slug: undefined });
  assert.equal(frag.sql, 'INSERT INTO "posts" ("title") VALUES (?) RETURNING *');
});

test('generated columns: select, sort and filter still work', () => {
  const schema = makeSchema({
    columns: [
      ...makeSchema().columns,
      col('slug', 'TEXT', { generated: true }),
    ],
  });
  const parsed = parseFilter("SLUG ~ 'abc'");
  const validated = validateSelectQuery(
    emptyQuery({
      filter: parsed,
      select: ['id', 'slug'],
      sort: [{ column: 'slug', direction: 'desc' }],
    }),
    schema,
  );
  assert.deepEqual(validated.select, ['id', 'slug']);
  assert.deepEqual(validated.sort, [{ column: 'slug', direction: 'desc' }]);
  const frag = compileSelect(dialect, schema, emptyQuery({
    filter: parsed,
    select: ['slug'],
    sort: [{ column: 'slug', direction: 'asc' }],
  }));
  assert.equal(
    frag.sql,
    'SELECT "slug" FROM "posts" WHERE instr(lower("slug"), lower(?)) > 0 ORDER BY "slug" ASC LIMIT ? OFFSET ?',
  );
  assert.deepEqual(frag.params, ['abc', 50, 0]);
});

test('normalizeValue/normalizePk reject NaN and Infinity; finite numbers bind', () => {
  const schema = makeSchema();
  for (const bad of [Infinity, -Infinity, NaN]) {
    expectValidation(() => compileInsert(dialect, schema, { views: bad }));
    expectValidation(() => compileUpdate(dialect, schema, 1, { views: bad }));
    expectValidation(() => compileInsert(dialect, schema, { title: 'x', views: Number(bad) }));
    expectValidation(() => compileUpdate(dialect, schema, bad, { title: 'x' }));
    expectValidation(() => compileDelete(dialect, schema, bad));
  }
  const insert = compileInsert(dialect, schema, { title: 'x', views: 1e15 });
  assert.deepEqual(insert.params, ['x', 1e15]);
  const update = compileUpdate(dialect, schema, 1e15, { title: 'x' });
  assert.deepEqual(update.params, ['x', 1e15]);
  const select = compileSelect(
    dialect,
    schema,
    emptyQuery({ filter: parseFilter('views == 1000000000000000') }),
  );
  assert.deepEqual(select.params, [1e15, 50, 0]);
  assert.ok(select.params.every((p) => typeof p === 'number' && Number.isFinite(p)));
});

// ---------------------------------------------------------------------------
// compileAggregate
// ---------------------------------------------------------------------------

test('compileAggregate: emits COUNT(*) with quoted alias and no filter', () => {
  const frag = compileAggregate(dialect, makeSchema(), emptyQuery(), {
    fn: 'count',
    column: '*',
    alias: 'count',
  });
  assert.equal(frag.sql, 'SELECT COUNT(*) AS "count" FROM "posts"');
  assert.deepEqual(frag.params, []);
});

test('compileAggregate: ignores select/sort/limit/offset and binds filter params', () => {
  const frag = compileAggregate(
    dialect,
    makeSchema(),
    emptyQuery({
      filter: parseFilter("TITLE ~ 'hi' && views >= 2"),
      select: ['id'],
      sort: [{ column: 'title', direction: 'desc' }],
      limit: 1,
      offset: 5,
    }),
    { fn: 'count', column: '*', alias: 'count' },
  );
  assert.equal(
    frag.sql,
    'SELECT COUNT(*) AS "count" FROM "posts" WHERE (instr(lower("title"), lower(?)) > 0 AND "views" >= ?)',
  );
  assert.deepEqual(frag.params, ['hi', 2]);
});

test('compileAggregate: aliases and table names are quoted through the dialect', () => {
  const bracketDialect: Dialect = {
    quote: (id: string): string => `[${id}]`,
    placeholder: (index: number): string => `:p${index}`,
  };
  const frag = compileAggregate(
    bracketDialect,
    makeSchema(),
    emptyQuery({ filter: parseFilter('views == 1') }),
    { fn: 'count', column: '*', alias: 'count' },
  );
  assert.equal(frag.sql, 'SELECT COUNT(*) AS [count] FROM [posts] WHERE [views] = :p1');
  assert.deepEqual(frag.params, [1]);
});

test('compileAggregate: validates filter columns case-insensitively and rejects unknown columns', () => {
  const frag = compileAggregate(
    numberedDialect,
    makeSchema(),
    emptyQuery({ filter: parseFilter('TITLE == \'x\'') }),
    { fn: 'count', column: '*', alias: 'count' },
  );
  assert.equal(frag.sql, 'SELECT COUNT(*) AS "count" FROM "posts" WHERE "title" = $1');
  assert.deepEqual(frag.params, ['x']);

  const err = expectValidation(() =>
    compileAggregate(
      dialect,
      makeSchema(),
      emptyQuery({ filter: parseFilter('nope == 1') }),
      { fn: 'count', column: '*', alias: 'count' },
    ),
  );
  assert.match(err.message, /unknown column "nope"/);
});

test('compileAggregate: rejects unsupported specs (fn/column/alias)', () => {
  const schema = makeSchema();
  const badSpecs: unknown[] = [
    { fn: 'sum', column: '*', alias: 'count' },
    { fn: 'count', column: 'id', alias: 'count' },
    { fn: 'count', column: '*', alias: 'total' },
    { fn: 'avg', column: 'views', alias: 'avg' },
    null,
    undefined,
    'count',
  ];
  for (const spec of badSpecs) {
    const err = expectValidation(() =>
      compileAggregate(dialect, schema, emptyQuery(), spec as never),
    );
    assert.match(err.message, /unsupported aggregate/i);
  }
});

test('compileAggregate: handles null filter and undefined filter alike', () => {
  const schema = makeSchema();
  const withNull = compileAggregate(
    dialect,
    schema,
    emptyQuery({ filter: null }),
    { fn: 'count', column: '*', alias: 'count' },
  );
  const withUndefined = compileAggregate(
    dialect,
    schema,
    { ...emptyQuery(), filter: undefined } as unknown as SelectQuery,
    { fn: 'count', column: '*', alias: 'count' },
  );
  assert.equal(withNull.sql, 'SELECT COUNT(*) AS "count" FROM "posts"');
  assert.deepEqual(withUndefined, withNull);
});
