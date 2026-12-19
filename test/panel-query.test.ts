import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LIMIT,
  LIMIT_OPTIONS,
  ROW_AGGREGATES,
  buildFilterExpression,
  buildFilterRowExpression,
  buildListItemsQuery,
  buildQuickSearchExpression,
  coerceFilterLiteral,
  columnAffinity,
  composeRowFilter,
  computePagination,
  defaultSort,
  findColumn,
  formatSortParam,
  hasSinglePk,
  isAutoIncrementPk,
  isCompositePk,
  isPrimaryKeyColumn,
  isSystemTable,
  newFilterRow,
  nonGeneratedColumns,
  parseLimitParam,
  parseOffsetParam,
  parseRowState,
  parseSortParam,
  quoteString,
  resolveSort,
  rowRange,
  rowsUrl,
  searchableTextColumns,
  serializeRowState,
  singlePkColumn,
  sortForColumn,
  toggleSort,
  totalFromMeta,
} from '../src/panel/lib/query.ts';
import type { FilterRow } from '../src/panel/lib/query.ts';
import type { ColumnSchema, SortSpec, TableSchema } from '../src/types.ts';

function col(name: string, type: string, extra: Partial<ColumnSchema> = {}): ColumnSchema {
  return {
    name,
    type,
    notNull: false,
    pk: false,
    autoIncrement: false,
    default: null,
    ...extra,
  };
}

function table(overrides: Partial<TableSchema> = {}): TableSchema {
  return {
    name: 'posts',
    columns: [
      col('id', 'INTEGER', { pk: true, autoIncrement: true }),
      col('title', 'TEXT'),
      col('body', 'TEXT'),
      col('views', 'INTEGER'),
      col('rating', 'REAL'),
      col('meta', 'NUMERIC'),
      col('image', 'BLOB'),
      col('slug', 'TEXT', { generated: true }),
    ],
    primaryKey: ['id'],
    indexes: [],
    ...overrides,
  };
}

// ---- URL state

test('query: parseRowState defaults and valid values', () => {
  assert.deepEqual(parseRowState(undefined), {
    q: '',
    filter: '',
    sort: [],
    limit: DEFAULT_LIMIT,
    offset: 0,
  });
  assert.deepEqual(parseRowState({}), {
    q: '',
    filter: '',
    sort: [],
    limit: DEFAULT_LIMIT,
    offset: 0,
  });
  assert.deepEqual(
    parseRowState({
      q: 'hello world',
      filter: "views > 10 && title ~ 'x'",
      sort: '-views,title',
      limit: '100',
      offset: '200',
    }),
    {
      q: 'hello world',
      filter: "views > 10 && title ~ 'x'",
      sort: [
        { column: 'views', direction: 'desc' },
        { column: 'title', direction: 'asc' },
      ],
      limit: 100,
      offset: 200,
    },
  );
  for (const limit of LIMIT_OPTIONS) {
    assert.equal(parseLimitParam(String(limit)), limit);
  }
});

test('query: parseLimitParam / parseOffsetParam fall back on invalid input', () => {
  assert.equal(parseLimitParam('25'), 25);
  assert.equal(parseLimitParam('50'), 50);
  assert.equal(parseLimitParam('100'), 100);
  assert.equal(parseLimitParam('200'), 200);
  assert.equal(parseLimitParam(undefined), DEFAULT_LIMIT);
  assert.equal(parseLimitParam(''), DEFAULT_LIMIT);
  assert.equal(parseLimitParam('0'), DEFAULT_LIMIT);
  assert.equal(parseLimitParam('-25'), DEFAULT_LIMIT);
  assert.equal(parseLimitParam('30'), DEFAULT_LIMIT);
  assert.equal(parseLimitParam('999'), DEFAULT_LIMIT);
  assert.equal(parseLimitParam('abc'), DEFAULT_LIMIT);
  assert.equal(parseLimitParam('1.5'), DEFAULT_LIMIT);
  assert.equal(parseLimitParam('1e2'), DEFAULT_LIMIT);
  assert.equal(parseLimitParam('99999999999999999999999'), DEFAULT_LIMIT);

  assert.equal(parseOffsetParam('0'), 0);
  assert.equal(parseOffsetParam('123'), 123);
  assert.equal(parseOffsetParam(' 45 '), 45);
  assert.equal(parseOffsetParam(undefined), 0);
  assert.equal(parseOffsetParam(''), 0);
  assert.equal(parseOffsetParam('-1'), 0);
  assert.equal(parseOffsetParam('abc'), 0);
  assert.equal(parseOffsetParam('1.5'), 0);
  assert.equal(parseOffsetParam('99999999999999999999999'), 0);
});

