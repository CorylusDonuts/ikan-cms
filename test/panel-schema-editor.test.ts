import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COLLATE_OPTIONS,
  COLUMN_TYPES,
  DEFAULT_MODE_OPTIONS,
  DEFAULT_MODES,
  buildColumnSpec,
  buildIndexSpec,
  buildTableSpec,
  columnDropDisabledReason,
  columnFlagLabels,
  confirmDropTable,
  emptyTableDraftErrors,
  findSchemaByName,
  indexAutoName,
  indexLabel,
  isAutoIndex,
  isSystemSchemaName,
  newColumnDraft,
  newIndexDraft,
  resolveColumnDefault,
} from '../src/panel/lib/schema-editor.ts';
import type { ColumnDraft, IndexDraft } from '../src/panel/lib/schema-editor.ts';
import type { ColumnSchema, IndexSchema, TableSchema } from '../src/types.ts';

function col(overrides: Partial<ColumnDraft> = {}): ColumnDraft {
  return newColumnDraft({ name: 'name', type: 'TEXT', ...overrides });
}

function idx(overrides: Partial<IndexDraft> = {}): IndexDraft {
  return newIndexDraft({ columns: ['name'], ...overrides });
}

// ---- Drafts / options

test('schema-editor: option lists and draft defaults', () => {
  assert.deepEqual(COLUMN_TYPES, ['INTEGER', 'TEXT', 'REAL', 'BLOB', 'NUMERIC']);
  assert.deepEqual([...DEFAULT_MODES], [
    'none',
    'number',
    'text',
    'boolean',
    'CURRENT_TIMESTAMP',
    'CURRENT_DATE',
    'CURRENT_TIME',
  ]);
  assert.equal(DEFAULT_MODE_OPTIONS.length, DEFAULT_MODES.length);
  assert.deepEqual(
    COLLATE_OPTIONS.map((o) => o.value),
    ['', 'NOCASE', 'BINARY', 'RTRIM'],
  );

  assert.deepEqual(newColumnDraft(), {
    name: '',
    type: 'TEXT',
    primaryKey: false,
    autoIncrement: false,
    notNull: false,
    unique: false,
    defaultMode: 'none',
    defaultNumber: '',
    defaultText: '',
    defaultBool: false,
    collate: '',
  });

  const overridden = newColumnDraft({ name: 'id', type: 'INTEGER', primaryKey: true });
  assert.equal(overridden.name, 'id');
  assert.equal(overridden.type, 'INTEGER');
  assert.equal(overridden.primaryKey, true);
  assert.equal(newColumnDraft().name, '');

  const index = newIndexDraft({ columns: ['a', 'b'], unique: true });
  assert.deepEqual(index, { name: '', columns: ['a', 'b'], unique: true });
  const source = ['x'];
  const copy = newIndexDraft({ columns: source });
  source.push('y');
  assert.deepEqual(copy.columns, ['x']);
  assert.deepEqual(newIndexDraft(), { name: '', columns: [], unique: false });
});

// ---- Defaults

test('schema-editor: resolveColumnDefault maps modes to ColumnSpec defaults', () => {
  assert.deepEqual(resolveColumnDefault({ ...newColumnDraft(), defaultMode: 'none' }), {
    ok: true,
    value: undefined,
  });
  assert.deepEqual(resolveColumnDefault({ ...newColumnDraft(), defaultMode: 'number', defaultNumber: '42' }), {
    ok: true,
    value: 42,
  });
  assert.deepEqual(
    resolveColumnDefault({ ...newColumnDraft(), defaultMode: 'number', defaultNumber: ' -1.5e2 ' }),
    { ok: true, value: -150 },
  );
  assert.deepEqual(resolveColumnDefault({ ...newColumnDraft(), defaultMode: 'number', defaultNumber: '.5' }), {
    ok: true,
    value: 0.5,
  });
  assert.deepEqual(
    resolveColumnDefault({ ...newColumnDraft(), defaultMode: 'text', defaultText: "it's ok" }),
    { ok: true, value: "it's ok" },
  );
  assert.deepEqual(resolveColumnDefault({ ...newColumnDraft(), defaultMode: 'text', defaultText: '' }), {
    ok: true,
    value: '',
  });
  assert.deepEqual(
    resolveColumnDefault({ ...newColumnDraft(), defaultMode: 'boolean', defaultBool: true }),
    { ok: true, value: true },
  );
  assert.deepEqual(
    resolveColumnDefault({ ...newColumnDraft(), defaultMode: 'boolean', defaultBool: false }),
    { ok: true, value: false },
  );

  for (const keyword of ['CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIME'] as const) {
    assert.deepEqual(
      resolveColumnDefault({ ...newColumnDraft(), defaultMode: keyword }),
      { ok: true, value: keyword },
    );
  }

  const emptyNumber = resolveColumnDefault({ ...newColumnDraft(), defaultMode: 'number', defaultNumber: '  ' });
  assert.equal(emptyNumber.ok, false);
  for (const bad of ['abc', '0x10', '1,000', 'Infinity', 'NaN', '1.2.3']) {
    const result = resolveColumnDefault({ ...newColumnDraft(), defaultMode: 'number', defaultNumber: bad });
    assert.equal(result.ok, false, `expected ${bad} to be rejected`);
  }
});

