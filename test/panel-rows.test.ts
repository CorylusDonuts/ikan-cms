import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NO_SINGLE_PK_BANNER,
  buildRowPayload,
  displayCell,
  PASSWORD_MIN_LENGTH,
  displayPk,
  hasRowChanges,
  hasRowPk,
  isBlobLikeValue,
  isCmsUsersSchema,
  rowActions,
  rowFormFields,
  rowFormNotes,
  rowFormState,
  rowPkValue,
} from '../src/panel/lib/rows.ts';
import type { RowFieldState, RowFormState } from '../src/panel/lib/rows.ts';
import type { Action, ColumnSchema, RolePermissions, Row, TableSchema } from '../src/types.ts';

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

const schema: TableSchema = {
  name: 'products',
  columns: [
    col('id', 'INTEGER', { notNull: true, pk: true, autoIncrement: true }),
    col('name', 'TEXT', { notNull: true }),
    col('bio', 'TEXT'),
    col('status', 'TEXT', { notNull: true, default: "'draft'" }),
    col('score', 'REAL'),
    col('qty', 'INTEGER'),
    col('amount', 'NUMERIC'),
    col('avatar', 'BLOB'),
    col('slug', 'TEXT', { generated: true }),
  ],
  primaryKey: ['id'],
  indexes: [],
};

function createState(overrides: Record<string, Partial<RowFieldState>> = {}): RowFormState {
  const state = rowFormState(schema, 'create');
  for (const [name, patch] of Object.entries(overrides)) {
    const existing = state[name] ?? { value: '', dirty: false };
    state[name] = { ...existing, ...patch };
  }
  return state;
}

function editState(
  row: Row,
  overrides: Record<string, Partial<RowFieldState>> = {},
): RowFormState {
  const state = rowFormState(schema, 'edit', row);
  for (const [name, patch] of Object.entries(overrides)) {
    const existing = state[name] ?? { value: '', dirty: false };
    state[name] = { ...existing, ...patch };
  }
  return state;
}

function perms(tables: Record<string, Action[]>): RolePermissions {
  return { tables, folders: {} };
}

function fieldByName(fields: ReturnType<typeof rowFormFields>, name: string) {
  return fields.find((field) => field.name === name);
}

// ---- Field metadata

test('rows: rowFormFields create skips generated/autoincrement and marks kinds/flags', () => {
  const fields = rowFormFields(schema, 'create');
  assert.deepEqual(
    fields.map((f) => f.name),
    ['name', 'bio', 'status', 'score', 'qty', 'amount', 'avatar'],
  );
  const name = fieldByName(fields, 'name')!;
  assert.equal(name.kind, 'text');
  assert.equal(name.required, true);
  assert.equal(name.nullable, false);
  assert.equal(name.hasDefault, false);
  assert.equal(name.blob, false);
  assert.equal(name.readOnly, false);

  const bio = fieldByName(fields, 'bio')!;
  assert.equal(bio.nullable, true);
  assert.equal(bio.required, false);

  const status = fieldByName(fields, 'status')!;
  assert.equal(status.hasDefault, true);
  assert.equal(status.defaultText, "'draft'");
  assert.equal(status.required, false);
  assert.equal(status.nullable, false);

  assert.equal(fieldByName(fields, 'score')!.kind, 'real');
  assert.equal(fieldByName(fields, 'qty')!.kind, 'integer');
  assert.equal(fieldByName(fields, 'amount')!.kind, 'numeric');

  const avatar = fieldByName(fields, 'avatar')!;
  assert.equal(avatar.kind, 'blob');
  assert.equal(avatar.blob, true);
  assert.equal(avatar.nullable, false);
  assert.equal(avatar.hint, 'Read-only.');
});

test('rows: rowFormFields edit shows PK read-only and keeps BLOB disabled', () => {
  const fields = rowFormFields(schema, 'edit');
  assert.deepEqual(
    fields.map((f) => f.name),
    ['id', 'name', 'bio', 'status', 'score', 'qty', 'amount', 'avatar'],
  );
  const id = fieldByName(fields, 'id')!;
  assert.equal(id.kind, 'pk');
  assert.equal(id.readOnly, true);
  assert.equal(id.nullable, false);
  assert.equal(id.required, false);
  assert.equal(id.hint, 'Read-only.');
  assert.equal(fieldByName(fields, 'avatar')!.kind, 'blob');
});

test('rows: rowFormNotes explains generated and auto-increment skipped columns', () => {
  assert.deepEqual(rowFormNotes(schema, 'create'), [
    'id: auto-generated primary key.',
    'slug: generated column, computed by the database.',
  ]);
  assert.deepEqual(rowFormNotes(schema, 'edit'), [
    'slug: generated column, computed by the database.',
  ]);
});