test('query: parseSortParam ignores invalid tokens and formatSortParam round-trips', () => {
  assert.deepEqual(parseSortParam(undefined), []);
  assert.deepEqual(parseSortParam(''), []);
  assert.deepEqual(parseSortParam('id'), [{ column: 'id', direction: 'asc' }]);
  assert.deepEqual(parseSortParam('-id'), [{ column: 'id', direction: 'desc' }]);
  assert.deepEqual(parseSortParam('id,-name, ,bad-name,-,+x, -'), [
    { column: 'id', direction: 'asc' },
    { column: 'name', direction: 'desc' },
  ]);
  assert.deepEqual(parseSortParam('-'), []);
  assert.deepEqual(parseSortParam('--id'), []);
  assert.deepEqual(parseSortParam('1id'), []);
  const sort: SortSpec[] = [
    { column: 'id', direction: 'asc' },
    { column: 'name', direction: 'desc' },
  ];
  assert.equal(formatSortParam(sort), 'id,-name');
  assert.deepEqual(parseSortParam(formatSortParam(sort)), sort);
  assert.equal(formatSortParam([]), '');
});

test('query: serializeRowState omits defaults and round-trips through parseRowState', () => {
  assert.equal(serializeRowState({}), '');
  assert.equal(
    serializeRowState({ q: ' ', filter: ' ', sort: [], limit: DEFAULT_LIMIT, offset: 0 }),
    '',
  );
  const state = {
    q: "it's ok",
    filter: "title ~ 'x' && views > 2",
    sort: [{ column: 'title', direction: 'desc' as const }],
    limit: 100,
    offset: 200,
  };
  const qs = serializeRowState(state);
  assert.equal(
    qs,
    "q=it's%20ok&filter=title%20~%20'x'%20%26%26%20views%20%3E%202&sort=-title&limit=100&offset=200",
  );
  const params = new URLSearchParams(qs);
  assert.deepEqual(Object.fromEntries(params), {
    q: "it's ok",
    filter: "title ~ 'x' && views > 2",
    sort: '-title',
    limit: '100',
    offset: '200',
  });
  assert.deepEqual(parseRowState(Object.fromEntries(params)), state);
  assert.equal(
    rowsUrl('my table', { q: 'a', limit: 50 }),
    '/tables/my%20table?q=a',
  );
  assert.equal(rowsUrl('posts', { limit: 50, offset: 0 }), '/tables/posts');
});

// ---- Strings / coercion

test('query: quoteString doubles single quotes', () => {
  assert.equal(quoteString('hello'), "'hello'");
  assert.equal(quoteString("O'Reilly"), "'O''Reilly'");
  assert.equal(quoteString("''"), "''''''");
  assert.equal(quoteString(''), "''");
  assert.equal(quoteString('a\nb'), "'a\nb'");
});

test('query: columnAffinity mirrors SQLite affinity rules', () => {
  assert.equal(columnAffinity('INTEGER'), 'INTEGER');
  assert.equal(columnAffinity('int'), 'INTEGER');
  assert.equal(columnAffinity('BIGINT'), 'INTEGER');
  assert.equal(columnAffinity('TEXT'), 'TEXT');
  assert.equal(columnAffinity('VARCHAR(20)'), 'TEXT');
  assert.equal(columnAffinity('CLOB'), 'TEXT');
  assert.equal(columnAffinity('BLOB'), 'BLOB');
  assert.equal(columnAffinity(''), 'BLOB');
  assert.equal(columnAffinity('REAL'), 'REAL');
  assert.equal(columnAffinity('DOUBLE'), 'REAL');
  assert.equal(columnAffinity('FLOAT'), 'REAL');
  assert.equal(columnAffinity('NUMERIC'), 'NUMERIC');
  assert.equal(columnAffinity('DECIMAL(10,2)'), 'NUMERIC');
  assert.equal(columnAffinity('BOOLEAN'), 'NUMERIC');
});

