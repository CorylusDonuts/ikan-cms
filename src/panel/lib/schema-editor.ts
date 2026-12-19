// Pure table-schema editor logic for the panel (no runes; node-testable).
//
// Reuses the engine's DDL validation primitives (`validateIdent`,
// `normalizeColumnType`, `defaultIndexName`, `isSystemTable`) so client-side
// checks mirror the server where practical, while adding the UI's own
// limitations (e.g. SQLite ADD COLUMN constraints).
import {
  defaultIndexName,
  isSystemTable,
  normalizeColumnType,
  validateIdent,
} from '../../core/schema/ddl.ts';
import type {
  ColumnSchema,
  ColumnSpec,
  ColumnType,
  IndexSchema,
  IndexSpec,
  TableSchema,
  TableSpec,
} from '../../types.ts';

// ---- Options / labels

export const COLUMN_TYPES: readonly ColumnType[] = [
  'INTEGER',
  'TEXT',
  'REAL',
  'BLOB',
  'NUMERIC',
];

export const DEFAULT_MODES = [
  'none',
  'number',
  'text',
  'boolean',
  'CURRENT_TIMESTAMP',
  'CURRENT_DATE',
  'CURRENT_TIME',
] as const;

export type DefaultMode = (typeof DEFAULT_MODES)[number];

export const DEFAULT_MODE_OPTIONS: ReadonlyArray<{ value: DefaultMode; label: string }> = [
  { value: 'none', label: 'None' },
  { value: 'number', label: 'Literal number' },
  { value: 'text', label: 'Literal text' },
  { value: 'boolean', label: 'Boolean (0/1)' },
  { value: 'CURRENT_TIMESTAMP', label: 'CURRENT_TIMESTAMP' },
  { value: 'CURRENT_DATE', label: 'CURRENT_DATE' },
  { value: 'CURRENT_TIME', label: 'CURRENT_TIME' },
];

export const COLLATE_OPTIONS = [
  { value: '', label: 'None' },
  { value: 'NOCASE', label: 'NOCASE' },
  { value: 'BINARY', label: 'BINARY' },
  { value: 'RTRIM', label: 'RTRIM' },
] as const;

export type CollateOption = '' | 'NOCASE' | 'BINARY' | 'RTRIM';

const COLLATE_SET = new Set(['NOCASE', 'BINARY', 'RTRIM']);

const NUMBER_LITERAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

// ---- Draft models

export type ColumnDraft = {
  name: string;
  type: string;
  primaryKey: boolean;
  autoIncrement: boolean;
  notNull: boolean;
  unique: boolean;
  defaultMode: DefaultMode;
  defaultNumber: string;
  defaultText: string;
  defaultBool: boolean;
  collate: CollateOption;
};

export function newColumnDraft(overrides: Partial<ColumnDraft> = {}): ColumnDraft {
  return {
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
    ...overrides,
  };
}

export type IndexDraft = {
  name: string;
  columns: string[];
  unique: boolean;
};

export function newIndexDraft(overrides: Partial<IndexDraft> = {}): IndexDraft {
  return {
    name: overrides.name ?? '',
    columns: overrides.columns === undefined ? [] : [...overrides.columns],
    unique: overrides.unique ?? false,
  };
}

export type ColumnFieldErrors = Record<string, string>;
export type IndexFieldErrors = Record<string, string>;

export type TableDraftErrors = {
  name?: string;
  general?: string;
  columns: Record<number, ColumnFieldErrors>;
  indexes: Record<number, IndexFieldErrors>;
};

export type ColumnBuildResult =
  | { ok: true; spec: ColumnSpec }
  | { ok: false; errors: ColumnFieldErrors };

export type IndexBuildResult =
  | { ok: true; spec: IndexSpec; resolvedName: string }
  | { ok: false; errors: IndexFieldErrors };

export type TableBuildResult =
  | { ok: true; spec: TableSpec }
  | { ok: false; errors: TableDraftErrors };

export type BuildColumnOptions = { mode?: 'create' | 'addColumn' };

// ---- Validation helpers

function capitalize(text: string): string {
  return text.slice(0, 1).toUpperCase() + text.slice(1);
}

function identErrorMessage(name: unknown, kind: 'column' | 'index' | 'table'): string | null {
  if (typeof name !== 'string' || name === '') {
    return `${capitalize(kind)} name is required.`;
  }
  try {
    validateIdent(name);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : 'Invalid identifier.';
  }
}