test('rows: composite PK columns are required and not nullable, auto-increment only when flagged', () => {
  const composite: TableSchema = {
    name: 'members',
    columns: [
      col('org', 'TEXT', { pk: true, notNull: true }),
      col('user', 'TEXT', { pk: true, notNull: true }),
      col('note', 'TEXT'),
    ],
    primaryKey: ['org', 'user'],
    indexes: [],
  };
  const create = rowFormFields(composite, 'create');
  assert.deepEqual(create.map((f) => f.name), ['org', 'user', 'note']);
  assert.equal(fieldByName(create, 'org')!.required, true);
  assert.equal(fieldByName(create, 'org')!.nullable, false);
  assert.equal(fieldByName(create, 'user')!.required, true);
  const edit = rowFormFields(composite, 'edit');
  assert.equal(fieldByName(edit, 'org')!.kind, 'pk');
  assert.equal(fieldByName(edit, 'user')!.kind, 'pk');
});

// ---- Initial state

test('rows: rowFormState create starts empty/untouched', () => {
  const state = rowFormState(schema, 'create');
  assert.deepEqual(Object.keys(state), [
    'name',
    'bio',
    'status',
    'score',
    'qty',
    'amount',
    'avatar',
  ]);
  for (const field of Object.values(state)) {
    assert.deepEqual(field, { value: '', dirty: false });
    assert.equal('isNull' in field, false);
  }
});

test('rows: rowFormState edit prefills values and maps null to empty input', () => {
  const row: Row = {
    id: 7,
    name: 'Widget',
    bio: null,
    status: 'draft',
    score: 2.5,
    qty: 3,
    amount: 12.5,
    avatar: new Uint8Array([1, 2]),
    slug: 'widget',
  };
  const state = rowFormState(schema, 'edit', row);
  assert.equal(state.id!.value, '7');
  assert.equal(state.name!.value, 'Widget');
  assert.deepEqual(state.bio, {
    value: '',
    dirty: false,
    originalValue: '',
  });
  assert.equal(state.name!.originalValue, 'Widget');
  assert.equal(state.status!.value, 'draft');
  assert.equal(state.score!.value, '2.5');
  assert.equal(state.qty!.value, '3');
  assert.equal(state.amount!.value, '12.5');
  assert.equal(state.avatar!.value, '');
  assert.equal('slug' in state, false);
  for (const field of Object.values(state)) {
    assert.equal('isNull' in field, false);
    assert.equal('originalIsNull' in field, false);
  }
});

test('rows: rowFormState edit handles null on non-nullable columns and undefined fields', () => {
  const state = rowFormState(schema, 'edit', {
    id: null,
    name: null,
    bio: undefined,
    status: 'x',
    score: 0,
    qty: 0,
    amount: 0,
    avatar: null,
  });
  assert.equal(state.name!.value, '');
  assert.equal(state.bio!.value, '');
  assert.equal(state.bio!.originalValue, '');
  assert.equal(state.score!.value, '0');
  assert.equal(state.avatar!.value, '');
});

// ---- Create payloads

test('rows: create validation requires NOT NULL columns without defaults', () => {
  const result = buildRowPayload(schema, 'create', createState());
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, { name: 'Required.' });
  assert.deepEqual(result.values, { bio: null, score: null, qty: null, amount: null });
});

test('rows: create sends null for empty nullable columns and omits defaulted columns', () => {
  const result = buildRowPayload(
    schema,
    'create',
    createState({ name: { value: 'Widget', dirty: true } }),
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, {});
  // status has a default and stays omitted. nullable fields empty mean null.
  assert.deepEqual(result.values, {
    name: 'Widget',
    bio: null,
    score: null,
    qty: null,
    amount: null,
  });
});

test('rows: create includes explicitly entered values and coerces by affinity', () => {
  const result = buildRowPayload(
    schema,
    'create',
    createState({
      name: { value: 'Widget', dirty: true },
      bio: { value: 'Bio text', dirty: true },
      status: { value: 'published', dirty: true },
      score: { value: ' 2.5 ', dirty: true },
      qty: { value: '-7', dirty: true },
      amount: { value: '12.5', dirty: true },
    }),
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.values, {
    name: 'Widget',
    bio: 'Bio text',
    status: 'published',
    score: 2.5,
    qty: -7,
    amount: 12.5,
  });
});

test('rows: create empty nullable fields send null without an explicit toggle', () => {
  const result = buildRowPayload(
    schema,
    'create',
    createState({
      name: { value: 'Widget', dirty: true },
      bio: { value: '', dirty: true },
      score: { value: '', dirty: true },
      qty: { value: '   ', dirty: true },
      amount: { value: '', dirty: true },
    }),
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, {});
  assert.deepEqual(result.values, {
    name: 'Widget',
    bio: null,
    score: null,
    qty: null,
    amount: null,
  });
});

