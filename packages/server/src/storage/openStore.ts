import type { KeepAliveStore } from './keepAliveStore.js';
import { openPostgresStore } from './postgresStore.js';
import { openSqliteStore } from './sqliteStore.js';

export interface StoreLocation {
  readonly databaseUrl?: string;
  readonly dbPath: string;
}

export async function openKeepAliveStore(location: StoreLocation): Promise<KeepAliveStore> {
  if (location.databaseUrl !== undefined) {
    return openPostgresStore(location.databaseUrl);
  }
  return openSqliteStore(location.dbPath);
}
