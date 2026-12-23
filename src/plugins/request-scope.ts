// Request-scoped, caller-bound services for plugin API handlers.
// See PLUGIN_SYSTEM.md §4.4.

import { HttpError } from '../errors.ts';
import { anyTablePermission } from '../core/permissions.ts';
import type { RowsService } from '../core/rows-service.ts';
import type { SchemaService } from '../core/schema/service.ts';
import type { FileService, FilePutPreconditions } from '../files/service.ts';
import type {
  AggregateSpec,
  BlobMeta,
  BlobObject,
  BoundFileService,
  BoundRowsService,
  BoundSchemaService,
  CallCtx,
  Caller,
  ColumnSpec,
  FileDeleteBatchResult,
  FileEntry,
  FileMoveBatchResult,
  IndexSpec,
  PermissionExpr,
  PluginRequestContext,
  Row,
  SelectQuery,
  SessionInfo,
  TableSchema,
  TableSpec,
} from '../types.ts';
import { satisfiesPermissionExpr } from './permissions.ts';

export type PluginRequestContextDeps = {
  request: Request;
  url: URL;
  params: Record<string, string>;
  session: SessionInfo;
  caller: Caller;
  rows: RowsService;
  files: FileService;
  schema: SchemaService;
};

function forbidden(): HttpError {
  return new HttpError(403, 'FORBIDDEN', 'forbidden');
}

export function createPluginRequestContext(
  deps: PluginRequestContextDeps,
): PluginRequestContext {
  const { request, url, params, session, caller } = deps;
  const callCtx: CallCtx = { caller, request };

  const rows: BoundRowsService = {
    select(table: string, query: SelectQuery): Promise<Row[]> {
      return deps.rows.select(table, query, callCtx);
    },
    selectWithAggregates(
      table: string,
      query: SelectQuery,
      aggregates: AggregateSpec[],
    ): Promise<{ rows: Row[]; aggregates: Record<string, number> }> {
      return deps.rows.selectWithAggregates(table, query, aggregates, callCtx);
    },
    insert(table: string, values: Row): Promise<Row> {
      return deps.rows.insert(table, values, callCtx);
    },
    update(table: string, pk: unknown, values: Row): Promise<Row | null> {
      return deps.rows.update(table, pk, values, callCtx);
    },
    delete(table: string, pk: unknown): Promise<boolean> {
      return deps.rows.delete(table, pk, callCtx);
    },
  };

  const files: BoundFileService = {
    head(key: string): Promise<BlobMeta | null> {
      return deps.files.head(key, callCtx);
    },
    get(
      key: string,
      opts?: { range?: { offset: number; length: number } },
    ): Promise<BlobObject | null> {
      return deps.files.get(key, callCtx, opts);
    },
    put(
      key: string,
      body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array,
      meta?: { contentType?: string; custom?: Record<string, string> },
      preconditions?: FilePutPreconditions,
    ): Promise<BlobMeta> {
      return deps.files.put(key, body, meta ?? {}, callCtx, preconditions);
    },
    delete(key: string): Promise<boolean> {
      return deps.files.delete(key, callCtx);
    },
    move(
      from: string,
      to: string,
      opts?: { overwrite?: boolean },
    ): Promise<BlobMeta> {
      return deps.files.move(from, to, opts ?? {}, callCtx);
    },
    list(
      dir: string,
      opts?: { cursor?: string; limit?: number; includeHidden?: boolean },
    ): Promise<{ entries: FileEntry[]; cursor: string | null }> {
      return deps.files.list(dir, opts ?? {}, callCtx);
    },
    movePrefix(
      fromPrefix: string,
      toPrefix: string,
      opts?: { overwrite?: boolean; limit?: number; cursor?: string },
    ): Promise<FileMoveBatchResult> {
      return deps.files.movePrefix(fromPrefix, toPrefix, opts ?? {}, callCtx);
    },
    deleteKeys(keys: string[]): Promise<FileDeleteBatchResult> {
      return deps.files.deleteKeys(keys, callCtx);
    },
    deletePrefix(
      prefix: string,
      opts?: { limit?: number; cursor?: string },
    ): Promise<FileDeleteBatchResult> {
      return deps.files.deletePrefix(prefix, opts ?? {}, callCtx);
    },
  };

  const schema: BoundSchemaService = {
    getTable(name: string): Promise<TableSchema> {
      if (!anyTablePermission(session.permissions, name)) {
        return Promise.reject(forbidden());
      }
      return deps.schema.getTable(name);
    },
    async listTables(): Promise<string[]> {
      const names = await deps.schema.listTables();
      return names.filter((name) => anyTablePermission(session.permissions, name));
    },
    async listAllSchemas(opts?: { includeSystem?: boolean }): Promise<TableSchema[]> {
      const schemas = await deps.schema.listAllSchemas(opts);
      return schemas.filter((table) => anyTablePermission(session.permissions, table.name));
    },
    createTable(spec: TableSpec): Promise<TableSchema> {
      return deps.schema.createTable(spec, callCtx);
    },
    dropTable(name: string): Promise<void> {
      return deps.schema.dropTable(name, callCtx);
    },
    addColumn(table: string, col: ColumnSpec): Promise<TableSchema> {
      return deps.schema.addColumn(table, col, callCtx);
    },
    dropColumn(table: string, col: string): Promise<TableSchema> {
      return deps.schema.dropColumn(table, col, callCtx);
    },
    createIndex(table: string, index: IndexSpec): Promise<TableSchema> {
      return deps.schema.createIndex(table, index, callCtx);
    },
    dropIndex(table: string, name: string): Promise<TableSchema> {
      return deps.schema.dropIndex(table, name, callCtx);
    },
  };

  return {
    request,
    url,
    params,
    query: url.searchParams,
    session,
    rows,
    files,
    schema,
    require(expr: PermissionExpr): void {
      if (!satisfiesPermissionExpr(session.permissions, expr)) {
        throw forbidden();
      }
    },
  };
}