test('rows: create non-nullable empty uses defaults and required fields error', () => {
  const withDefault = buildRowPayload(
    schema,
    'create',
    createState({
      name: { value: 'Widget', dirty: true },
      status: { value: '', dirty: true },
    }),
  );
  assert.equal(withDefault.ok, true);
  assert.equal('status' in withDefault.values, false);
  assert.equal(withDefault.values.bio, null);

  const requiredEmpty = buildRowPayload(
    schema,
    'create',
    createState({
      name: { value: '', dirty: true },
      status: { value: '', dirty: true },
    }),
  );
  assert.equal(requiredEmpty.ok, false);
  assert.deepEqual(requiredEmpty.errors, { name: 'Required.' });
  assert.equal('status' in requiredEmpty.values, false);

  const strict: TableSchema = {
    name: 'metrics',
    columns: [
      col('id', 'INTEGER', { pk: true, notNull: true, autoIncrement: true }),
      col('count', 'INTEGER', { notNull: true }),
      col('ratio', 'REAL', { notNull: true }),
      col('total', 'NUMERIC', { notNull: true }),
    ],
    primaryKey: ['id'],
    indexes: [],
  };
  const numericRequired = buildRowPayload(strict, 'create', {});
  assert.equal(numericRequired.ok, false);
  assert.deepEqual(numericRequired.errors, {
    count: 'Required.',
    ratio: 'Required.',
    total: 'Required.',
  });
  assert.deepEqual(numericRequired.values, {});
});

test('rows: create numeric validation errors and coercion', () => {
  const state = createState({
    name: { value: 'Widget', dirty: true },
    qty: { value: '3.5', dirty: true },
    score: { value: 'abc', dirty: true },
    amount: { value: 'abc', dirty: true },
  });
  const result = buildRowPayload(schema, 'create', state);
  assert.equal(result.ok, false);
  assert.match(result.errors.qty ?? '', /whole number/);
  assert.match(result.errors.score ?? '', /valid number/);
  // NUMERIC falls back to a string instead of erroring.
  assert.equal(result.errors.amount, undefined);
  assert.deepEqual(result.values, { name: 'Widget', bio: null, amount: 'abc' });

  const outOfRange = buildRowPayload(
    schema,
    'create',
    createState({
      name: { value: 'Widget', dirty: true },
      qty: { value: '99999999999999999999', dirty: true },
    }),
  );
  assert.equal(outOfRange.ok, false);
  assert.match(outOfRange.errors.qty ?? '', /out of range/);

  const exponent = buildRowPayload(
    schema,
    'create',
    createState({
      name: { value: 'Widget', dirty: true },
      score: { value: '1e3', dirty: true },
    }),
  );
  assert.equal(exponent.ok, true);
  assert.equal(exponent.values.score, 1000);
});

test('rows: create nullable NUMERIC empty becomes null and non-numeric text stays a string', () => {
  const empty = buildRowPayload(
    schema,
    'create',
    createState({
      name: { value: 'Widget', dirty: true },
      amount: { value: '', dirty: true },
    }),
  );
  assert.equal(empty.ok, true);
  assert.equal(empty.values.amount, null);

  const result = buildRowPayload(
    schema,
    'create',
    createState({
      name: { value: 'Widget', dirty: true },
      amount: { value: 'abc', dirty: true },
      avatar: { value: 'ignored', dirty: true },
      id: { value: '99', dirty: true },
      slug: { value: 'ignored', dirty: true },
    }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.values.amount, 'abc');
  assert.equal('avatar' in result.values, false);
  assert.equal('id' in result.values, false);
  assert.equal('slug' in result.values, false);
});

test('rows: create includes non-autoincrement primary keys', () => {
  const textPk: TableSchema = {
    name: 'tags',
    columns: [
      col('tag', 'TEXT', { pk: true, notNull: true }),
      col('label', 'TEXT'),
    ],
    primaryKey: ['tag'],
    indexes: [],
  };
  const missing = buildRowPayload(textPk, 'create', {});
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.errors, { tag: 'Required.' });

  const provided = buildRowPayload(textPk, 'create', {
    tag: { value: 'news', dirty: true },
    label: { value: 'News', dirty: true },
  });
  assert.equal(provided.ok, true);
  assert.deepEqual(provided.values, { tag: 'news', label: 'News' });

  const intPk: TableSchema = {
    name: 'seq',
    columns: [
      col('id', 'INTEGER', { pk: true, notNull: true }),
      col('v', 'TEXT'),
    ],
    primaryKey: ['id'],
    indexes: [],
  };
  const fields = rowFormFields(intPk, 'create');
  assert.deepEqual(fields.map((f) => f.name), ['id', 'v']);
  const built = buildRowPayload(intPk, 'create', {
    id: { value: '12', dirty: true },
  });
  assert.equal(built.ok, true);
  assert.deepEqual(built.values, { id: 12, v: null });
});