export function isSystemSchemaName(name: string): boolean {
  if (typeof name !== 'string' || name === '') return false;
  return name.toLowerCase().startsWith('_cms_') || isSystemTable(name);
}

// ---- Defaults

export type DefaultResolution =
  | { ok: true; value: string | number | boolean | undefined }
  | { ok: false; error: string };

/**
 * Resolve the draft's DEFAULT mode into the value sent in `ColumnSpec.default`.
 * Returns `value: undefined` for mode `none` (the property is omitted).
 */
export function resolveColumnDefault(
  draft: Pick<ColumnDraft, 'defaultMode' | 'defaultNumber' | 'defaultText' | 'defaultBool'>,
): DefaultResolution {
  switch (draft.defaultMode) {
    case 'none':
      return { ok: true, value: undefined };
    case 'number': {
      const raw = typeof draft.defaultNumber === 'string' ? draft.defaultNumber.trim() : '';
      if (raw === '') return { ok: false, error: 'Enter a default number.' };
      if (!NUMBER_LITERAL_RE.test(raw)) {
        return { ok: false, error: 'Default must be a valid finite number.' };
      }
      const value = Number(raw);
      if (!Number.isFinite(value)) {
        return { ok: false, error: 'Default number must be finite.' };
      }
      return { ok: true, value };
    }
    case 'text':
      return { ok: true, value: typeof draft.defaultText === 'string' ? draft.defaultText : '' };
    case 'boolean':
      return { ok: true, value: draft.defaultBool === true };
    case 'CURRENT_TIMESTAMP':
    case 'CURRENT_DATE':
    case 'CURRENT_TIME':
      return { ok: true, value: draft.defaultMode };
    default:
      return { ok: false, error: 'Unsupported default mode.' };
  }
}

// ---- Column validation / spec building

/**
 * Validate a column draft and build its `ColumnSpec`.
 *
 * In `create` mode the engine's rules are mirrored: identifier regex +
 * reserved keywords + system prefix (via `validateIdent`), supported types,
 * AUTOINCREMENT only on an INTEGER primary key. In `addColumn` mode the SQLite
 * ADD COLUMN restrictions are also enforced: no PRIMARY KEY, AUTOINCREMENT, or
 * UNIQUE. NOT NULL without a DEFAULT is allowed (the UI shows a hint instead).
 */
export function buildColumnSpec(
  draft: ColumnDraft,
  opts: BuildColumnOptions = {},
): ColumnBuildResult {
  const mode = opts.mode ?? 'create';
  const errors: ColumnFieldErrors = {};

  const name = typeof draft.name === 'string' ? draft.name : '';
  const nameError = identErrorMessage(name, 'column');
  if (nameError !== null) errors.name = nameError;

  let normalizedType: ColumnType | null = null;
  if (typeof draft.type !== 'string' || draft.type.trim() === '') {
    errors.type = 'Select a column type.';
  } else {
    try {
      normalizedType = normalizeColumnType(draft.type);
    } catch (err) {
      errors.type = err instanceof Error ? err.message : 'Unsupported column type.';
    }
  }

  if (mode === 'addColumn') {
    if (draft.primaryKey === true) {
      errors.primaryKey = 'PRIMARY KEY cannot be added to an existing table.';
    }
    if (draft.autoIncrement === true) {
      errors.autoIncrement = 'AUTOINCREMENT cannot be added to an existing table.';
    }
    if (draft.unique === true) {
      errors.unique = 'UNIQUE constraints cannot be added to an existing table.';
    }
  } else if (draft.autoIncrement === true) {
    if (draft.primaryKey !== true) {
      errors.autoIncrement = `AUTOINCREMENT requires PRIMARY KEY: ${name}`;
    } else if (normalizedType !== null && normalizedType !== 'INTEGER') {
      errors.autoIncrement = `AUTOINCREMENT only allowed on INTEGER primary key: ${name}`;
    }
  }

  const rawCollate = typeof draft.collate === 'string' ? draft.collate.trim().toUpperCase() : '';
  if (rawCollate !== '' && !COLLATE_SET.has(rawCollate)) {
    errors.collate = `unsupported COLLATE: ${String(draft.collate)}`;
  }

  const defaultResult = resolveColumnDefault(draft);
  if (!defaultResult.ok) errors.default = defaultResult.error;

  if (Object.keys(errors).length > 0) return { ok: false, errors };

  const spec: ColumnSpec = {
    name,
    type: normalizedType ?? 'TEXT',
  };
  if (draft.notNull === true) spec.notNull = true;
  if (mode !== 'addColumn' && draft.primaryKey === true) spec.primaryKey = true;
  if (mode !== 'addColumn' && draft.autoIncrement === true) spec.autoIncrement = true;
  if (mode !== 'addColumn' && draft.unique === true) spec.unique = true;
  if (defaultResult.ok && defaultResult.value !== undefined) {
    spec.default = defaultResult.value;
  }
  if (rawCollate !== '') {
    spec.collate = rawCollate as 'NOCASE' | 'BINARY' | 'RTRIM';
  }
  return { ok: true, spec };
}