test('query: coerceFilterLiteral by column type', () => {
  assert.deepEqual(coerceFilterLiteral('INTEGER', '42'), { ok: true, literal: '42' });
  assert.deepEqual(coerceFilterLiteral('INTEGER', ' -7 '), { ok: true, literal: '-7' });
  assert.equal(coerceFilterLiteral('INTEGER', '3.5').ok, false);
  assert.equal(coerceFilterLiteral('INTEGER', 'abc').ok, false);
  assert.equal(coerceFilterLiteral('INTEGER', '').ok, false);
  assert.equal(coerceFilterLiteral('INTEGER', '9999999999999999999999999999999999999').ok, false);

  assert.deepEqual(coerceFilterLiteral('REAL', '3.14'), { ok: true, literal: '3.14' });
  assert.deepEqual(coerceFilterLiteral('REAL', '-0.5'), { ok: true, literal: '-0.5' });
  assert.deepEqual(coerceFilterLiteral('REAL', '5'), { ok: true, literal: '5' });
  assert.equal(coerceFilterLiteral('REAL', '1.').ok, false);
  assert.equal(coerceFilterLiteral('REAL', 'abc').ok, false);
  assert.equal(coerceFilterLiteral('REAL', '1e3').ok, false);
  assert.equal(coerceFilterLiteral('REAL', '').ok, false);

  assert.deepEqual(coerceFilterLiteral('TEXT', 'hello'), { ok: true, literal: "'hello'" });
  assert.deepEqual(coerceFilterLiteral('TEXT', "O'Reilly"), {
    ok: true,
    literal: "'O''Reilly'",
  });
  assert.deepEqual(coerceFilterLiteral('TEXT', '42'), { ok: true, literal: "'42'" });
  assert.deepEqual(coerceFilterLiteral('TEXT', ''), { ok: true, literal: "''" });

  assert.deepEqual(coerceFilterLiteral('NUMERIC', '42'), { ok: true, literal: '42' });
  assert.deepEqual(coerceFilterLiteral('NUMERIC', '3.5'), { ok: true, literal: '3.5' });
  assert.deepEqual(coerceFilterLiteral('NUMERIC', 'abc'), { ok: true, literal: "'abc'" });
  assert.deepEqual(coerceFilterLiteral('NUMERIC', "a'b"), { ok: true, literal: "'a''b'" });
  assert.deepEqual(coerceFilterLiteral('NUMERIC', ''), { ok: true, literal: "''" });

  const blob = coerceFilterLiteral('BLOB', 'abc');
  assert.equal(blob.ok, false);
  if (!blob.ok) assert.match(blob.error, /BLOB/);
});

// ---- Search + filter composition

test('query: buildQuickSearchExpression uses non-generated TEXT columns with escaping', () => {
  const schema = table();
  assert.equal(
    buildQuickSearchExpression(schema, "it's"),
    "(title ~ 'it''s' || body ~ 'it''s')",
  );
  assert.equal(buildQuickSearchExpression(schema, '  hello  '), "(title ~ 'hello' || body ~ 'hello')");
  assert.equal(buildQuickSearchExpression(schema, ''), null);
  assert.equal(buildQuickSearchExpression(schema, '   '), null);
  // Generated TEXT columns and non-TEXT columns are excluded.
  assert.equal(buildQuickSearchExpression(schema, 'x')?.includes('slug'), false);
  assert.equal(buildQuickSearchExpression(schema, 'x')?.includes('views'), false);

  const one = table({
    columns: [col('id', 'INTEGER', { pk: true }), col('title', 'TEXT')],
  });
  assert.equal(buildQuickSearchExpression(one, 'abc'), "title ~ 'abc'");

  const none = table({
    columns: [col('id', 'INTEGER', { pk: true }), col('n', 'NUMERIC')],
  });
  assert.equal(buildQuickSearchExpression(none, 'abc'), null);
  assert.equal(buildQuickSearchExpression(none, '  '), null);
});