test('rows: create treats DEFAULT NULL as no default', () => {
  const withNullDefault: TableSchema = {
    name: 't',
    columns: [col('a', 'TEXT', { notNull: true, default: 'NULL' })],
    primaryKey: [],
    indexes: [],
  };
  const fields = rowFormFields(withNullDefault, 'create');
  assert.equal(fields[0]!.required, true);
  const built = buildRowPayload(withNullDefault, 'create', {});
  assert.equal(built.ok, false);
  assert.deepEqual(built.errors, { a: 'Required.' });
});

// ---- Edit payloads

const baseRow: Row = {
  id: 7,
  name: 'Widget',
  bio: null,
  status: 'draft',
  score: 2.5,
  qty: 3,
  amount: 12.5,
  avatar: new Uint8Array([1, 2, 3]),
  slug: 'widget',
};

test('rows: edit with no changes returns changed=false and empty payload', () => {
  const state = editState(baseRow);
  assert.equal(hasRowChanges(schema, state), false);
  const result = buildRowPayload(schema, 'edit', state);
  assert.deepEqual(result, { ok: true, values: {}, errors: {}, changed: false });
});

test('rows: edit sends only changed fields and excludes PK/generated/BLOB', () => {
  const state = editState(baseRow, { name: { value: 'Widget 2', dirty: true } });
  assert.equal(hasRowChanges(schema, state), true);
  const result = buildRowPayload(schema, 'edit', state);
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.deepEqual(result.errors, {});
  assert.deepEqual(result.values, { name: 'Widget 2' });
  assert.equal('id' in result.values, false);
  assert.equal('avatar' in result.values, false);
  assert.equal('slug' in result.values, false);
  // Untouched fields (including bio which is NULL) are omitted.
  assert.equal('bio' in result.values, false);
  assert.equal('status' in result.values, false);
  assert.equal('qty' in result.values, false);
});

test('rows: edit never sends the primary key even if its state changes', () => {
  const result = buildRowPayload(
    schema,
    'edit',
    editState(baseRow, {
      id: { value: '999', dirty: true },
      name: { value: 'Widget 2', dirty: true },
    }),
  );
  assert.equal(result.ok, true);
  assert.equal('id' in result.values, false);
  assert.deepEqual(result.values, { name: 'Widget 2' });
});

test('rows: edit ignores untouched invalid legacy numeric values', () => {
  const legacyEmpty = { ...baseRow, qty: '', name: 'Old' };
  const emptyState = editState(legacyEmpty, { name: { value: 'Updated', dirty: true } });
  const emptyResult = buildRowPayload(schema, 'edit', emptyState);
  assert.equal(emptyResult.ok, true);
  assert.equal(emptyResult.changed, true);
  assert.deepEqual(emptyResult.errors, {});
  assert.deepEqual(emptyResult.values, { name: 'Updated' });

  const legacyText = { ...baseRow, qty: 'not-a-number' };
  // Even with dirty=true, an unchanged value is not validated or coerced.
  const textState = editState(legacyText, {
    name: { value: 'Updated', dirty: true },
    qty: { value: 'not-a-number', dirty: true },
  });
  const textResult = buildRowPayload(schema, 'edit', textState);
  assert.equal(textResult.ok, true);
  assert.deepEqual(textResult.errors, {});
  assert.deepEqual(textResult.values, { name: 'Updated' });

  // With no other changes, an untouched invalid numeric is a no-op.
  const noOp = buildRowPayload(schema, 'edit', editState(legacyText));
  assert.deepEqual(noOp, { ok: true, values: {}, errors: {}, changed: false });
  assert.equal(hasRowChanges(schema, editState(legacyText)), false);

  const legacyNull = { ...baseRow, qty: null };
  const nullNoOp = buildRowPayload(schema, 'edit', editState(legacyNull));
  assert.deepEqual(nullNoOp, { ok: true, values: {}, errors: {}, changed: false });
});