// ---- Index validation / spec building

/** Default generated index name for the given table and selected columns. */
export function indexAutoName(tableName: string, columns: readonly string[] = []): string {
  const cols = Array.isArray(columns) ? columns.filter((c) => typeof c === 'string') : [];
  return defaultIndexName(typeof tableName === 'string' ? tableName : '', { columns: [...cols] });
}

/**
 * Validate an index draft against the table's defined columns and build its
 * `IndexSpec`. Blank names are omitted so the server computes the same default
 * name shown by `indexAutoName`.
 */
export function buildIndexSpec(
  draft: IndexDraft,
  tableName: string,
  columnNames: readonly string[] = [],
): IndexBuildResult {
  const errors: IndexFieldErrors = {};
  const columns = Array.isArray(draft.columns) ? draft.columns : [];

  if (columns.length === 0) {
    errors.columns = 'Select at least one column.';
  } else {
    const known = new Set(
      (Array.isArray(columnNames) ? columnNames : []).map((name) => name.toLowerCase()),
    );
    for (const column of columns) {
      if (typeof column !== 'string' || column === '') {
        errors.columns = 'Index contains an invalid column name.';
        break;
      }
      if (!known.has(column.toLowerCase())) {
        errors.columns = `Index references an unknown column: ${column}`;
        break;
      }
    }
  }

  const explicitName = typeof draft.name === 'string' ? draft.name.trim() : '';
  if (explicitName !== '') {
    const nameError = identErrorMessage(explicitName, 'index');
    if (nameError !== null) errors.name = nameError;
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };

  const spec: IndexSpec = { columns: [...columns] };
  if (explicitName !== '') spec.name = explicitName;
  if (draft.unique === true) spec.unique = true;
  const resolvedName = explicitName !== '' ? explicitName : indexAutoName(tableName, columns);
  return { ok: true, spec, resolvedName };
}

// ---- Table validation / spec building

export function emptyTableDraftErrors(): TableDraftErrors {
  return { columns: {}, indexes: {} };
}

/**
 * Validate the full create-table form and build a `TableSpec`.
 *
 * Rules: valid non-system table identifier; at least one column; column names
 * unique case-insensitively; at most one PRIMARY KEY; index columns exist;
 * index names (explicit or auto-generated) unique case-insensitively. Optional
 * keys are omitted when empty/false so the payload stays clean.
 */
