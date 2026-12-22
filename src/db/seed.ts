import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { pool } from './index.js';

const name = (process.env.SEED_ADMIN_NAME || 'Site Admin').trim();
const email = (process.env.SEED_ADMIN_EMAIL || '').trim().toLowerCase();
const password = process.env.SEED_ADMIN_PASSWORD || '';
const includeSampleTurfs = process.argv.includes('--sample');

if (!email || !password || password.length < 8) {
  console.error(
    'Please set SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD (at least 8 characters) in server/.env before running db:seed.'
  );
  process.exit(1);
}

type SampleTurfTuple = readonly [
  name: string,
  area: string,
  size: string,
  price: number,
  openHour: number,
  closeHour: number,
  description: string,
];

async function seed(): Promise<void> {
  try {
    const existing = await pool.query<{ id: number; role: string }>(
      'SELECT id, role FROM users WHERE email = $1',
      [email]
    );

    const existingRow = existing.rows[0];
    let adminId: number;

    if (existingRow) {
      adminId = existingRow.id;
      await pool.query(
        `UPDATE users SET role = 'admin', is_blocked = FALSE WHERE id = $1`,
        [adminId]
      );
      console.log(`Updated existing user (${email}) to admin role.`);
    } else {
      const passwordHash = await bcrypt.hash(password, 10);
      const inserted = await pool.query<{ id: number }>(
        `INSERT INTO users (name, email, password_hash, role, is_blocked)
         VALUES ($1, $2, $3, 'admin', FALSE)
         RETURNING id`,
        [name, email, passwordHash]
      );
      const row = inserted.rows[0];
      if (!row) {
        throw new Error('Failed to create admin user.');
      }
      adminId = row.id;
      console.log(`Created admin account (${email}) with id=${adminId}.`);
    }

    if (includeSampleTurfs) {
      const ownerEmail = 'owner@bookmyturf.local';
      const ownerCheck = await pool.query<{ id: number }>(
        'SELECT id FROM users WHERE email = $1',
        [ownerEmail]
      );

      let ownerId: number;
      if (ownerCheck.rows[0]) {
        ownerId = ownerCheck.rows[0].id;
      } else {
        const ownerHash = await bcrypt.hash(password, 10);
        const ownerInsert = await pool.query<{ id: number }>(
          `INSERT INTO users (name, email, password_hash, role, is_blocked)
           VALUES ('Demo Owner', $1, $2, 'owner', FALSE)
           RETURNING id`,
          [ownerEmail, ownerHash]
        );
        const ownerRow = ownerInsert.rows[0];
        if (!ownerRow) {
          throw new Error('Failed to create demo owner user.');
        }
        ownerId = ownerRow.id;
        console.log(`Created demo owner account (${ownerEmail}) using SEED_ADMIN_PASSWORD.`);
      }

      const sampleTurfs: readonly SampleTurfTuple[] = [
        [
          'Green Arena',
          'Mirpur',
          '5-a-side',
          1200,
          6,
          23,
          'Floodlit 5-a-side football turf with locker rooms.',
        ],
        [
          'Kickoff Ground',
          'Uttara',
          '7-a-side',
          1800,
          6,
          23,
          'Spacious 7-a-side FIFA-quality artificial grass pitch.',
        ],
        [
          'Night Owl Turf',
          'Dhanmondi',
          '6-a-side',
          1500,
          7,
          24,
          'Popular rooftop football turf for late-night matches.',
        ],
      ];

      for (const [turfName, area, size, price, openH, closeH, desc] of sampleTurfs) {
        const exists = await pool.query<{ id: number }>(
          'SELECT id FROM turfs WHERE owner_id = $1 AND name = $2',
          [ownerId, turfName]
        );
        if (exists.rows.length === 0) {
          await pool.query(
            `INSERT INTO turfs (owner_id, name, area, size, price_per_hour, open_hour, close_hour, description)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [ownerId, turfName, area, size, price, openH, closeH, desc]
          );
          console.log(`Added sample turf: ${turfName}`);
        }
      }
    }
  } finally {
    await pool.end();
  }
}

seed().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error('Seed failed:', message);
  process.exit(1);
});
