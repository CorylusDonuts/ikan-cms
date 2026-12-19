// Pure row-browser helpers: row form state/payload building, cell display,
// and permission-derived row actions (no runes, node-testable).
import type { ColumnSchema, RolePermissions, Row, TableSchema } from '../../types.ts';
import { canTable } from '../../core/permissions.ts';
import {
  columnAffinity,
  hasDefault,
  isPrimaryKeyColumn,
  sameColumnName,
  singlePkColumn,
} from './query.ts';

// ---- Schema / PK helpers (row-action oriented)

export function pkColumnOf(schema: TableSchema): ColumnSchema | null {
  return singlePkColumn(schema);
}

export function isAutoIncrementColumn(column: ColumnSchema): boolean {
  return column.autoIncrement === true;
}

// ---- Row actions

export type RowActions = {
  singlePk: boolean;
  pkColumn: string | null;
  canAdd: boolean;
  canEdit: boolean;
  canDelete: boolean;
  readOnlyBanner: string | null;
};

export const NO_SINGLE_PK_BANNER =
  'This table has no single-column primary key, so rows are read-only (editing and deleting disabled).';

export function rowActions(schema: TableSchema, permissions: RolePermissions): RowActions {
  const pk = singlePkColumn(schema);
  const singlePk = pk !== null;
  const canWrite = canTable(permissions, schema.name, 'write');
  const canDelete = canTable(permissions, schema.name, 'delete');
  return {
    singlePk,
    pkColumn: pk === null ? null : pk.name,
    canAdd: canWrite,
    canEdit: singlePk && canWrite,
    canDelete: singlePk && canDelete,
    readOnlyBanner: singlePk ? null : NO_SINGLE_PK_BANNER,
  };
}

/** The primary key value of a row when the table has a single PK. */
export function rowPkValue(schema: TableSchema, row: Row): unknown {
  const pk = singlePkColumn(schema);
  if (pk === null) return undefined;
  return row[pk.name];
}

/** True when a row can safely be addressed by its single primary key. */
export function hasRowPk(schema: TableSchema, row: Row): boolean {
  const pk = singlePkColumn(schema);
  if (pk === null) return false;
  if (!Object.hasOwn(row, pk.name)) return false;
  const value = row[pk.name];
  return value !== undefined && value !== null;
}

// ---- Cell display

export function isBlobLikeValue(value: unknown): boolean {
  return value !== null && typeof value === 'object';
}

function blobByteLength(value: unknown): number | null {
  if (value === null || typeof value !== 'object') return null;
  if (typeof ArrayBuffer !== 'undefined') {
    if (value instanceof ArrayBuffer) return value.byteLength;
    if (ArrayBuffer.isView(value)) return value.byteLength;
  }
  const length = (value as { length?: unknown }).length;
  if (typeof length === 'number' && Number.isFinite(length)) return length;
  return null;
}

export type CellKind = 'null' | 'number' | 'blob' | 'text';

export type CellDisplay = {
  kind: CellKind;
  text: string;
  title: string | null;
  align: 'left' | 'right';
  isNull: boolean;
  isBlob: boolean;
};

/** Render an SQLite row value for the row browser table. */
export function displayCell(value: unknown): CellDisplay {
  if (value === null || value === undefined) {
    return { kind: 'null', text: 'NULL', title: null, align: 'left', isNull: true, isBlob: false };
  }
  if (isBlobLikeValue(value)) {
    const bytes = blobByteLength(value);
    const title = bytes === null ? 'BLOB' : `BLOB (${bytes} bytes)`;
    return { kind: 'blob', text: 'BLOB', title, align: 'left', isNull: false, isBlob: true };
  }
  if (typeof value === 'number') {
    return { kind: 'number', text: String(value), title: null, align: 'right', isNull: false, isBlob: false };
  }
  if (typeof value === 'boolean') {
    return {
      kind: 'text',
      text: value ? '1' : '0',
      title: null,
      align: 'left',
      isNull: false,
      isBlob: false,
    };
  }
  if (typeof value === 'bigint') {
    return {
      kind: 'number',
      text: value.toString(),
      title: null,
      align: 'right',
      isNull: false,
      isBlob: false,
    };
  }
  const text = String(value);
  return { kind: 'text', text, title: text, align: 'left', isNull: false, isBlob: false };
}