test('schema-editor: buildColumnSpec create mode full column and default coercion', () => {
  const full = buildColumnSpec(
    col({
      name: 'id',
      type: 'INTEGER',
      primaryKey: true,
      autoIncrement: true,
      notNull: true,
      unique: true,
      defaultMode: 'number',
      defaultNumber: '7',
      collate: 'NOCASE',
    }),
  );
  assert.deepEqual(full, {
    ok: true,
    spec: {
      name: 'id',
      type: 'INTEGER',
      notNull: true,
      primaryKey: true,
      autoIncrement: true,
      unique: true,
      default: 7,
      collate: 'NOCASE',
    },
  });

  const textDefault = buildColumnSpec(
    col({ name: 'status', defaultMode: 'text', defaultText: 'draft' }),
  );
  assert.deepEqual(textDefault, {
    ok: true,
    spec: { name: 'status', type: 'TEXT', default: 'draft' },
  });

  const booleanDefault = buildColumnSpec(
    col({ name: 'active', type: 'INTEGER', defaultMode: 'boolean', defaultBool: true }),
  );
  assert.deepEqual(booleanDefault, {
    ok: true,
    spec: { name: 'active', type: 'INTEGER', default: true },
  });

  const current = buildColumnSpec(col({ name: 'created', defaultMode: 'CURRENT_TIMESTAMP' }));
  assert.deepEqual(current, {
    ok: true,
    spec: { name: 'created', type: 'TEXT', default: 'CURRENT_TIMESTAMP' },
  });

  // Lowercase collate is normalized; false flags and absent default are omitted.
  const minimal = buildColumnSpec(col({ name: 'note', collate: 'nocase' as ColumnDraft['collate'] }));
  assert.deepEqual(minimal, {
    ok: true,
    spec: { name: 'note', type: 'TEXT', collate: 'NOCASE' },
  });

  // Type aliases normalize like the engine.
  const alias = buildColumnSpec(col({ name: 'flag', type: 'BOOLEAN' }));
  assert.deepEqual(alias, { ok: true, spec: { name: 'flag', type: 'INTEGER' } });

  // NOT NULL without a default is allowed on create.
  const notNull = buildColumnSpec(col({ name: 'required', notNull: true }));
  assert.deepEqual(notNull, {
    ok: true,
    spec: { name: 'required', type: 'TEXT', notNull: true },
  });

  // Empty text default is a valid literal (quoted by the server).
  const emptyText = buildColumnSpec(col({ name: 'blank', defaultMode: 'text', defaultText: '' }));
  assert.deepEqual(emptyText, {
    ok: true,
    spec: { name: 'blank', type: 'TEXT', default: '' },
  });
});