test('query: composeRowFilter parenthesizes quick search and filter', () => {
  const schema = table();
  assert.equal(composeRowFilter('', '', schema), null);
  assert.equal(composeRowFilter('   ', '  ', schema), null);
  assert.equal(
    composeRowFilter('', "views > 10 && title == 'a'", schema),
    "(views > 10 && title == 'a')",
  );
  assert.equal(
    composeRowFilter('hi', '', schema),
    "((title ~ 'hi' || body ~ 'hi'))",
  );
  assert.equal(
    composeRowFilter('hi', "views > 10 || title == 'a'", schema),
    "((title ~ 'hi' || body ~ 'hi')) && (views > 10 || title == 'a')",
  );
  // No searchable columns: the q part is dropped, the filter remains.
  const noText = table({ columns: [col('id', 'INTEGER', { pk: true }), col('views', 'INTEGER')] });
  assert.equal(composeRowFilter('hi', 'views == 1', noText), '(views == 1)');
  assert.equal(composeRowFilter('hi', '', noText), null);
});

// ---- Filter builder pure helpers

test('query: newFilterRow / buildFilterRowExpression operators and null modes', () => {
  const schema = table();
  assert.deepEqual(newFilterRow(schema), { column: 'id', op: '==', value: '' });

  assert.deepEqual(buildFilterRowExpression({ column: 'views', op: '==', value: '12' }, schema), {
    ok: true,
    expression: 'views == 12',
  });
  assert.deepEqual(buildFilterRowExpression({ column: 'views', op: '>=', value: '1' }, schema), {
    ok: true,
    expression: 'views >= 1',
  });
  assert.deepEqual(buildFilterRowExpression({ column: 'rating', op: '<', value: '2.5' }, schema), {
    ok: true,
    expression: 'rating < 2.5',
  });
  assert.deepEqual(buildFilterRowExpression({ column: 'title', op: '!=', value: "a'b" }, schema), {
    ok: true,
    expression: "title != 'a''b'",
  });
  assert.deepEqual(buildFilterRowExpression({ column: 'meta', op: '==', value: '12' }, schema), {
    ok: true,
    expression: 'meta == 12',
  });
  assert.deepEqual(buildFilterRowExpression({ column: 'meta', op: '==', value: 'abc' }, schema), {
    ok: true,
    expression: "meta == 'abc'",
  });
  // `~` always takes a string literal, even on non-TEXT columns.
  assert.deepEqual(buildFilterRowExpression({ column: 'title', op: '~', value: 'hi' }, schema), {
    ok: true,
    expression: "title ~ 'hi'",
  });
  assert.deepEqual(buildFilterRowExpression({ column: 'views', op: '~', value: '1' }, schema), {
    ok: true,
    expression: "views ~ '1'",
  });

  // null modes ignore the value.
  assert.deepEqual(buildFilterRowExpression({ column: 'title', op: 'isNull', value: 'ignored' }, schema), {
    ok: true,
    expression: 'title == null',
  });
  assert.deepEqual(buildFilterRowExpression({ column: 'image', op: 'isNull', value: '' }, schema), {
    ok: true,
    expression: 'image == null',
  });
  assert.deepEqual(buildFilterRowExpression({ column: 'title', op: 'notNull', value: '' }, schema), {
    ok: true,
    expression: 'title != null',
  });
});