/** Short display of a primary key value for confirmations/toasts. */
export function displayPk(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'string') return value === '' ? '(empty)' : value;
  if (typeof value === 'object') return 'BLOB';
  return String(value);
}

// ---- Row form metadata / state

export type RowFormMode = 'create' | 'edit';

export type RowFieldKind = 'text' | 'integer' | 'real' | 'numeric' | 'blob' | 'pk';

export type RowFormField = {
  name: string;
  /** Display label (e.g. "Password" for the virtual users field). */
  label: string;
  column: ColumnSchema;
  kind: RowFieldKind;
  /** Whether empty input is stored as NULL. */
  nullable: boolean;
  /** Primary key shown read-only on edit. */
  readOnly: boolean;
  blob: boolean;
  /** Create-mode required (NOT NULL without a usable default). */
  required: boolean;
  hasDefault: boolean;
  defaultText: string | null;
  hint: string | null;
  /** Input treatment for text-like fields. */
  inputType: 'text' | 'password';
  /** Minimum length for virtual fields such as password. */
  minLength: number | null;
  /** True for synthetic fields not present in the table schema. */
  virtual: boolean;
};

export const PASSWORD_MIN_LENGTH = 8;

/** True for the engine's virtual users table (case-insensitive). */
export function isCmsUsersSchema(schema: TableSchema): boolean {
  return schema.name.toLowerCase() === '_cms_users';
}

function isPasswordField(field: RowFormField): boolean {
  return field.virtual && field.name.toLowerCase() === 'password';
}

export function rowFormFields(schema: TableSchema, mode: RowFormMode): RowFormField[] {
  const fields: RowFormField[] = [];
  const usersTable = isCmsUsersSchema(schema);
  for (const column of schema.columns) {
    if (column.generated === true) continue;
    // The virtual password replaces the hidden password_hash column.
    if (usersTable && column.name.toLowerCase() === 'password_hash') continue;
    const pk = column.pk === true || isPrimaryKeyColumn(schema, column);
    if (mode === 'create' && pk && column.autoIncrement === true) continue;

    const affinity = columnAffinity(column.type);
    const blob = affinity === 'BLOB';
    const readOnly = mode === 'edit' && pk;
    let kind: RowFieldKind;
    if (blob) kind = 'blob';
    else if (readOnly) kind = 'pk';
    else if (affinity === 'INTEGER') kind = 'integer';
    else if (affinity === 'REAL') kind = 'real';
    else if (affinity === 'NUMERIC') kind = 'numeric';
    else kind = 'text';

    const nullable = !blob && !readOnly && !pk && !column.notNull;
    const hasDef = hasDefault(column);
    const required = mode === 'create' && !blob && !readOnly && column.notNull && !hasDef;

    let hint: string | null = null;
    if (blob) hint = 'Read-only.';
    else if (readOnly) hint = 'Read-only.';

    const rawDefault = column.default === null || column.default === undefined ? '' : String(column.default);
    fields.push({
      name: column.name,
      label: column.name,
      column,
      kind,
      nullable,
      readOnly,
      blob,
      required,
      hasDefault: hasDef,
      defaultText: rawDefault === '' ? null : rawDefault,
      hint,
      inputType: 'text',
      minLength: null,
      virtual: false,
    });
  }

  if (usersTable && !fields.some((field) => field.name.toLowerCase() === 'password')) {
    const passwordColumn: ColumnSchema = {
      name: 'password',
      type: 'TEXT',
      notNull: true,
      pk: false,
      autoIncrement: false,
      default: null,
    };
    fields.push({
      name: 'password',
      label: 'Password',
      column: passwordColumn,
      kind: 'text',
      nullable: false,
      readOnly: false,
      blob: false,
      required: mode === 'create',
      hasDefault: false,
      defaultText: null,
      hint:
        mode === 'create'
          ? 'Hashed by the server. Minimum 8 characters.'
          : 'Hashed by the server. Leave blank to keep the current password.',
      inputType: 'password',
      minLength: PASSWORD_MIN_LENGTH,
      virtual: true,
    });
  }

  return fields;
}

