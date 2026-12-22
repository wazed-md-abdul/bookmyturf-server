import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function initDatabase(): Promise<void> {
  // Resolves to server/db/schema.sql from both src/db and dist/db
  const schemaPath = path.resolve(__dirname, '../../db/schema.sql');
  const sql = await fs.readFile(schemaPath, 'utf8');

  try {
    await pool.query(sql);
    console.log('Database schema applied successfully.');
  } finally {
    await pool.end();
  }
}

initDatabase().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error('Failed to apply database schema:', message);
  process.exit(1);
});