test('query: buildFilterRowExpression validation errors', () => {
  const schema = table({
    columns: [
      col('id', 'INTEGER', { pk: true }),
      col('bad name', 'TEXT'),
      col('data', 'BLOB'),
    ],
    primaryKey: ['id'],
  });
  const emptyCol = buildFilterRowExpression({ column: '', op: '==', value: '1' }, schema);
  assert.equal(emptyCol.ok, false);
  const unknown = buildFilterRowExpression({ column: 'nope', op: '==', value: '1' }, schema);
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.match(unknown.error, /Unknown column/);
  const nonIdent = buildFilterRowExpression({ column: 'bad name', op: '==', value: '1' }, schema);
  assert.equal(nonIdent.ok, false);
  if (!nonIdent.ok) assert.match(nonIdent.error, /cannot be used/);
  const blob = buildFilterRowExpression({ column: 'data', op: '==', value: 'x' }, schema);
  assert.equal(blob.ok, false);
  if (!blob.ok) assert.match(blob.error, /BLOB/);
  const blobContains = buildFilterRowExpression({ column: 'data', op: '~', value: 'x' }, schema);
  assert.equal(blobContains.ok, false);
  const badInt = buildFilterRowExpression({ column: 'id', op: '==', value: '1.5' }, schema);
  assert.equal(badInt.ok, false);
  if (!badInt.ok) assert.match(badInt.error, /^id: /);
  // Case-insensitive column lookup resolves to the canonical name.
  assert.deepEqual(buildFilterRowExpression({ column: 'ID', op: '==', value: '1' }, schema), {
    ok: true,
    expression: 'id == 1',
  });
});

test('query: buildFilterExpression joins rows with && / || and reports failing index', () => {
  const schema = table();
  assert.deepEqual(buildFilterExpression([], '&&', schema), { ok: true, expression: '' });
  const rows: FilterRow[] = [
    { column: 'views', op: '>', value: '10' },
    { column: 'title', op: '~', value: 'news' },
    { column: 'rating', op: 'isNull', value: '' },
  ];
  assert.deepEqual(buildFilterExpression(rows, '&&', schema), {
    ok: true,
    expression: "views > 10 && title ~ 'news' && rating == null",
  });
  assert.deepEqual(buildFilterExpression(rows.slice(0, 2), '||', schema), {
    ok: true,
    expression: "views > 10 || title ~ 'news'",
  });
  const bad = buildFilterExpression(
    [
      { column: 'views', op: '>', value: '10' },
      { column: 'views', op: '>', value: 'oops' },
    ],
    '&&',
    schema,
  );
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.index, 1);
});

// ---- Sort

test('query: defaultSort / resolveSort / toggleSort / sortForColumn', () => {
  const schema = table();
  assert.deepEqual(defaultSort(schema), [{ column: 'id', direction: 'asc' }]);
  assert.deepEqual(resolveSort([], schema), [{ column: 'id', direction: 'asc' }]);
  assert.deepEqual(resolveSort([{ column: 'title', direction: 'desc' }], schema), [
    { column: 'title', direction: 'desc' },
  ]);
  const composite = table({ primaryKey: ['a', 'b'] });
  assert.deepEqual(defaultSort(composite), []);
  assert.deepEqual(resolveSort([], composite), []);

  assert.deepEqual(toggleSort([{ column: 'id', direction: 'asc' }], 'id'), [
    { column: 'id', direction: 'desc' },
  ]);
  assert.deepEqual(toggleSort([{ column: 'id', direction: 'desc' }], 'id'), [
    { column: 'id', direction: 'asc' },
  ]);
  assert.deepEqual(toggleSort([{ column: 'id', direction: 'asc' }], 'title'), [
    { column: 'title', direction: 'asc' },
  ]);
  assert.deepEqual(toggleSort([], 'title'), [{ column: 'title', direction: 'asc' }]);
  // Case-insensitive match keeps the canonical column from the current sort.
  assert.deepEqual(toggleSort([{ column: 'id', direction: 'asc' }], 'ID'), [
    { column: 'id', direction: 'desc' },
  ]);
  assert.equal(sortForColumn([{ column: 'id', direction: 'desc' }], 'ID'), 'desc');
  assert.equal(sortForColumn([{ column: 'id', direction: 'desc' }], 'title'), null);
});

// ---- Schema helpers

