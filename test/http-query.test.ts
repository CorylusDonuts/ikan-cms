import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '../src/errors.ts';
import type { ColumnSchema, TableSchema } from '../src/types.ts';
import { parseRowQuery, parsePk, coerceBody, parseAggregates } from '../src/http/query.ts';

function col(name: string, type: string, opts: { pk?: boolean } = {}): ColumnSchema {
  return {
    name,
    type,
    notNull: opts.pk === true,
    pk: opts.pk === true,
    autoIncrement: false,
    default: null,
  };
}

function makeSchema(
  columns: ColumnSchema[],
  primaryKey: string[] = columns.filter((c) => c.pk).map((c) => c.name),
  name = 'items',
): TableSchema {
  return { name, columns, primaryKey, indexes: [] };
}

const itemsSchema = makeSchema([
  col('id', 'INTEGER', { pk: true }),
  col('Name', 'TEXT'),
  col('price', 'REAL'),
  col('active', 'INTEGER'),
]);

const cfg = { defaultLimit: 50, maxLimit: 200 };

function expectValidation(fn: () => unknown, label = ''): void {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof HttpError, `${label}: expected HttpError, got ${String(err)}`);
    assert.equal(err.status, 400, `${label}: status`);
    assert.equal(err.code, 'VALIDATION', `${label}: code`);
    return;
  }
  assert.fail(`${label}: expected HttpError to be thrown`);
}

function q(s: string): URLSearchParams {
  return new URLSearchParams(s);
}

// ---- parseRowQuery: defaults / empty values ----

test('parseRowQuery defaults on empty params', () => {
  assert.deepEqual(parseRowQuery(q(''), itemsSchema, cfg), {
    filter: null,
    select: null,
    sort: [],
    limit: 50,
    offset: 0,
  });
});

test('parseRowQuery treats empty filter/select/sort/limit/offset as absent', () => {
  const res = parseRowQuery(
    q('filter=&select=&sort=&limit=&offset='),
    itemsSchema,
    cfg,
  );
  assert.deepEqual(res, {
    filter: null,
    select: null,
    sort: [],
    limit: 50,
    offset: 0,
  });
});

test('parseRowQuery uses configured default and max limits', () => {
  const res = parseRowQuery(q(''), itemsSchema, { defaultLimit: 25, maxLimit: 100 });
  assert.equal(res.limit, 25);
  assert.equal(parseRowQuery(q('limit=100'), itemsSchema, { defaultLimit: 25, maxLimit: 100 }).limit, 100);
  assert.equal(parseRowQuery(q('limit=101'), itemsSchema, { defaultLimit: 25, maxLimit: 100 }).limit, 100);
});

// ---- filter ----

test('parseRowQuery filter parses and canonicalizes columns', () => {
  const res = parseRowQuery(q('filter=name == \'abc\''), itemsSchema, cfg);
  assert.deepEqual(res.filter, {
    kind: 'cmp',
    column: 'Name',
    op: '==',
    value: 'abc',
  });
});

test('parseRowQuery filter with and/or/not/contains/null canonicalizes', () => {
  const res = parseRowQuery(
    q('filter=' + encodeURIComponent("!(name ~ 'x') && price >= 2 || id != null")),
    itemsSchema,
    cfg,
  );
  assert.deepEqual(res.filter, {
    kind: 'or',
    left: {
      kind: 'and',
      left: {
        kind: 'not',
        expr: { kind: 'contains', column: 'Name', value: 'x' },
      },
      right: { kind: 'cmp', column: 'price', op: '>=', value: 2 },
    },
    right: { kind: 'isNull', column: 'id', negated: true },
  });
});

test('parseRowQuery invalid filter syntax throws VALIDATION 400', () => {
  expectValidation(() => parseRowQuery(q('filter=' + encodeURIComponent('name ==')), itemsSchema, cfg), 'syntax');
  expectValidation(() => parseRowQuery(q('filter=' + encodeURIComponent('(name == 1')), itemsSchema, cfg), 'unclosed');
  expectValidation(() => parseRowQuery(q('filter=' + encodeURIComponent('name <')), itemsSchema, cfg), 'missing value');
});

