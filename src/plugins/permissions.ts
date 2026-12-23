// Declarative permission expression validation and evaluation.
// See PLUGIN_SYSTEM.md §4.2.

import { canFolder, canTable } from '../core/permissions.ts';
import type {
  Action,
  PermissionExpr,
  PermissionRequirement,
  RolePermissions,
} from '../types.ts';

const ACTIONS = new Set<string>(['read', 'write', 'delete']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasSymbolKeys(value: object): boolean {
  return Object.getOwnPropertySymbols(value).length > 0;
}

function fail(field: string, message: string): never {
  throw new Error(`invalid permission expression at ${field}: ${message}`);
}

function validateAction(value: unknown, field: string): Action {
  if (typeof value !== 'string' || !ACTIONS.has(value)) {
    fail(field, 'action must be "read", "write", or "delete"');
  }
  return value as Action;
}

function validateRequirement(value: unknown, field: string): PermissionRequirement {
  if (!isPlainObject(value) || hasSymbolKeys(value)) {
    fail(field, 'requirement must be a plain object');
  }
  const keys = Object.keys(value);
  const hasTable = Object.hasOwn(value, 'table');
  const hasFolder = Object.hasOwn(value, 'folder');
  const hasAction = Object.hasOwn(value, 'action');

  if (!hasAction) {
    fail(field, 'requirement must include "action"');
  }
  if (hasTable && hasFolder) {
    fail(field, 'requirement must not include both "table" and "folder"');
  }
  if (!hasTable && !hasFolder) {
    fail(field, 'requirement must include "table" or "folder"');
  }

  const expectedKeyCount = 2; // table|folder + action
  if (keys.length !== expectedKeyCount) {
    fail(field, 'requirement contains unknown extra keys');
  }

  const action = validateAction(value.action, `${field}.action`);

  if (hasTable) {
    if (typeof value.table !== 'string' || value.table.length === 0) {
      fail(`${field}.table`, 'table must be a non-empty string');
    }
    return { table: value.table, action };
  }

  if (typeof value.folder !== 'string' || value.folder.length === 0) {
    fail(`${field}.folder`, 'folder must be a non-empty string');
  }
  return { folder: value.folder, action };
}

export function validatePermissionExpr(value: unknown, field: string): PermissionExpr {
  if (!isPlainObject(value) || hasSymbolKeys(value)) {
    fail(field, 'expression must be a plain object');
  }
  const keys = Object.keys(value);
  const hasAnyOf = Object.hasOwn(value, 'anyOf');
  const hasAllOf = Object.hasOwn(value, 'allOf');

  if (!hasAnyOf && !hasAllOf) {
    return validateRequirement(value, field);
  }

  if (hasAnyOf && hasAllOf) {
    fail(field, 'expression must not include both "anyOf" and "allOf"');
  }
  if (keys.length !== 1) {
    fail(field, 'expression contains unknown extra keys');
  }

  const combinator = hasAnyOf ? 'anyOf' : 'allOf';
  const list = value[combinator];
  if (!Array.isArray(list) || list.length === 0) {
    fail(`${field}.${combinator}`, 'must be a non-empty array');
  }

  const requirements: PermissionRequirement[] = [];
  for (let index = 0; index < list.length; index++) {
    const itemField = `${field}.${combinator}[${index}]`;
    const item = list[index];
    if (
      isPlainObject(item) &&
      (Object.hasOwn(item, 'anyOf') || Object.hasOwn(item, 'allOf'))
    ) {
      fail(itemField, 'nested expressions are not allowed');
    }
    requirements.push(validateRequirement(item, itemField));
  }

  return hasAnyOf ? { anyOf: requirements } : { allOf: requirements };
}

function requirementSatisfied(
  permissions: RolePermissions,
  requirement: PermissionRequirement,
): boolean {
  if ('table' in requirement) {
    return canTable(permissions, requirement.table, requirement.action);
  }
  return canFolder(permissions, requirement.folder, requirement.action);
}

function isUsablePermissions(value: unknown): value is RolePermissions {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as { tables?: unknown; folders?: unknown };
  return (
    record.tables !== null &&
    typeof record.tables === 'object' &&
    !Array.isArray(record.tables) &&
    record.folders !== null &&
    typeof record.folders === 'object' &&
    !Array.isArray(record.folders)
  );
}

export function satisfiesPermissionExpr(
  permissions: RolePermissions,
  expr: PermissionExpr | null | undefined,
): boolean {
  if (expr === null || expr === undefined) return true;

  const validated = validatePermissionExpr(expr, 'permission expression');
  if (!isUsablePermissions(permissions)) return false;
  if ('anyOf' in validated) {
    return validated.anyOf.some((req) => requirementSatisfied(permissions, req));
  }
  if ('allOf' in validated) {
    return validated.allOf.every((req) => requirementSatisfied(permissions, req));
  }
  return requirementSatisfied(permissions, validated);
}
