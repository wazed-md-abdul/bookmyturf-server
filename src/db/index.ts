import pg, { type QueryResult, type QueryResultRow } from 'pg';
import { env } from '../config/env.js';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  ssl: env.DATABASE_SSL ? { rejectUnauthorized: false } : false,
});

// Log unexpected errors on idle clients so they do not fail silently
pool.on('error', (err: Error) => {
  console.error('Unexpected PostgreSQL pool error:', err);
});

/**
 * Run a parameterized SQL query with a typed result row.
 * Always pass user values via `params` ($1, $2, ...).
 */
export function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: readonly unknown[] = []
): Promise<QueryResult<T>> {
  return pool.query<T>(text, params as unknown[]);
}