test('rows: edit validates and coerces changed numeric fields', () => {
  const valid = buildRowPayload(
    schema,
    'edit',
    editState(baseRow, { qty: { value: '9', dirty: true } }),
  );
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.values, { qty: 9 });
  assert.equal(typeof valid.values.qty, 'number');

  const spaced = buildRowPayload(
    schema,
    'edit',
    editState(baseRow, { qty: { value: '  3  ', dirty: true } }),
  );
  // Parsed numeric value equals the original, so it is unchanged.
  assert.deepEqual(spaced, { ok: true, values: {}, errors: {}, changed: false });

  const invalid = buildRowPayload(
    schema,
    'edit',
    editState(baseRow, { qty: { value: 'abc', dirty: true } }),
  );
  assert.equal(invalid.ok, false);
  assert.equal(invalid.changed, true);
  assert.match(invalid.errors.qty ?? '', /whole number/);
  assert.deepEqual(invalid.values, {});

  const badScore = buildRowPayload(
    schema,
    'edit',
    editState(baseRow, { score: { value: 'NaN', dirty: true } }),
  );
  assert.equal(badScore.ok, false);
  assert.ok(badScore.errors.score);

  const amountString = buildRowPayload(
    schema,
    'edit',
    editState(baseRow, { amount: { value: 'abc', dirty: true } }),
  );
  assert.equal(amountString.ok, true);
  assert.deepEqual(amountString.values, { amount: 'abc' });
});

test('rows: edit clearing nullable fields sends null for TEXT, INTEGER, REAL and NUMERIC', () => {
  const bioRow = { ...baseRow, bio: 'hello' };
  const bio = buildRowPayload(
    schema,
    'edit',
    editState(bioRow, { bio: { value: '', dirty: true } }),
  );
  assert.equal(bio.ok, true);
  assert.deepEqual(bio.values, { bio: null });

  const qty = buildRowPayload(
    schema,
    'edit',
    editState(baseRow, { qty: { value: '', dirty: true } }),
  );
  assert.equal(qty.ok, true);
  assert.deepEqual(qty.values, { qty: null });

  const score = buildRowPayload(
    schema,
    'edit',
    editState(baseRow, { score: { value: '  ', dirty: true } }),
  );
  assert.equal(score.ok, true);
  assert.deepEqual(score.values, { score: null });

  const amount = buildRowPayload(
    schema,
    'edit',
    editState(baseRow, { amount: { value: '', dirty: true } }),
  );
  assert.equal(amount.ok, true);
  assert.deepEqual(amount.values, { amount: null });
});

test('rows: edit nullable null and empty values changing to values sends values', () => {
  const originalNull = buildRowPayload(
    schema,
    'edit',
    editState(baseRow, { bio: { value: 'hi', dirty: true } }),
  );
  assert.equal(originalNull.ok, true);
  assert.deepEqual(originalNull.values, { bio: 'hi' });

  const emptyRow = { ...baseRow, bio: '' };
  const unchangedEmpty = buildRowPayload(schema, 'edit', editState(emptyRow));
  assert.deepEqual(unchangedEmpty, { ok: true, values: {}, errors: {}, changed: false });

  const fromEmpty = buildRowPayload(
    schema,
    'edit',
    editState(emptyRow, { bio: { value: 'set', dirty: true } }),
  );
  assert.equal(fromEmpty.ok, true);
  assert.deepEqual(fromEmpty.values, { bio: 'set' });

  const nullQtyRow = { ...baseRow, qty: null };
  const numericFromNull = buildRowPayload(
    schema,
    'edit',
    editState(nullQtyRow, { qty: { value: '7', dirty: true } }),
  );
  assert.equal(numericFromNull.ok, true);
  assert.deepEqual(numericFromNull.values, { qty: 7 });
});

test('rows: edit clearing non-nullable TEXT sends empty string and numeric errors', () => {
  const nameEmpty = buildRowPayload(
    schema,
    'edit',
    editState(baseRow, { name: { value: '', dirty: true } }),
  );
  assert.equal(nameEmpty.ok, true);
  assert.equal(nameEmpty.changed, true);
  assert.deepEqual(nameEmpty.values, { name: '' });

  const strict: TableSchema = {
    name: 'metrics',
    columns: [
      col('id', 'INTEGER', { pk: true, notNull: true, autoIncrement: true }),
      col('label', 'TEXT', { notNull: true }),
      col('count', 'INTEGER', { notNull: true }),
      col('ratio', 'REAL', { notNull: true }),
      col('total', 'NUMERIC', { notNull: true }),
    ],
    primaryKey: ['id'],
    indexes: [],
  };
  const source = rowFormState(strict, 'edit', {
    id: 1,
    label: 'x',
    count: 5,
    ratio: 1.5,
    total: 2,
  });
  const clearedState: RowFormState = {
    ...source,
    count: { ...source.count!, value: '' },
    ratio: { ...source.ratio!, value: '' },
    total: { ...source.total!, value: '' },
  };
  const cleared = buildRowPayload(strict, 'edit', clearedState);
  assert.equal(cleared.ok, false);
  assert.match(cleared.errors.count ?? '', /whole number/);
  assert.ok(cleared.errors.ratio);
  assert.ok(cleared.errors.total);
  assert.deepEqual(cleared.values, {});

  const labelClearedState: RowFormState = {
    ...source,
    label: { ...source.label!, value: '' },
  };
  const labelCleared = buildRowPayload(strict, 'edit', labelClearedState);
  assert.equal(labelCleared.ok, true);
  assert.deepEqual(labelCleared.values, { label: '' });
});