test('parseRowQuery filter unknown column throws VALIDATION 400', () => {
  expectValidation(() => parseRowQuery(q('filter=' + encodeURIComponent('nope == 1')), itemsSchema, cfg), 'unknown');
});

// ---- select ----

test('parseRowQuery select splits, trims, drops empties, canonicalizes', () => {
  const res = parseRowQuery(q('select=' + encodeURIComponent(' name , , PRICE ,id, ')), itemsSchema, cfg);
  assert.deepEqual(res.select, ['Name', 'price', 'id']);
});

test('parseRowQuery select with only commas/whitespace becomes null', () => {
  assert.equal(parseRowQuery(q('select=' + encodeURIComponent(', ,,')), itemsSchema, cfg).select, null);
  assert.equal(parseRowQuery(q('select=' + encodeURIComponent('   ')), itemsSchema, cfg).select, null);
});

test('parseRowQuery select single column', () => {
  assert.deepEqual(parseRowQuery(q('select=name'), itemsSchema, cfg).select, ['Name']);
});

test('parseRowQuery select unknown column throws VALIDATION 400', () => {
  expectValidation(() => parseRowQuery(q('select=name,nope'), itemsSchema, cfg), 'unknown select');
});

// ---- sort ----

test('parseRowQuery sort parses asc/desc combinations', () => {
  const res = parseRowQuery(q('sort=' + encodeURIComponent(' name, -PRICE ,id')), itemsSchema, cfg);
  assert.deepEqual(res.sort, [
    { column: 'Name', direction: 'asc' },
    { column: 'price', direction: 'desc' },
    { column: 'id', direction: 'asc' },
  ]);
});

test('parseRowQuery sort single desc canonicalizes column', () => {
  const res = parseRowQuery(q('sort=' + encodeURIComponent('-name')), itemsSchema, cfg);
  assert.deepEqual(res.sort, [{ column: 'Name', direction: 'desc' }]);
});

test('parseRowQuery malformed sort tokens throw VALIDATION 400', () => {
  const malformed = ['-', 'name,', ',name', 'name,,id', 'na-me', 'name; DROP', '- name', '1abc', 'na me', 'name!'];
  for (const raw of malformed) {
    expectValidation(() => parseRowQuery(q('sort=' + encodeURIComponent(raw)), itemsSchema, cfg), `sort ${raw}`);
  }
});

test('parseRowQuery sort unknown column throws VALIDATION 400', () => {
  expectValidation(() => parseRowQuery(q('sort=nope'), itemsSchema, cfg), 'unknown sort');
  expectValidation(() => parseRowQuery(q('sort=-nope'), itemsSchema, cfg), 'unknown desc sort');
});

// ---- limit / offset ----

test('parseRowQuery limit parses valid values and clamps', () => {
  assert.equal(parseRowQuery(q('limit=10'), itemsSchema, cfg).limit, 10);
  assert.equal(parseRowQuery(q('limit=0'), itemsSchema, cfg).limit, 0);
  assert.equal(parseRowQuery(q('limit=200'), itemsSchema, cfg).limit, 200);
  assert.equal(parseRowQuery(q('limit=201'), itemsSchema, cfg).limit, 200);
  assert.equal(parseRowQuery(q('limit=999999'), itemsSchema, cfg).limit, 200);
});

test('parseRowQuery invalid limit throws VALIDATION 400', () => {
  for (const raw of ['abc', '-1', '1.5', ' 5', '5 ', '+5', '1e3', '0x10', 'NaN', 'Infinity', '5a']) {
    expectValidation(() => parseRowQuery(q('limit=' + encodeURIComponent(raw)), itemsSchema, cfg), `limit ${raw}`);
  }
});

test('parseRowQuery offset parses valid values', () => {
  assert.equal(parseRowQuery(q('offset=0'), itemsSchema, cfg).offset, 0);
  assert.equal(parseRowQuery(q('offset=25'), itemsSchema, cfg).offset, 25);
  assert.equal(parseRowQuery(q('offset=100000'), itemsSchema, cfg).offset, 100000);
});