test('schema-editor: buildColumnSpec mirrors identifier, type, autoincrement and collate rules', () => {
  const emptyName = buildColumnSpec(col({ name: '' }));
  assert.equal(emptyName.ok, false);
  assert.match(emptyName.ok ? '' : emptyName.errors.name ?? '', /required/);

  for (const bad of ['1abc', 'has space', 'has-dash', 'a'.repeat(64), 'select', '_cms_secret', 'sqlite_x']) {
    const result = buildColumnSpec(col({ name: bad }));
    assert.equal(result.ok, false, `expected column name ${JSON.stringify(bad)} to fail`);
    assert.ok(!result.ok && result.errors.name !== undefined);
  }
  assert.equal(buildColumnSpec(col({ name: 'a'.repeat(63) })).ok, true);
  assert.equal(buildColumnSpec(col({ name: '_ok' })).ok, true);

  const badType = buildColumnSpec(col({ type: 'FLOAT' }));
  assert.equal(badType.ok, false);
  assert.ok(!badType.ok && badType.errors.type !== undefined);

  const badCollate = buildColumnSpec(col({ collate: 'NOCASE ' as ColumnDraft['collate'] }));
  assert.equal(badCollate.ok, true, 'surrounding whitespace is normalized');
  const invalidCollate = buildColumnSpec(col({ collate: 'BAD' as ColumnDraft['collate'] }));
  assert.equal(invalidCollate.ok, false);
  assert.ok(!invalidCollate.ok && invalidCollate.errors.collate !== undefined);

  const autoNoPk = buildColumnSpec(col({ name: 'id', type: 'INTEGER', autoIncrement: true }));
  assert.equal(autoNoPk.ok, false);
  assert.match(autoNoPk.ok ? '' : autoNoPk.errors.autoIncrement ?? '', /requires PRIMARY KEY/);

  const autoTextPk = buildColumnSpec(
    col({ name: 'id', type: 'TEXT', primaryKey: true, autoIncrement: true }),
  );
  assert.equal(autoTextPk.ok, false);
  assert.match(autoTextPk.ok ? '' : autoTextPk.errors.autoIncrement ?? '', /INTEGER primary key/);

  const autoIntPk = buildColumnSpec(
    col({ name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true }),
  );
  assert.equal(autoIntPk.ok, true);

  const badDefault = buildColumnSpec(col({ defaultMode: 'number', defaultNumber: 'nope' }));
  assert.equal(badDefault.ok, false);
  assert.ok(!badDefault.ok && badDefault.errors.default !== undefined);
});

test('schema-editor: buildColumnSpec add-column mode enforces SQLite limits', () => {
  const ok = buildColumnSpec(col({ name: 'extra', type: 'INTEGER', notNull: true }), {
    mode: 'addColumn',
  });
  assert.deepEqual(ok, {
    ok: true,
    spec: { name: 'extra', type: 'INTEGER', notNull: true },
  });

  const withDefault = buildColumnSpec(
    col({ name: 'extra', defaultMode: 'text', defaultText: 'x' }),
    { mode: 'addColumn' },
  );
  assert.deepEqual(withDefault, {
    ok: true,
    spec: { name: 'extra', type: 'TEXT', default: 'x' },
  });

  const pk = buildColumnSpec(
    col({ name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true, unique: true }),
    { mode: 'addColumn' },
  );
  assert.equal(pk.ok, false);
  assert.ok(!pk.ok && pk.errors.primaryKey !== undefined);
  assert.ok(!pk.ok && pk.errors.autoIncrement !== undefined);
  assert.ok(!pk.ok && pk.errors.unique !== undefined);
});

// ---- Index helpers

test('schema-editor: indexAutoName mirrors defaultIndexName and stays identifier-safe', () => {
  assert.equal(indexAutoName('posts', ['title']), 'posts_title_idx');
  assert.equal(indexAutoName('posts', ['title', 'slug']), 'posts_title_slug_idx');
  assert.equal(indexAutoName('t', []), 't__idx');

  const longTable = 'very_long_table_name_'.repeat(4);
  const auto = indexAutoName(longTable, ['column_one', 'column_two']);
  assert.ok(auto.length <= 63);
  assert.match(auto, /^[A-Za-z_][A-Za-z0-9_]{0,62}$/);
});

