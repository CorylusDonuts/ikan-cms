import { nodeSqliteDriver } from '../../src/drivers/node-sqlite.ts';
import type {
  BlobStore,
  Caller,
  CmsConfig,
  RolePermissions,
  SqlDriver,
} from '../../src/types.ts';
import { createMemoryBlob } from './memory-blob.ts';

export { createMemoryBlob };

export function makeDb(): SqlDriver {
  return nodeSqliteDriver();
}

export function makeBlob(): BlobStore {
  return createMemoryBlob();
}

export function makeTestConfig(overrides: Partial<CmsConfig> = {}): CmsConfig {
  return {
    basePath: '/admin',
    sql: makeDb(),
    blob: makeBlob(),
    secret: 'test-secret-0123456789abcdef',
    adminRole: 'admin',
    sessionTtlSec: 14400,
    defaultLimit: 50,
    maxLimit: 200,
    ...overrides,
  };
}

export function fullPermissions(): RolePermissions {
  return {
    tables: { '*': ['read', 'write', 'delete'] },
    folders: { '*': ['read', 'write', 'delete'] },
  };
}

export function makeCaller(role = '', permissions?: RolePermissions): Caller {
  return {
    username: null,
    role,
    system: true,
    permissions: permissions ?? { tables: {}, folders: {} },
  };
}