// ---- Virtual users password field

const usersSchema: TableSchema = {
  name: '_cms_users',
  columns: [
    col('username', 'TEXT', { pk: true, notNull: true }),
    col('email', 'TEXT'),
    col('role', 'TEXT'),
    col('created_at', 'TEXT'),
    col('password_hash', 'TEXT'),
  ],
  primaryKey: ['username'],
  indexes: [],
};

function userCreateState(overrides: Record<string, Partial<RowFieldState>> = {}): RowFormState {
  const state = rowFormState(usersSchema, 'create');
  state.username = { value: 'alice', dirty: true };
  for (const [name, patch] of Object.entries(overrides)) {
    const existing = state[name] ?? { value: '', dirty: false };
    state[name] = { ...existing, ...patch };
  }
  return state;
}

function userEditState(
  row: Row,
  overrides: Record<string, Partial<RowFieldState>> = {},
): RowFormState {
  const state = rowFormState(usersSchema, 'edit', row);
  for (const [name, patch] of Object.entries(overrides)) {
    const existing = state[name] ?? { value: '', dirty: false };
    state[name] = { ...existing, ...patch };
  }
  return state;
}

test('rows: _cms_users gets a virtual password field and note', () => {
  assert.equal(isCmsUsersSchema(usersSchema), true);
  assert.equal(isCmsUsersSchema({ ...usersSchema, name: '_CMS_USERS' }), true);
  assert.equal(isCmsUsersSchema(schema), false);

  const createFields = rowFormFields(usersSchema, 'create');
  assert.deepEqual(
    createFields.map((f) => f.name),
    ['username', 'email', 'role', 'created_at', 'password'],
  );
  assert.equal('password_hash' in Object.fromEntries(createFields.map((f) => [f.name, f])), false);
  const createPassword = fieldByName(createFields, 'password')!;
  assert.equal(createPassword.label, 'Password');
  assert.equal(createPassword.inputType, 'password');
  assert.equal(createPassword.virtual, true);
  assert.equal(createPassword.kind, 'text');
  assert.equal(createPassword.nullable, false);
  assert.equal(createPassword.required, true);
  assert.equal(createPassword.minLength, PASSWORD_MIN_LENGTH);
  assert.match(createPassword.hint ?? '', /8 characters/);

  const editFields = rowFormFields(usersSchema, 'edit');
  assert.equal(editFields.some((f) => f.name === 'password_hash'), false);
  const editPassword = fieldByName(editFields, 'password')!;
  assert.equal(editPassword.required, false);
  assert.equal(editPassword.inputType, 'password');
  assert.match(editPassword.hint ?? '', /blank to keep/);

  assert.ok(rowFormNotes(usersSchema, 'create').some((n) => /password/.test(n)));
  assert.ok(rowFormNotes(usersSchema, 'edit').some((n) => /password/.test(n)));

  // Uppercase schema name is detected too.
  const upper = rowFormFields({ ...usersSchema, name: '_CMS_USERS' }, 'edit');
  assert.ok(upper.some((f) => f.name === 'password'));

  // Normal tables are unaffected.
  assert.equal(rowFormFields(schema, 'create').some((f) => f.name === 'password'), false);
});

test('rows: _cms_users create requires a password of at least 8 characters', () => {
  const missing = buildRowPayload(usersSchema, 'create', userCreateState());
  assert.equal(missing.ok, false);
  assert.match(missing.errors.password ?? '', /Required|8 characters/);

  const short = buildRowPayload(
    usersSchema,
    'create',
    userCreateState({ password: { value: 'short', dirty: true } }),
  );
  assert.equal(short.ok, false);
  assert.match(short.errors.password ?? '', /8 characters/);

  const valid = buildRowPayload(
    usersSchema,
    'create',
    userCreateState({
      email: { value: 'alice@example.com', dirty: true },
      role: { value: 'editor', dirty: true },
      password: { value: 'password1', dirty: true },
    }),
  );
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.values, {
    username: 'alice',
    email: 'alice@example.com',
    role: 'editor',
    created_at: null,
    password: 'password1',
  });
  assert.equal('password_hash' in valid.values, false);
});