test('schema-editor: buildIndexSpec validation and spec building', () => {
  const auto = buildIndexSpec(idx({ columns: ['title'] }), 'posts', ['title', 'body']);
  assert.deepEqual(auto, {
    ok: true,
    spec: { columns: ['title'] },
    resolvedName: 'posts_title_idx',
  });

  const explicit = buildIndexSpec(
    idx({ name: '  idx_title  ', columns: ['title', 'body'], unique: true }),
    'posts',
    ['title', 'body'],
  );
  assert.deepEqual(explicit, {
    ok: true,
    spec: { name: 'idx_title', columns: ['title', 'body'], unique: true },
    resolvedName: 'idx_title',
  });

  // Column matching is case-insensitive; selected casing is preserved.
  const caseInsensitive = buildIndexSpec(
    idx({ name: 'idx_title', columns: ['TITLE'] }),
    'posts',
    ['title'],
  );
  assert.deepEqual(caseInsensitive, {
    ok: true,
    spec: { name: 'idx_title', columns: ['TITLE'] },
    resolvedName: 'idx_title',
  });

  const emptyCols = buildIndexSpec(idx({ columns: [] }), 'posts', ['title']);
  assert.equal(emptyCols.ok, false);
  assert.ok(!emptyCols.ok && emptyCols.errors.columns !== undefined);

  const unknown = buildIndexSpec(idx({ columns: ['missing'] }), 'posts', ['title']);
  assert.equal(unknown.ok, false);
  assert.match(unknown.ok ? '' : unknown.errors.columns ?? '', /unknown column: missing/);

  for (const badName of ['1bad', 'bad-name', 'select', '_cms_idx', 'sqlite_idx']) {
    const result = buildIndexSpec(idx({ name: badName }), 'posts', ['title']);
    assert.equal(result.ok, false, `expected index name ${JSON.stringify(badName)} to fail`);
    assert.ok(!result.ok && result.errors.name !== undefined);
  }
});

// ---- Table spec building

test('schema-editor: buildTableSpec builds a clean create payload', () => {
  const result = buildTableSpec(
    'posts',
    [
      col({ name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true, notNull: true }),
      col({ name: 'title', notNull: true }),
      col({ name: 'status', defaultMode: 'text', defaultText: 'draft' }),
      col({ name: 'score', type: 'REAL', defaultMode: 'number', defaultNumber: '1.5', collate: 'BINARY' }),
    ],
    [
      idx({ name: 'idx_posts_title', columns: ['title'] }),
      idx({ columns: ['status', 'title'], unique: true }),
    ],
  );
  assert.deepEqual(result, {
    ok: true,
    spec: {
      name: 'posts',
      columns: [
        { name: 'id', type: 'INTEGER', notNull: true, primaryKey: true, autoIncrement: true },
        { name: 'title', type: 'TEXT', notNull: true },
        { name: 'status', type: 'TEXT', default: 'draft' },
        { name: 'score', type: 'REAL', default: 1.5, collate: 'BINARY' },
      ],
      indexes: [
        { name: 'idx_posts_title', columns: ['title'] },
        { columns: ['status', 'title'], unique: true },
      ],
    },
  });
});

test('schema-editor: buildTableSpec omits indexes when empty or absent', () => {
  const noIndexes = buildTableSpec('simple', [col({ name: 'id', type: 'INTEGER' })], []);
  assert.deepEqual(noIndexes, {
    ok: true,
    spec: { name: 'simple', columns: [{ name: 'id', type: 'INTEGER' }] },
  });
  assert.equal(noIndexes.ok && 'indexes' in noIndexes.spec, false);

  const omitted = buildTableSpec('simple', [col({ name: 'id', type: 'INTEGER' })]);
  assert.deepEqual(omitted, noIndexes);
});

test('schema-editor: buildTableSpec validates table name, columns, and PK count', () => {
  for (const bad of ['', '1table', 'has space', 'bad-name', 'select', '_cms_users', 'sqlite_master']) {
    const result = buildTableSpec(bad, [col({ name: 'a' })]);
    assert.equal(result.ok, false, `expected table name ${JSON.stringify(bad)} to fail`);
    assert.ok(!result.ok && result.errors.name !== undefined);
  }
  assert.equal(buildTableSpec('a'.repeat(63), [col({ name: 'a' })]).ok, true);
  assert.equal(buildTableSpec('Posts_2024', [col({ name: 'a' })]).ok, true);

  const empty = buildTableSpec('empty', []);
  assert.equal(empty.ok, false);
  if (!empty.ok) {
    assert.match(empty.errors.general ?? '', /at least one column/);
    assert.deepEqual(empty.errors.columns, {});
    assert.deepEqual(empty.errors.indexes, {});
  }

  const duplicate = buildTableSpec('posts', [
    col({ name: 'Title' }),
    col({ name: 'title' }),
  ]);
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) {
    assert.equal(duplicate.errors.columns[0], undefined);
    assert.match(duplicate.errors.columns[1]?.name ?? '', /Duplicate column name: title/);
  }

  const twoPks = buildTableSpec('posts', [
    col({ name: 'a', type: 'INTEGER', primaryKey: true }),
    col({ name: 'b', type: 'INTEGER', primaryKey: true }),
  ]);
  assert.equal(twoPks.ok, false);
  assert.match(twoPks.ok ? '' : twoPks.errors.general ?? '', /at most one PRIMARY KEY/);

  const autoBad = buildTableSpec('posts', [
    col({ name: 'a', type: 'TEXT', primaryKey: true, autoIncrement: true }),
  ]);
  assert.equal(autoBad.ok, false);
  assert.ok(!autoBad.ok && autoBad.errors.columns[0]?.autoIncrement !== undefined);
});