export function buildTableSpec(
  name: string,
  columns: readonly ColumnDraft[],
  indexes: readonly IndexDraft[] = [],
): TableBuildResult {
  const errors = emptyTableDraftErrors();
  const tableName = typeof name === 'string' ? name : '';

  const nameError = identErrorMessage(tableName, 'table');
  if (nameError !== null) errors.name = nameError;

  const columnDrafts = Array.isArray(columns) ? columns : [];
  const indexDrafts = Array.isArray(indexes) ? indexes : [];

  if (columnDrafts.length === 0) {
    errors.general = 'A table must have at least one column.';
  }

  const columnSpecs: ColumnSpec[] = [];
  const seenColumns = new Set<string>();
  const definedColumnNames: string[] = [];
  let primaryKeyCount = 0;

  columnDrafts.forEach((draft, index) => {
    const colErrors: ColumnFieldErrors = {};
    const result = buildColumnSpec(draft, { mode: 'create' });
    if (!result.ok) {
      Object.assign(colErrors, result.errors);
    } else {
      columnSpecs.push(result.spec);
    }

    const rawName = typeof draft.name === 'string' ? draft.name : '';
    if (rawName !== '') {
      definedColumnNames.push(rawName);
      const lower = rawName.toLowerCase();
      if (seenColumns.has(lower)) {
        const dup = `Duplicate column name: ${rawName}`;
        colErrors.name = colErrors.name === undefined ? dup : `${colErrors.name}. ${dup}`;
      }
      seenColumns.add(lower);
    }

    if (draft.primaryKey === true) primaryKeyCount++;

    if (Object.keys(colErrors).length > 0) errors.columns[index] = colErrors;
  });

  if (primaryKeyCount > 1) {
    errors.general =
      errors.general === undefined
        ? 'A table may have at most one PRIMARY KEY column.'
        : `${errors.general} A table may have at most one PRIMARY KEY column.`;
  }

  const indexSpecs: IndexSpec[] = [];
  const seenIndexNames = new Set<string>();

  indexDrafts.forEach((draft, index) => {
    const result = buildIndexSpec(draft, tableName, definedColumnNames);
    if (!result.ok) {
      errors.indexes[index] = result.errors;
      return;
    }
    const nameKey = result.resolvedName.toLowerCase();
    if (seenIndexNames.has(nameKey)) {
      errors.indexes[index] = {
        name: `Duplicate index name: ${result.resolvedName}`,
      };
      return;
    }
    seenIndexNames.add(nameKey);
    indexSpecs.push(result.spec);
  });

  if (
    errors.name !== undefined ||
    errors.general !== undefined ||
    Object.keys(errors.columns).length > 0 ||
    Object.keys(errors.indexes).length > 0
  ) {
    return { ok: false, errors };
  }

  const spec: TableSpec = {
    name: tableName,
    columns: columnSpecs,
  };
  if (indexSpecs.length > 0) spec.indexes = indexSpecs;
  return { ok: true, spec };
}

// ---- Schema lookup / summary helpers

/** Find a table schema by name: exact match first, then case-insensitive. */
export function findSchemaByName(
  schemas: readonly TableSchema[] | null | undefined,
  name: string,
): TableSchema | null {
  if (!Array.isArray(schemas) || typeof name !== 'string' || name === '') return null;
  const exact = schemas.find((schema) => schema.name === name);
  if (exact !== undefined) return exact;
  const lower = name.toLowerCase();
  return schemas.find((schema) => schema.name.toLowerCase() === lower) ?? null;
}

/** SQLite's internal autoindexes (`sqlite_autoindex_*`) cannot be dropped. */
export function isAutoIndex(name: string): boolean {
  return typeof name === 'string' && name.toLowerCase().startsWith('sqlite_autoindex_');
}

/** Short flag labels shown in the schema summary: PK, AI, NN, GEN. */
export function columnFlagLabels(column: ColumnSchema): string[] {
  const labels: string[] = [];
  if (column.pk === true) labels.push('PK');
  if (column.autoIncrement === true) labels.push('AI');
  if (column.notNull === true) labels.push('NN');
  if (column.generated === true) labels.push('GEN');
  return labels;
}

/** Human label for an index in the summary table. */
export function indexLabel(index: IndexSchema): string {
  const auto = isAutoIndex(index.name);
  if (auto) return index.unique ? 'internal unique' : 'internal';
  if (index.unique && index.partial) return 'partial unique';
  if (index.unique) return 'unique';
  if (index.partial) return 'partial';
  return 'index';
}

/**
 * Why a column cannot be dropped in the UI (PK or generated), or `null` when
 * it can be dropped. SQLite may still reject a drop for other schema reasons;
 * the server error is surfaced inline.
 */
export function columnDropDisabledReason(
  schema: TableSchema,
  column: ColumnSchema,
): string | null {
  const lower = column.name.toLowerCase();
  if (
    column.pk === true ||
    schema.primaryKey.some((pk) => pk.toLowerCase() === lower)
  ) {
    return 'Primary key columns cannot be dropped.';
  }
  if (column.generated === true) return 'Generated columns cannot be dropped.';
  return null;
}

/** Drop-table confirmation requires typing the canonical table name exactly. */
export function confirmDropTable(tableName: string, typed: string): boolean {
  return typeof tableName === 'string' && tableName !== '' && typed === tableName;
}