test('parseRowQuery invalid offset throws VALIDATION 400', () => {
  for (const raw of ['abc', '-1', '1.5', ' 5', '+1', '1e2']) {
    expectValidation(() => parseRowQuery(q('offset=' + encodeURIComponent(raw)), itemsSchema, cfg), `offset ${raw}`);
  }
});

test('parseRowQuery rejects huge (unsafe) limit/offset digit strings with VALIDATION 400', () => {
  for (const raw of ['9'.repeat(16), '9'.repeat(30), '9007199254740992', '999999999999999999999']) {
    expectValidation(() => parseRowQuery(q('offset=' + raw), itemsSchema, cfg), `offset ${raw}`);
    expectValidation(() => parseRowQuery(q('limit=' + raw), itemsSchema, cfg), `limit ${raw}`);
  }
});

test('parseRowQuery accepts safe max offset and rejects 2^53', () => {
  assert.equal(
    parseRowQuery(q('offset=9007199254740991'), itemsSchema, cfg).offset,
    9007199254740991,
  );
  expectValidation(
    () => parseRowQuery(q('offset=9007199254740992'), itemsSchema, cfg),
    'offset 2^53',
  );
});

test('parseRowQuery clamps huge-but-safe limit to maxLimit, rejects unsafe', () => {
  assert.equal(
    parseRowQuery(q('limit=9007199254740991'), itemsSchema, cfg).limit,
    200,
  );
  assert.equal(
    parseRowQuery(q('limit=9007199254740990'), itemsSchema, { defaultLimit: 50, maxLimit: 1000 }).limit,
    1000,
  );
  expectValidation(
    () => parseRowQuery(q('limit=9007199254740992'), itemsSchema, cfg),
    'limit 2^53',
  );
});

// ---- combined / unknown params ----

test('parseRowQuery ignores unknown query params', () => {
  const res = parseRowQuery(
    q('unknown=1&foo=bar&limit=10&baz=&select=id&offset=3&other=x'),
    itemsSchema,
    cfg,
  );
  assert.deepEqual(res, {
    filter: null,
    select: ['id'],
    sort: [],
    limit: 10,
    offset: 3,
  });
});

test('parseRowQuery combines filter, select, sort, limit, offset', () => {
  const params = q(
    'filter=' + encodeURIComponent("active == true && name ~ 'a'") +
      '&select=' + encodeURIComponent('id,name') +
      '&sort=' + encodeURIComponent('-name,id') +
      '&limit=500&offset=7',
  );
  const res = parseRowQuery(params, itemsSchema, cfg);
  assert.deepEqual(res, {
    filter: {
      kind: 'and',
      left: { kind: 'cmp', column: 'active', op: '==', value: true },
      right: { kind: 'contains', column: 'Name', value: 'a' },
    },
    select: ['id', 'Name'],
    sort: [
      { column: 'Name', direction: 'desc' },
      { column: 'id', direction: 'asc' },
    ],
    limit: 200,
    offset: 7,
  });
});

// ---- parsePk ----

const intPkSchema = makeSchema([col('id', 'INTEGER', { pk: true }), col('name', 'TEXT')]);
const realPkSchema = makeSchema([col('score', 'REAL', { pk: true }), col('name', 'TEXT')]);
const textPkSchema = makeSchema([col('name', 'TEXT', { pk: true }), col('value', 'TEXT')]);
const noPkSchema = makeSchema([col('a', 'INTEGER'), col('b', 'TEXT')], []);
const compositePkSchema = makeSchema(
  [col('a', 'INTEGER', { pk: true }), col('b', 'TEXT', { pk: true })],
  ['a', 'b'],
);

test('parsePk integer primary key', () => {
  assert.equal(parsePk('42', intPkSchema), 42);
  assert.equal(parsePk('0', intPkSchema), 0);
  assert.equal(parsePk('-7', intPkSchema), -7);
  assert.equal(parsePk('007', intPkSchema), 7);
});

test('parsePk real primary key', () => {
  assert.equal(parsePk('1.25', realPkSchema), 1.25);
  assert.equal(parsePk('-3.5', realPkSchema), -3.5);
  assert.equal(parsePk('3', realPkSchema), 3);
  assert.equal(parsePk('0', realPkSchema), 0);
});