/** Concise notes for columns omitted from the form (generated/auto-increment). */
export function rowFormNotes(schema: TableSchema, mode: RowFormMode): string[] {
  const notes: string[] = [];
  for (const column of schema.columns) {
    if (column.generated === true) {
      notes.push(`${column.name}: generated column, computed by the database.`);
      continue;
    }
    const pk = column.pk === true || isPrimaryKeyColumn(schema, column);
    if (mode === 'create' && pk && column.autoIncrement === true) {
      notes.push(`${column.name}: auto-generated primary key.`);
    }
  }
  if (isCmsUsersSchema(schema)) {
    notes.push(
      mode === 'create'
        ? 'password: hashed by the server (required, minimum 8 characters).'
        : 'password: hashed by the server (leave blank to keep).',
    );
  }
  return notes;
}

export type RowFieldState = {
  value: string;
  dirty: boolean;
  /** Initial normalized form value on edit (used to omit unchanged fields). */
  originalValue?: string;
};

export type RowFormState = Record<string, RowFieldState>;

export function rowFormState(
  schema: TableSchema,
  mode: RowFormMode,
  row: Row | null = null,
): RowFormState {
  const state: RowFormState = {};
  const fields = rowFormFields(schema, mode);
  for (const field of fields) {
    let value = '';
    if (mode === 'edit' && row !== null && row !== undefined) {
      const raw = row[field.name];
      if (raw !== null && raw !== undefined) {
        if (isBlobLikeValue(raw)) {
          value = '';
        } else if (typeof raw === 'boolean') {
          value = raw ? '1' : '0';
        } else {
          value = String(raw);
        }
      }
    }
    if (mode === 'edit') {
      state[field.name] = { value, dirty: false, originalValue: value };
    } else {
      state[field.name] = { value, dirty: false };
    }
  }
  return state;
}

// ---- Row form payload building / validation

const FORM_INT_RE = /^[+-]?\d+$/;
const FORM_REAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const FORM_NUMERIC_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

type CoercedField =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

function isNumericField(field: RowFormField): boolean {
  return field.kind === 'integer' || field.kind === 'real' || field.kind === 'numeric';
}

function isBlankInput(field: RowFormField, value: string): boolean {
  if (isNumericField(field)) return value.trim() === '';
  return value === '';
}

function coerceFormValue(column: ColumnSchema, value: string): CoercedField {
  const affinity = columnAffinity(column.type);
  if (affinity === 'INTEGER') {
    const trimmed = value.trim();
    if (trimmed === '') return { ok: false, error: 'Enter a whole number.' };
    if (!FORM_INT_RE.test(trimmed)) return { ok: false, error: 'Enter a whole number.' };
    const num = Number(trimmed);
    if (!Number.isFinite(num) || !Number.isSafeInteger(num)) {
      return { ok: false, error: 'Number is out of range.' };
    }
    return { ok: true, value: num };
  }
  if (affinity === 'REAL') {
    const trimmed = value.trim();
    if (trimmed === '') return { ok: false, error: 'Enter a number.' };
    if (!FORM_REAL_RE.test(trimmed)) return { ok: false, error: 'Enter a valid number.' };
    const num = Number(trimmed);
    if (!Number.isFinite(num)) return { ok: false, error: 'Number is out of range.' };
    return { ok: true, value: num };
  }
  if (affinity === 'NUMERIC') {
    const trimmed = value.trim();
    if (trimmed === '') return { ok: false, error: 'Enter a number.' };
    if (FORM_NUMERIC_RE.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) return { ok: true, value: num };
    }
    return { ok: true, value };
  }
  // TEXT (and any other affinity): keep the string verbatim, empty string allowed.
  return { ok: true, value };
}

export type RowPayloadResult = {
  ok: boolean;
  values: Row;
  errors: Record<string, string>;
  /** False when an edit produced no changed fields (nothing to save). */
  changed: boolean;
};