test('rows: _cms_users edit omits blank password and validates provided ones', () => {
  const row: Row = {
    username: 'alice',
    email: 'old@example.com',
    role: 'editor',
    created_at: '2026-01-01 00:00:00',
    password_hash: 'secret-hash',
  };

  // Blank password + changed email: email sent, password omitted.
  const emailChange = buildRowPayload(
    usersSchema,
    'edit',
    userEditState(row, { email: { value: 'new@example.com', dirty: true } }),
  );
  assert.equal(emailChange.ok, true);
  assert.deepEqual(emailChange.values, { email: 'new@example.com' });

  // Blank password alone is a no-op (no changes).
  const noOp = buildRowPayload(usersSchema, 'edit', userEditState(row));
  assert.deepEqual(noOp, { ok: true, values: {}, errors: {}, changed: false });

  const short = buildRowPayload(
    usersSchema,
    'edit',
    userEditState(row, { password: { value: 'short', dirty: true } }),
  );
  assert.equal(short.ok, false);
  assert.match(short.errors.password ?? '', /8 characters/);
  assert.equal('password' in short.values, false);

  const valid = buildRowPayload(
    usersSchema,
    'edit',
    userEditState(row, { password: { value: 'newpass123', dirty: true } }),
  );
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.values, { password: 'newpass123' });
  assert.equal(hasRowChanges(usersSchema, userEditState(row)), false);
  assert.equal(
    hasRowChanges(usersSchema, userEditState(row, { password: { value: 'x', dirty: true } })),
    true,
  );
});

// ---- Cell display

test('rows: displayCell handles null, numbers, strings, blobs and booleans', () => {
  assert.deepEqual(displayCell(null), {
    kind: 'null',
    text: 'NULL',
    title: null,
    align: 'left',
    isNull: true,
    isBlob: false,
  });
  assert.deepEqual(displayCell(undefined), displayCell(null));

  assert.deepEqual(displayCell(42), {
    kind: 'number',
    text: '42',
    title: null,
    align: 'right',
    isNull: false,
    isBlob: false,
  });
  assert.equal(displayCell(-1.25).text, '-1.25');
  assert.equal(displayCell(0).align, 'right');

  assert.deepEqual(displayCell('hello'), {
    kind: 'text',
    text: 'hello',
    title: 'hello',
    align: 'left',
    isNull: false,
    isBlob: false,
  });
  assert.equal(displayCell('').title, '');
  const long = 'a'.repeat(500);
  assert.equal(displayCell(long).title, long);

  const bytes = displayCell(new Uint8Array([1, 2, 3]));
  assert.equal(bytes.kind, 'blob');
  assert.equal(bytes.text, 'BLOB');
  assert.equal(bytes.title, 'BLOB (3 bytes)');
  assert.equal(bytes.isBlob, true);
  assert.equal(displayCell({ a: 1 }).kind, 'blob');
  assert.equal(displayCell(new ArrayBuffer(4)).title, 'BLOB (4 bytes)');
  assert.equal(displayCell(new Int16Array(2)).title, 'BLOB (4 bytes)');

  assert.equal(displayCell(true).text, '1');
  assert.equal(displayCell(false).text, '0');
  assert.equal(displayCell(10n).text, '10');
  assert.equal(isBlobLikeValue(null), false);
  assert.equal(isBlobLikeValue(new Uint8Array(1)), true);
  assert.equal(isBlobLikeValue('str'), false);
});

test('rows: displayPk formats values for confirmations', () => {
  assert.equal(displayPk(null), 'NULL');
  assert.equal(displayPk(undefined), 'NULL');
  assert.equal(displayPk(''), '(empty)');
  assert.equal(displayPk('abc'), 'abc');
  assert.equal(displayPk(0), '0');
  assert.equal(displayPk(42), '42');
  assert.equal(displayPk(new Uint8Array([1])), 'BLOB');
});

// ---- Row actions matrix

test('rows: rowActions gates add/edit/delete by permissions with single PK', () => {
  const none = rowActions(schema, perms({}));
  assert.deepEqual(none, {
    singlePk: true,
    pkColumn: 'id',
    canAdd: false,
    canEdit: false,
    canDelete: false,
    readOnlyBanner: null,
  });

  const readOnly = rowActions(schema, perms({ products: ['read'] }));
  assert.equal(readOnly.canAdd, false);
  assert.equal(readOnly.canEdit, false);
  assert.equal(readOnly.canDelete, false);

  const write = rowActions(schema, perms({ products: ['read', 'write'] }));
  assert.equal(write.canAdd, true);
  assert.equal(write.canEdit, true);
  assert.equal(write.canDelete, false);

  const del = rowActions(schema, perms({ products: ['read', 'delete'] }));
  assert.equal(del.canAdd, false);
  assert.equal(del.canEdit, false);
  assert.equal(del.canDelete, true);

  const both = rowActions(schema, perms({ products: ['read', 'write', 'delete'] }));
  assert.equal(both.canAdd, true);
  assert.equal(both.canEdit, true);
  assert.equal(both.canDelete, true);
});