test('parsePk numeric invalid values throw VALIDATION 400', () => {
  const bad = ['abc', '', 'NaN', 'Infinity', '-Infinity', '1e5', '1.', '.5', '1.2.3', '--1', ' 1', '1 ', '0x10', '1,2'];
  for (const raw of bad) {
    expectValidation(() => parsePk(raw, intPkSchema), `int pk ${raw}`);
    expectValidation(() => parsePk(raw, realPkSchema), `real pk ${raw}`);
  }
});

test('parsePk numeric overflow to infinity throws VALIDATION 400', () => {
  const huge = '9'.repeat(400);
  expectValidation(() => parsePk(huge, intPkSchema), 'huge int');
  expectValidation(() => parsePk(huge, realPkSchema), 'huge real');
});

test('parsePk integer primary key rejects decimals and unsafe integers', () => {
  for (const raw of ['1.5', '-1.5', '1.0', '9007199254740992', '999999999999999999999']) {
    expectValidation(() => parsePk(raw, intPkSchema), `int pk ${raw}`);
  }
  assert.equal(parsePk('9007199254740991', intPkSchema), 9007199254740991);
  assert.equal(parsePk('-9007199254740991', intPkSchema), -9007199254740991);
});

test('parsePk real primary key accepts finite decimals without requiring safe integer', () => {
  assert.equal(parsePk('1.5', realPkSchema), 1.5);
  assert.equal(parsePk('-0.125', realPkSchema), -0.125);
  assert.equal(parsePk('9007199254740992', realPkSchema), 9007199254740992);
  assert.equal(parsePk('123.456789', realPkSchema), 123.456789);
});

test('parsePk text primary key uses the ~-escape protocol', () => {
  // Empty string and values starting with '~' (including '.'/'..') round-trip
  // unambiguously: '~' -> '', '~~' -> '~', '~.' -> '.', etc.
  assert.equal(parsePk('~', textPkSchema), '');
  assert.equal(parsePk('~~', textPkSchema), '~');
  assert.equal(parsePk('~~~', textPkSchema), '~~');
  assert.equal(parsePk('~.', textPkSchema), '.');
  assert.equal(parsePk('~..', textPkSchema), '..');
  assert.equal(parsePk('~alice', textPkSchema), 'alice');
  assert.equal(parsePk('~%2E', textPkSchema), '%2E');
  // Normal values pass through unchanged.
  assert.equal(parsePk('alice', textPkSchema), 'alice');
  assert.equal(parsePk('123', textPkSchema), '123');
  assert.equal(parsePk('a.b', textPkSchema), 'a.b');
  assert.equal(parsePk('.', textPkSchema), '.');
  assert.equal(parsePk('..', textPkSchema), '..');
  assert.equal(parsePk('-5', textPkSchema), '-5');
});

test('parsePk text primary key round-trips the panel pkPath encoding', () => {
  const pkPath = (value: string): string =>
    value === ''
      ? '~'
      : value.startsWith('~') || value === '.' || value === '..'
        ? '~' + encodeURIComponent(value)
        : encodeURIComponent(value);
  for (const value of ['', '~', '~~', '~~~', '.', '..', '~.', '~..', 'a.b', 'alice', '123', 'a/b c']) {
    // The router percent-decodes each path segment before parsePk sees it.
    assert.equal(
      parsePk(decodeURIComponent(pkPath(value)), textPkSchema),
      value,
      JSON.stringify(value),
    );
  }
});

test('parsePk numeric types apply ~-unescape before validation', () => {
  assert.equal(parsePk('~42', intPkSchema), 42);
  assert.equal(parsePk('~-7', intPkSchema), -7);
  assert.equal(parsePk('~1.25', realPkSchema), 1.25);
  // Unescaping to a non-numeric value still fails validation.
  for (const raw of ['~', '~~', '~abc', '~', '~1.5']) {
    expectValidation(() => parsePk(raw, intPkSchema), `int pk ${raw}`);
  }
  for (const raw of ['~', '~~', '~abc']) {
    expectValidation(() => parsePk(raw, realPkSchema), `real pk ${raw}`);
  }
  // Numeric values without the escape prefix are unaffected.
  assert.equal(parsePk('42', intPkSchema), 42);
  assert.equal(parsePk('1.25', realPkSchema), 1.25);
});

