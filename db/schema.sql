-- BookMyTurf PostgreSQL schema
-- Plain SQL (no ORM). Run once with: npm run db:init (or psql -f db/schema.sql)

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  email VARCHAR(255) NOT NULL UNIQUE,
  password_hash TEXT,
  google_id VARCHAR(255) UNIQUE,
  role VARCHAR(20) NOT NULL DEFAULT 'player'
    CHECK (role IN ('player', 'owner', 'admin')),
  avatar_url TEXT,
  phone VARCHAR(30),
  city VARCHAR(80),
  bio TEXT NOT NULL DEFAULT '',
  preferred_position VARCHAR(40),
  business_name VARCHAR(120),
  profile_completed BOOLEAN NOT NULL DEFAULT FALSE,
  is_blocked BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Safe migrations for existing databases
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone VARCHAR(30);
ALTER TABLE users ADD COLUMN IF NOT EXISTS city VARCHAR(80);
ALTER TABLE users ADD COLUMN IF NOT EXISTS bio TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS preferred_position VARCHAR(40);
ALTER TABLE users ADD COLUMN IF NOT EXISTS business_name VARCHAR(120);
ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_completed BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS turfs (
  id SERIAL PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  name VARCHAR(150) NOT NULL,
  area VARCHAR(100) NOT NULL,
  size VARCHAR(50) NOT NULL,
  price_per_hour NUMERIC(10, 2) NOT NULL CHECK (price_per_hour >= 0),
  open_hour SMALLINT NOT NULL CHECK (open_hour >= 0 AND open_hour <= 23),
  close_hour SMALLINT NOT NULL CHECK (close_hour >= 1 AND close_hour <= 24),
  description TEXT NOT NULL DEFAULT '',
  image_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (close_hour > open_hour)
);

CREATE TABLE IF NOT EXISTS bookings (
  id SERIAL PRIMARY KEY,
  turf_id INTEGER NOT NULL REFERENCES turfs(id) ON DELETE RESTRICT,
  player_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  date DATE NOT NULL,
  hour SMALLINT NOT NULL CHECK (hour >= 0 AND hour <= 23),
  amount NUMERIC(10, 2) NOT NULL CHECK (amount >= 0),
  status VARCHAR(20) NOT NULL DEFAULT 'Pending'
    CHECK (status IN ('Pending', 'Paid', 'Approved', 'Completed', 'Cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Prevents double booking for the same turf, date, and hour while active
CREATE UNIQUE INDEX IF NOT EXISTS one_active_booking
  ON bookings (turf_id, date, hour)
  WHERE status IN ('Pending', 'Paid', 'Approved');

CREATE TABLE IF NOT EXISTS payments (
  id SERIAL PRIMARY KEY,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE RESTRICT,
  player_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  tran_id VARCHAR(120) NOT NULL UNIQUE,
  val_id VARCHAR(120),
  amount NUMERIC(10, 2) NOT NULL CHECK (amount >= 0),
  status VARCHAR(30) NOT NULL DEFAULT 'Pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