test('rows: rowActions respects wildcard, explicit deny and case-insensitivity', () => {
  const wildcard = rowActions(schema, perms({ '*': ['read', 'write', 'delete'] }));
  assert.equal(wildcard.canAdd, true);
  assert.equal(wildcard.canEdit, true);
  assert.equal(wildcard.canDelete, true);

  const denied = rowActions(schema, perms({ '*': ['read', 'write', 'delete'], products: [] }));
  assert.equal(denied.canAdd, false);
  assert.equal(denied.canEdit, false);
  assert.equal(denied.canDelete, false);
  assert.equal(denied.readOnlyBanner, null);

  const upper = rowActions(schema, perms({ PRODUCTS: ['write', 'delete'] }));
  assert.equal(upper.canAdd, true);
  assert.equal(upper.canEdit, true);
  assert.equal(upper.canDelete, true);
});

test('rows: rowActions disables edit/delete and returns banner for composite or no PK', () => {
  const composite: TableSchema = {
    name: 'members',
    columns: [
      col('org', 'TEXT', { pk: true, notNull: true }),
      col('user', 'TEXT', { pk: true, notNull: true }),
    ],
    primaryKey: ['org', 'user'],
    indexes: [],
  };
  const actions = rowActions(composite, perms({ members: ['read', 'write', 'delete'] }));
  assert.equal(actions.singlePk, false);
  assert.equal(actions.pkColumn, null);
  assert.equal(actions.canAdd, true);
  assert.equal(actions.canEdit, false);
  assert.equal(actions.canDelete, false);
  assert.equal(actions.readOnlyBanner, NO_SINGLE_PK_BANNER);

  const noPk: TableSchema = {
    name: 'log',
    columns: [col('msg', 'TEXT')],
    primaryKey: [],
    indexes: [],
  };
  const logActions = rowActions(noPk, perms({ log: ['write', 'delete'] }));
  assert.equal(logActions.singlePk, false);
  assert.equal(logActions.canAdd, true);
  assert.equal(logActions.canEdit, false);
  assert.equal(logActions.canDelete, false);
  assert.equal(logActions.readOnlyBanner, NO_SINGLE_PK_BANNER);
});

test('rows: rowActions applies the same rules to system tables via items', () => {
  const users: TableSchema = {
    name: '_cms_users',
    columns: [col('username', 'TEXT', { pk: true, notNull: true })],
    primaryKey: ['username'],
    indexes: [],
  };
  const actions = rowActions(users, perms({ _cms_users: ['read', 'write', 'delete'] }));
  assert.equal(actions.singlePk, true);
  assert.equal(actions.pkColumn, 'username');
  assert.equal(actions.canAdd, true);
  assert.equal(actions.canEdit, true);
  assert.equal(actions.canDelete, true);
  assert.equal(actions.readOnlyBanner, null);

  const noPerms = rowActions(users, perms({ '*': ['read'] }));
  assert.equal(noPerms.canAdd, false);
  assert.equal(noPerms.canEdit, false);
  assert.equal(noPerms.canDelete, false);
});

test('rows: rowPkValue / hasRowPk resolve single primary keys safely', () => {
  assert.equal(rowPkValue(schema, { id: 7 }), 7);
  assert.equal(rowPkValue(schema, { id: 0 }), 0);
  assert.equal(rowPkValue(schema, { id: 'abc' }), 'abc');
  assert.equal(rowPkValue(schema, {}), undefined);

  assert.equal(hasRowPk(schema, { id: 7 }), true);
  assert.equal(hasRowPk(schema, { id: 0 }), true);
  assert.equal(hasRowPk(schema, { id: '' }), true);
  assert.equal(hasRowPk(schema, { id: null }), false);
  assert.equal(hasRowPk(schema, { id: undefined }), false);
  assert.equal(hasRowPk(schema, {}), false);

  const composite: TableSchema = {
    name: 'members',
    columns: [
      col('org', 'TEXT', { pk: true }),
      col('user', 'TEXT', { pk: true }),
    ],
    primaryKey: ['org', 'user'],
    indexes: [],
  };
  assert.equal(rowPkValue(composite, { org: 'a', user: 'b' }), undefined);
  assert.equal(hasRowPk(composite, { org: 'a', user: 'b' }), false);
});
