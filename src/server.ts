import app from './app.js';
import { env } from './config/env.js';
import { pool } from './db/index.js';

async function start(): Promise<void> {
  try {
    await pool.query('SELECT 1');
    console.log('Connected to PostgreSQL.');
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('Could not connect to PostgreSQL on startup:', message);
    console.error('Check DATABASE_URL in server/.env and make sure PostgreSQL is running.');
  }

  const server = app.listen(env.PORT, () => {
    console.log(`BookMyTurf server running on http://localhost:${env.PORT}`);
  });

  const shutdown = (signal: NodeJS.Signals): void => {
    console.log(`\nReceived ${signal}. Shutting down gracefully...`);
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

void start();
