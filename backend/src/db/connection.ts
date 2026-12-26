import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import * as schema from './schema'

export type Db = ReturnType<typeof createDb>

function connect(databaseUrl: string) {
  // Supavisor's transaction mode requires prepare: false and, before 2.10,
  // never answers queries pipelined outside a transaction. fetch_types would
  // open a second connection while the transaction that read an enum holds the
  // first, and a full pool then stalls.
  return postgres(databaseUrl, { prepare: false, max_pipeline: 1, fetch_types: false })
}

export function createDb(databaseUrl: string): ReturnType<typeof drizzle<typeof schema>> {
  return drizzle(connect(databaseUrl), { schema })
}

// One client for `fn`, closed when it settles.
export type DbScope = <T>(fn: (db: Db) => Promise<T>) => Promise<T>

export async function withDb<T>(databaseUrl: string, fn: (db: Db) => Promise<T>): Promise<T> {
  const client = connect(databaseUrl)
  try {
    return await fn(drizzle(client, { schema }))
  } finally {
    await client.end()
  }
}
