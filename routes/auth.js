import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import { z } from 'zod';
import { env } from '../config/env.js';
import { query } from '../db/index.js';
import { verifyToken } from '../middleware/auth.js';
import { clearAuthCookie, setAuthCookie, signToken, toSafeUser } from '../utils/jwt.js';

const router = Router();
const googleClient = env.GOOGLE_CLIENT_ID ? new OAuth2Client(env.GOOGLE_CLIENT_ID) : null;

const registerSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(120),
  email: z.string().trim().toLowerCase().email('Please provide a valid email').max(255),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(72, 'Password must be at most 72 characters'),
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email('Please provide a valid email'),
  password: z.string().min(1, 'Password is required'),
});

const googleSchema = z.object({
  idToken: z.string().min(1, 'Google ID token is required'),
});

function formatZodError(error) {
  return error.issues.map((issue) => ({
    field: issue.path.join('.'),
    message: issue.message,
  }));
}

// POST /auth/register
router.post('/register', async (req, res, next) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Validation failed.',
      details: formatZodError(parsed.error),
    });
  }

  const { name, email, password } = parsed.data;

  try {
    const existing = await query('SELECT id FROM users WHERE email = $1', [email]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const passwordHash = await bcrypt.hash(password, 10);

    // Role is always forced to 'player' for new accounts
    const result = await query(
      `INSERT INTO users (name, email, password_hash, role)
       VALUES ($1, $2, $3, 'player')
       RETURNING id, name, email, role, is_blocked, created_at`,
      [name, email, passwordHash]
    );

    const user = result.rows[0];
    const token = signToken(user);
    setAuthCookie(res, token);

    return res.status(201).json({ user: toSafeUser(user) });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }
    return next(err);
  }
});

// POST /auth/login
router.post('/login', async (req, res, next) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Validation failed.',
      details: formatZodError(parsed.error),
    });
  }

  const { email, password } = parsed.data;

  try {
    const result = await query(
      `SELECT id, name, email, password_hash, role, is_blocked, created_at
       FROM users
       WHERE email = $1`,
      [email]
    );

    const user = result.rows[0];
    if (!user || !user.password_hash) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const passwordMatches = await bcrypt.compare(password, user.password_hash);
    if (!passwordMatches) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    if (user.is_blocked) {
      return res.status(403).json({ error: 'Your account has been blocked.' });
    }

    const token = signToken(user);
    setAuthCookie(res, token);

    return res.json({ user: toSafeUser(user) });
  } catch (err) {
    return next(err);
  }
});

// POST /auth/google
router.post('/google', async (req, res, next) => {
  if (!googleClient) {
    return res.status(503).json({ error: 'Google sign-in is not configured on this server.' });
  }

  const parsed = googleSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Validation failed.',
      details: formatZodError(parsed.error),
    });
  }

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: parsed.data.idToken,
      audience: env.GOOGLE_CLIENT_ID,
    });
    payload = ticket.getPayload();
  } catch {
    return res.status(401).json({ error: 'Invalid Google ID token.' });
  }

  if (!payload?.sub || !payload?.email || !payload.email_verified) {
    return res.status(401).json({ error: 'Google account email must be verified.' });
  }

  const googleId = payload.sub;
  const email = payload.email.trim().toLowerCase();
  const name = (payload.name || email.split('@')[0]).slice(0, 120);

  try {
    let result = await query(
      `SELECT id, name, email, google_id, role, is_blocked, created_at
       FROM users
       WHERE google_id = $1`,
      [googleId]
    );

    let user = result.rows[0];

    if (!user) {
      const byEmail = await query(
        `SELECT id, name, email, google_id, role, is_blocked, created_at
         FROM users
         WHERE email = $1`,
        [email]
      );

      if (byEmail.rows[0]) {
        const existing = byEmail.rows[0];
        if (existing.google_id && existing.google_id !== googleId) {
          return res.status(409).json({
            error: 'This email is already linked to a different Google account.',
          });
        }

        const updated = await query(
          `UPDATE users
           SET google_id = $1
           WHERE id = $2
           RETURNING id, name, email, role, is_blocked, created_at`,
          [googleId, existing.id]
        );
        user = updated.rows[0];
      } else {
        const inserted = await query(
          `INSERT INTO users (name, email, password_hash, google_id, role)
           VALUES ($1, $2, NULL, $3, 'player')
           RETURNING id, name, email, role, is_blocked, created_at`,
          [name, email, googleId]
        );
        user = inserted.rows[0];
      }
    }

    if (user.is_blocked) {
      return res.status(403).json({ error: 'Your account has been blocked.' });
    }

    const token = signToken(user);
    setAuthCookie(res, token);

    return res.json({ user: toSafeUser(user) });
  } catch (err) {
    return next(err);
  }
});

// POST /auth/logout
router.post('/logout', (req, res) => {
  clearAuthCookie(res);
  return res.json({ message: 'Logged out successfully.' });
});

// GET /auth/me
router.get('/me', verifyToken, (req, res) => {
  return res.json({ user: toSafeUser(req.user) });
});

export default router;
