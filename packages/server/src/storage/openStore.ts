import type { KeepAliveStore } from './keepAliveStore.js';

export interface StoreLocation {
  readonly databaseUrl?: string;
  readonly dbPath: string;
}

export async function openKeepAliveStore(location: StoreLocation): Promise<KeepAliveStore> {
  if (location.databaseUrl !== undefined) {
    const { openPostgresStore } = await import('./postgresStore.js');
    return openPostgresStore(location.databaseUrl);
  }
  const { openSqliteStore } = await import('./sqliteStore.js');
  return openSqliteStore(location.dbPath);
}