test('schema-editor: buildTableSpec validates indexes against columns and unique names', () => {
  const unknownColumn = buildTableSpec(
    'posts',
    [col({ name: 'title' })],
    [idx({ name: 'idx_missing', columns: ['nope'] })],
  );
  assert.equal(unknownColumn.ok, false);
  if (!unknownColumn.ok) {
    assert.match(unknownColumn.errors.indexes[0]?.columns ?? '', /unknown column: nope/);
  }

  const duplicateExplicit = buildTableSpec(
    'posts',
    [col({ name: 'title' }), col({ name: 'body' })],
    [
      idx({ name: 'Idx_Same', columns: ['title'] }),
      idx({ name: 'idx_same', columns: ['body'] }),
    ],
  );
  assert.equal(duplicateExplicit.ok, false);
  if (!duplicateExplicit.ok) {
    assert.match(duplicateExplicit.errors.indexes[1]?.name ?? '', /Duplicate index name: idx_same/);
  }

  // Auto-generated names collide case-insensitively with explicit names.
  const autoVsExplicit = buildTableSpec(
    'posts',
    [col({ name: 'title' })],
    [
      idx({ name: 'POSTS_TITLE_IDX', columns: ['title'] }),
      idx({ columns: ['title'] }),
    ],
  );
  assert.equal(autoVsExplicit.ok, false);
  if (!autoVsExplicit.ok) {
    assert.match(autoVsExplicit.errors.indexes[1]?.name ?? '', /Duplicate index name: posts_title_idx/);
  }

  // Two unnamed indexes on the same columns share the auto name.
  const duplicateAuto = buildTableSpec(
    'posts',
    [col({ name: 'title' })],
    [idx({ columns: ['title'] }), idx({ columns: ['title'] })],
  );
  assert.equal(duplicateAuto.ok, false);
  if (!duplicateAuto.ok) {
    assert.match(duplicateAuto.errors.indexes[1]?.name ?? '', /Duplicate index name: posts_title_idx/);
  }

  // Distinct auto names are fine, as are duplicate columns under different names.
  const distinct = buildTableSpec(
    'posts',
    [col({ name: 'title' }), col({ name: 'body' })],
    [idx({ columns: ['title'] }), idx({ columns: ['body'], unique: true })],
  );
  assert.equal(distinct.ok, true);
  if (distinct.ok) {
    assert.deepEqual(distinct.spec.indexes, [
      { columns: ['title'] },
      { columns: ['body'], unique: true },
    ]);
  }

  // Index drafts referencing columns removed from the column list fail clearly.
  const removed = buildTableSpec(
    'posts',
    [col({ name: 'title' })],
    [idx({ name: 'idx_body', columns: ['body'] })],
  );
  assert.equal(removed.ok, false);
  assert.ok(!removed.ok && removed.errors.indexes[0]?.columns !== undefined);
});

test('schema-editor: emptyTableDraftErrors returns a fresh shape', () => {
  const a = emptyTableDraftErrors();
  const b = emptyTableDraftErrors();
  assert.deepEqual(a, { columns: {}, indexes: {} });
  a.columns[0] = { name: 'x' };
  assert.deepEqual(b.columns, {});
});

// ---- Schema summary helpers

function schemaCol(name: string, overrides: Partial<ColumnSchema> = {}): ColumnSchema {
  return {
    name,
    type: 'TEXT',
    notNull: false,
    pk: false,
    autoIncrement: false,
    default: null,
    ...overrides,
  };
}

function schemaIndex(name: string, overrides: Partial<IndexSchema> = {}): IndexSchema {
  return { name, columns: ['title'], unique: false, ...overrides };
}

const schema: TableSchema = {
  name: 'Posts',
  columns: [
    schemaCol('id', { type: 'INTEGER', pk: true, autoIncrement: true }),
    schemaCol('title', { notNull: true }),
    schemaCol('slug', { generated: true }),
  ],
  primaryKey: ['id'],
  indexes: [],
};