test('query: schema helpers detect single/composite PKs, autoincrement, system tables', () => {
  const single = table();
  assert.equal(singlePkColumn(single)?.name, 'id');
  assert.equal(hasSinglePk(single), true);
  assert.equal(isCompositePk(single), false);
  assert.equal(isAutoIncrementPk(single.columns[0]!), true);
  assert.equal(isAutoIncrementPk(single.columns[1]!), false);
  assert.equal(isPrimaryKeyColumn(single, 'ID'), true);
  assert.equal(isPrimaryKeyColumn(single, 'title'), false);

  const composite = table({
    columns: [col('a', 'TEXT', { pk: true }), col('b', 'TEXT', { pk: true })],
    primaryKey: ['a', 'b'],
  });
  assert.equal(singlePkColumn(composite), null);
  assert.equal(hasSinglePk(composite), false);
  assert.equal(isCompositePk(composite), true);
  assert.equal(isPrimaryKeyColumn(composite, 'b'), true);
  assert.equal(isPrimaryKeyColumn(composite, 'a'), true);

  const noPk = table({ columns: [col('a', 'TEXT')], primaryKey: [] });
  assert.equal(singlePkColumn(noPk), null);
  assert.equal(hasSinglePk(noPk), false);
  assert.equal(isCompositePk(noPk), false);

  // primaryKey names resolve case-insensitively against columns.
  const mixed = table({
    columns: [col('ID', 'INTEGER', { pk: true })],
    primaryKey: ['id'],
  });
  assert.equal(singlePkColumn(mixed)?.name, 'ID');

  assert.equal(isSystemTable('_cms_roles'), true);
  assert.equal(isSystemTable('_CMS_USERS'), true);
  assert.equal(isSystemTable('posts'), false);
  assert.equal(isSystemTable('_cms'), false);

  assert.equal(findColumn(single, 'TITLE')?.name, 'title');
  assert.equal(findColumn(single, 'missing'), null);
  assert.deepEqual(
    nonGeneratedColumns(single).map((c) => c.name),
    ['id', 'title', 'body', 'views', 'rating', 'meta', 'image'],
  );
  assert.deepEqual(
    searchableTextColumns(single).map((c) => c.name),
    ['title', 'body'],
  );
});

// ---- List query + count aggregate

test('query: buildListItemsQuery includes count aggregate and composed filter/sort', () => {
  const schema = table();
  const state = {
    q: "it's",
    filter: "views > 10 && title ~ 'x'",
    sort: [],
    limit: 100,
    offset: 200,
  };
  const query = buildListItemsQuery(state, schema);
  assert.deepEqual(query, {
    filter: "((title ~ 'it''s' || body ~ 'it''s')) && (views > 10 && title ~ 'x')",
    sort: [{ column: 'id', direction: 'asc' }],
    limit: 100,
    offset: 200,
    aggregates: ['count'],
  });
  assert.deepEqual(ROW_AGGREGATES, ['count']);
  assert.notEqual(query.aggregates, ROW_AGGREGATES);

  const plain = buildListItemsQuery(
    { q: '', filter: '', sort: [{ column: 'title', direction: 'desc' }], limit: 25, offset: 0 },
    schema,
  );
  assert.deepEqual(plain, {
    sort: [{ column: 'title', direction: 'desc' }],
    limit: 25,
    offset: 0,
    aggregates: ['count'],
  });
  assert.equal('filter' in plain, false);

  const composite = table({ primaryKey: ['title', 'body'] });
  const q2 = buildListItemsQuery({ q: '', filter: '', sort: [], limit: 50, offset: 0 }, composite);
  assert.deepEqual(q2.sort, []);
});

// ---- Range / totals

