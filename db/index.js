import pg from 'pg';
import { env } from '../config/env.js';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  ssl: env.DATABASE_SSL ? { rejectUnauthorized: false } : false,
});

// Log unexpected errors on idle clients so they do not fail silently
pool.on('error', (err) => {
  console.error('Unexpected PostgreSQL pool error:', err);
});

/**
 * Run a parameterized SQL query. Always pass user values via `params` ($1, $2, ...).
 */
export function query(text, params = []) {
  return pool.query(text, params);
}