test('schema-editor: findSchemaByName prefers exact and falls back case-insensitively', () => {
  const other: TableSchema = { ...schema, name: 'posts', columns: [], primaryKey: [], indexes: [] };
  const exactTarget: TableSchema = { ...schema, name: 'POSTS' };
  const list = [other, exactTarget];
  assert.equal(findSchemaByName(list, 'POSTS'), exactTarget);
  assert.equal(findSchemaByName(list, 'posts'), other);
  assert.equal(findSchemaByName([other], 'POSTS'), other);
  assert.equal(findSchemaByName([other], 'missing'), null);
  assert.equal(findSchemaByName([], 'posts'), null);
  assert.equal(findSchemaByName(null, 'posts'), null);
  assert.equal(findSchemaByName([other], ''), null);
});

test('schema-editor: isAutoIndex and isSystemSchemaName', () => {
  assert.equal(isAutoIndex('sqlite_autoindex_posts_1'), true);
  assert.equal(isAutoIndex('SQLITE_AUTOINDEX_posts_1'), true);
  assert.equal(isAutoIndex('sqlite_autoindex_'), true);
  assert.equal(isAutoIndex('idx_posts_title'), false);
  assert.equal(isAutoIndex('sqlite_master'), false);
  assert.equal(isAutoIndex(''), false);

  assert.equal(isSystemSchemaName('_cms_users'), true);
  assert.equal(isSystemSchemaName('_CMS_Roles'), true);
  assert.equal(isSystemSchemaName('sqlite_master'), true);
  assert.equal(isSystemSchemaName('posts'), false);
  assert.equal(isSystemSchemaName(''), false);
});

test('schema-editor: columnFlagLabels', () => {
  assert.deepEqual(columnFlagLabels(schemaCol('id')), []);
  assert.deepEqual(
    columnFlagLabels(
      schemaCol('id', { pk: true, autoIncrement: true, notNull: true, generated: true }),
    ),
    ['PK', 'AI', 'NN', 'GEN'],
  );
  assert.deepEqual(columnFlagLabels(schemaCol('slug', { generated: true })), ['GEN']);
  assert.deepEqual(columnFlagLabels(schemaCol('title', { notNull: true })), ['NN']);
});

test('schema-editor: indexLabel variants', () => {
  assert.equal(indexLabel(schemaIndex('idx_a')), 'index');
  assert.equal(indexLabel(schemaIndex('idx_a', { unique: true })), 'unique');
  assert.equal(indexLabel(schemaIndex('idx_a', { partial: true })), 'partial');
  assert.equal(indexLabel(schemaIndex('idx_a', { unique: true, partial: true })), 'partial unique');
  assert.equal(indexLabel(schemaIndex('sqlite_autoindex_posts_1')), 'internal');
  assert.equal(
    indexLabel(schemaIndex('sqlite_autoindex_posts_1', { unique: true })),
    'internal unique',
  );
});

test('schema-editor: columnDropDisabledReason blocks PK and generated columns', () => {
  const id = schemaCol('id', { pk: true });
  const title = schemaCol('title');
  const slug = schemaCol('slug', { generated: true });
  assert.match(columnDropDisabledReason(schema, id) ?? '', /Primary key/);
  assert.equal(columnDropDisabledReason(schema, title), null);
  assert.match(columnDropDisabledReason(schema, slug) ?? '', /Generated/);

  // Composite PK membership via schema.primaryKey even if column.pk is false.
  const composite: TableSchema = {
    ...schema,
    primaryKey: ['A', 'b'],
    columns: [schemaCol('a'), schemaCol('b'), schemaCol('c')],
  };
  assert.match(columnDropDisabledReason(composite, composite.columns[0]!) ?? '', /Primary key/);
  assert.match(columnDropDisabledReason(composite, composite.columns[1]!) ?? '', /Primary key/);
  assert.equal(columnDropDisabledReason(composite, composite.columns[2]!), null);
});

test('schema-editor: confirmDropTable requires exact case-sensitive table name', () => {
  assert.equal(confirmDropTable('posts', 'posts'), true);
  assert.equal(confirmDropTable('Posts', 'Posts'), true);
  assert.equal(confirmDropTable('Posts', 'posts'), false);
  assert.equal(confirmDropTable('posts', 'posts '), false);
  assert.equal(confirmDropTable('posts', 'Posts'), false);
  assert.equal(confirmDropTable('posts', ''), false);
  assert.equal(confirmDropTable('', ''), false);
});
