// Per-table version registry for cache invalidation. See PLAN.md §4.4.

export interface VersionRegistry {
  get(table: string): number;
  bump(table: string): void;
}

export function createVersionRegistry(): VersionRegistry & { reset(): void } {
  const versions = new Map<string, number>();

  return {
    get(table: string): number {
      return versions.get(table.toLowerCase()) ?? 1;
    },
    bump(table: string): void {
      const key = table.toLowerCase();
      versions.set(key, (versions.get(key) ?? 1) + 1);
    },
    reset(): void {
      versions.clear();
    },
  };
}