test('parsePk non-integer/non-real pk type passes raw through', () => {
  const numericSchema = makeSchema([col('k', 'NUMERIC', { pk: true })]);
  assert.equal(parsePk('abc', numericSchema), 'abc');
  assert.equal(parsePk('~', numericSchema), '');
});

test('parsePk requires a single primary key', () => {
  expectValidation(() => parsePk('1', noPkSchema), 'no pk');
  expectValidation(() => parsePk('1', compositePkSchema), 'composite pk');
});

test('parsePk type matching is case-insensitive', () => {
  const lowerSchema = makeSchema([col('id', 'integer', { pk: true })]);
  assert.equal(parsePk('12', lowerSchema), 12);
  expectValidation(() => parsePk('x', lowerSchema), 'lower int invalid');
});

// ---- coerceBody ----

test('coerceBody accepts plain object and returns it', () => {
  const obj = { a: 1, b: 'x', c: null, d: [1, 2] };
  const res = coerceBody(obj);
  assert.equal(res, obj);
  assert.deepEqual(res, obj);
  assert.deepEqual(coerceBody({}), {});
});

test('coerceBody rejects arrays, null, undefined, and primitives', () => {
  for (const value of [[], [1, 2], null, undefined, 'str', 42, 0, true, false]) {
    expectValidation(() => coerceBody(value), `coerceBody ${String(value)}`);
  }
});

// ---- non-finite literals and complexity limits ----

test('parseRowQuery filter with overflowing numeric literal throws VALIDATION 400', () => {
  expectValidation(
    () => parseRowQuery(q('filter=' + encodeURIComponent(`id == ${'9'.repeat(400)}`)), itemsSchema, cfg),
    'huge positive',
  );
  expectValidation(
    () => parseRowQuery(q('filter=' + encodeURIComponent(`id == -${'9'.repeat(400)}`)), itemsSchema, cfg),
    'huge negative',
  );
});

test('parseRowQuery filter with deeply nested parens throws VALIDATION 400, not RangeError', () => {
  const nested = `${'('.repeat(150)}id == 1${')'.repeat(150)}`;
  expectValidation(
    () => parseRowQuery(q('filter=' + encodeURIComponent(nested)), itemsSchema, cfg),
    'nested parens',
  );
});

// ---- parseAggregates ----

test('parseAggregates: absent/null/empty -> []', () => {
  assert.deepEqual(parseAggregates(null), []);
  assert.deepEqual(parseAggregates(''), []);
});

test('parseAggregates: count token returns canonical count spec', () => {
  const expected = [{ fn: 'count', column: '*', alias: 'count' }];
  assert.deepEqual(parseAggregates('count'), expected);
  assert.deepEqual(parseAggregates(' count '), expected);
  // Trimming applies per comma-separated token as well.
  assert.deepEqual(parseAggregates('\tcount\n'), expected);
});

test('parseAggregates: unknown aggregates -> VALIDATION 400', () => {
  for (const raw of ['sum', 'avg', 'min', 'max', 'COUNT', 'Count', 'count(*)', 'count,sum', 'sum,count']) {
    expectValidation(() => parseAggregates(raw), `unknown ${JSON.stringify(raw)}`);
  }
});

test('parseAggregates: duplicate count -> VALIDATION 400', () => {
  for (const raw of ['count,count', 'count, count', ' count , count ', 'count,count,count']) {
    expectValidation(() => parseAggregates(raw), `duplicate ${JSON.stringify(raw)}`);
  }
});

test('parseAggregates: empty comma tokens -> VALIDATION 400', () => {
  for (const raw of [',', ' ', '  \t ', 'count,', ',count', 'count,,count', 'count, ,count']) {
    expectValidation(() => parseAggregates(raw), `empty token ${JSON.stringify(raw)}`);
  }
});