test('query: totalFromMeta and rowRange labels/pages', () => {
  assert.equal(totalFromMeta(undefined), null);
  assert.equal(totalFromMeta({}), null);
  assert.equal(totalFromMeta({ aggregates: {} }), null);
  assert.equal(totalFromMeta({ aggregates: { count: 123 } }), 123);
  assert.equal(totalFromMeta({ aggregates: { count: 0 } }), 0);
  assert.equal(totalFromMeta({ aggregates: { count: -1 } }), null);
  assert.equal(totalFromMeta({ aggregates: { count: Number.NaN } }), null);
  assert.equal(totalFromMeta({ aggregates: { count: Number.POSITIVE_INFINITY } }), null);
  assert.equal(totalFromMeta({ aggregates: { count: 5.9 } }), 5);

  assert.deepEqual(rowRange(0, 50, 50, 123), {
    from: 1,
    to: 50,
    page: 1,
    pages: 3,
    total: 123,
    label: 'Showing 1–50 of 123',
  });
  assert.deepEqual(rowRange(100, 50, 23, 123), {
    from: 101,
    to: 123,
    page: 3,
    pages: 3,
    total: 123,
    label: 'Showing 101–123 of 123',
  });
  assert.deepEqual(rowRange(0, 50, 0, 0), {
    from: 0,
    to: 0,
    page: 1,
    pages: 1,
    total: 0,
    label: 'Showing 0–0 of 0',
  });
  assert.deepEqual(rowRange(0, 50, 50, null), {
    from: 1,
    to: 50,
    page: 1,
    pages: null,
    total: null,
    label: 'Showing 1–50',
  });
  assert.deepEqual(rowRange(0, 50, 0, null), {
    from: 0,
    to: 0,
    page: 1,
    pages: null,
    total: null,
    label: 'No rows',
  });
  assert.equal(rowRange(100, 50, 0, 123).label, 'Showing 0–0 of 123');
  assert.equal(rowRange(100, 50, 0, 123).page, 3);
  // Non-positive/invalid limit falls back defensively.
  assert.equal(rowRange(0, 0, 10, 100).pages, 2);
});

// ---- Effective-limit pagination

test('query: computePagination uses the server-effective limit', () => {
  const first = computePagination(100, 25, 0, 25);
  assert.deepEqual(first, {
    limit: 25,
    offset: 0,
    hasNext: true,
    hasPrev: false,
    prevOffset: 0,
    nextOffset: 25,
    page: 1,
    pages: 4,
    range: {
      from: 1,
      to: 25,
      page: 1,
      pages: 4,
      total: 100,
      label: 'Showing 1–25 of 100',
    },
  });

  // Server clamped requested limit 50 down to effective limit 3.
  const clamped = computePagination(10, 3, 0, 3);
  assert.equal(clamped.limit, 3);
  assert.equal(clamped.hasNext, true);
  assert.equal(clamped.nextOffset, 3);
  assert.equal(clamped.page, 1);
  assert.equal(clamped.pages, 4);
  assert.equal(clamped.range.label, 'Showing 1–3 of 10');

  const lastClamped = computePagination(10, 3, 9, 1);
  assert.equal(lastClamped.page, 4);
  assert.equal(lastClamped.pages, 4);
  assert.equal(lastClamped.hasNext, false);
  assert.equal(lastClamped.hasPrev, true);
  assert.equal(lastClamped.prevOffset, 6);
  assert.equal(lastClamped.nextOffset, 12);
  assert.equal(lastClamped.range.label, 'Showing 10–10 of 10');
});

test('query: computePagination handles unknown totals, empty results and invalid limits', () => {
  const unknown = computePagination(null, 50, 0, 50);
  assert.equal(unknown.pages, null);
  assert.equal(unknown.hasNext, true);
  assert.equal(unknown.range.label, 'Showing 1–50');

  const shortUnknown = computePagination(null, 50, 0, 12);
  assert.equal(shortUnknown.hasNext, false);
  assert.equal(shortUnknown.range.label, 'Showing 1–12');

  const emptyUnknown = computePagination(null, 50, 0, 0);
  assert.equal(emptyUnknown.hasNext, false);
  assert.equal(emptyUnknown.range.label, 'No rows');

  const zeroTotal = computePagination(0, 50, 0, 0);
  assert.equal(zeroTotal.hasNext, false);
  assert.equal(zeroTotal.page, 1);
  assert.equal(zeroTotal.pages, 1);
  assert.equal(zeroTotal.range.label, 'Showing 0–0 of 0');

  // Invalid effective limit falls back to DEFAULT_LIMIT.
  const fallback = computePagination(100, 0, 0, 50);
  assert.equal(fallback.limit, DEFAULT_LIMIT);
  assert.equal(fallback.hasNext, true);
  assert.equal(fallback.pages, 2);
  assert.equal(computePagination(100, Number.NaN, 0, 50).limit, DEFAULT_LIMIT);

  // Negative/invalid offset normalised to 0.
  const badOffset = computePagination(10, 5, -3, 5);
  assert.equal(badOffset.offset, 0);
  assert.equal(badOffset.hasPrev, false);
  assert.equal(badOffset.page, 1);
});