function parseNumericInput(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

/**
 * Whether an edit-form field differs from its initial (original) value.
 * Numeric fields compare by parsed value so formatting-only edits do not
 * count as changes. Untouched legacy invalid values stay unchanged and are
 * never validated unless the user actually edits them.
 */
function editFieldChanged(field: RowFormField, current: RowFieldState): boolean {
  if (isPasswordField(field)) return current.value !== '';
  const originalValue = current.originalValue ?? '';
  if (current.value === originalValue) return false;
  if (isNumericField(field)) {
    if (current.value.trim() === '' && originalValue.trim() === '') return false;
    const next = parseNumericInput(current.value);
    const original = parseNumericInput(originalValue);
    if (next !== null && original !== null && next === original) return false;
  }
  return true;
}

function passwordError(value: string): string | null {
  if (value === '') return 'Required. Password must be at least 8 characters.';
  if (value.length < PASSWORD_MIN_LENGTH) {
    return `Password must be at least ${PASSWORD_MIN_LENGTH} characters.`;
  }
  return null;
}

/** True when any editable field in an edit state differs from the original row. */
export function hasRowChanges(schema: TableSchema, state: RowFormState): boolean {
  for (const field of rowFormFields(schema, 'edit')) {
    if (field.blob || field.readOnly) continue;
    const current = state[field.name] ?? { value: '', dirty: false };
    if (editFieldChanged(field, current)) return true;
  }
  return false;
}

/**
 * Build the create/update payload from form state and collect per-field
 * validation errors.
 *
 * - create: skips generated/auto-increment PK/BLOB. Empty nullable fields send
 *   NULL. Empty non-nullable fields with a default are omitted so the database
 *   applies it. Required fields without a default error when empty. The
 *   `_cms_users` virtual `password` field is required (min 8 characters).
 * - edit: skips generated/PK/BLOB and includes ONLY fields changed from their
 *   original values. Untouched invalid legacy values are omitted and never
 *   validated. Empty nullable fields send NULL. Empty non-nullable TEXT sends
 *   an empty string, while empty non-nullable numeric fields error. Returns
 *   `changed: false` when nothing changed. The virtual `password` field is
 *   omitted when blank and validated (min 8 characters) when set.
 */
export function buildRowPayload(
  schema: TableSchema,
  mode: RowFormMode,
  state: RowFormState,
): RowPayloadResult {
  const values: Row = {};
  const errors: Record<string, string> = {};
  const fields = rowFormFields(schema, mode);
  let anyChanged = false;

  for (const field of fields) {
    if (field.blob || field.readOnly) continue;
    const column = field.column;
    const current = state[field.name] ?? { value: '', dirty: false };

    if (mode === 'create') {
      if (isPasswordField(field)) {
        const error = passwordError(current.value);
        if (error !== null) {
          errors[field.name] = error;
          continue;
        }
        values[field.name] = current.value;
        continue;
      }
      if (isBlankInput(field, current.value)) {
        if (field.nullable) {
          values[field.name] = null;
          continue;
        }
        if (field.hasDefault) continue;
        if (field.required) {
          errors[field.name] = 'Required.';
          continue;
        }
        const coerced = coerceFormValue(column, current.value);
        if (!coerced.ok) {
          errors[field.name] = coerced.error;
          continue;
        }
        values[field.name] = coerced.value;
        continue;
      }
      const coerced = coerceFormValue(column, current.value);
      if (!coerced.ok) {
        errors[field.name] = coerced.error;
        continue;
      }
      values[field.name] = coerced.value;
      continue;
    }

    // edit: only validate or coerce fields the user actually changed.
    if (isPasswordField(field)) {
      if (current.value === '') continue;
      anyChanged = true;
      const error = passwordError(current.value);
      if (error !== null) {
        errors[field.name] = error;
        continue;
      }
      values[field.name] = current.value;
      continue;
    }
    if (!editFieldChanged(field, current)) continue;
    anyChanged = true;
    if (isBlankInput(field, current.value)) {
      if (field.nullable) {
        values[field.name] = null;
        continue;
      }
      const coerced = coerceFormValue(column, current.value);
      if (!coerced.ok) {
        errors[field.name] = coerced.error;
        continue;
      }
      values[field.name] = coerced.value;
      continue;
    }
    const coerced = coerceFormValue(column, current.value);
    if (!coerced.ok) {
      errors[field.name] = coerced.error;
      continue;
    }
    values[field.name] = coerced.value;
  }

  return {
    ok: Object.keys(errors).length === 0,
    values,
    errors,
    changed: mode === 'create' ? true : anyChanged,
  };
}

/** True when a column has a single-PK-compatible equality (for row forms/actions). */
export function isSinglePkName(schema: TableSchema, name: string): boolean {
  const pk = singlePkColumn(schema);
  return pk !== null && sameColumnName(pk.name, name);
}
