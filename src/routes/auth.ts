import { Router, type NextFunction, type Request, type Response } from 'express';
import bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import { z } from 'zod';
import { env } from '../config/env.js';
import { query } from '../db/index.js';
import { verifyToken } from '../middleware/auth.js';
import { isPgErrorWithCode } from '../middleware/errorHandler.js';
import type { SafeUser, UserRow } from '../types/index.js';
import { clearAuthCookie, setAuthCookie, signToken, toSafeUser } from '../utils/jwt.js';
import { formatZodError } from '../utils/validation.js';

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

// POST /auth/register
router.post('/register', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Validation failed.',
      details: formatZodError(parsed.error),
    });
    return;
  }

  const { name, email, password } = parsed.data;

  try {
    const existing = await query<{ id: number }>('SELECT id FROM users WHERE email = $1', [email]);
    if (existing.rows.length > 0) {
      res.status(409).json({ error: 'An account with this email already exists.' });
      return;
    }

    const passwordHash = await bcrypt.hash(password, 10);

    // Role is always forced to 'player' for new accounts
    const result = await query<SafeUser>(
      `INSERT INTO users (name, email, password_hash, role)
       VALUES ($1, $2, $3, 'player')
       RETURNING id, name, email, role, is_blocked, created_at`,
      [name, email, passwordHash]
    );

    const user = result.rows[0];
    if (!user) {
      res.status(500).json({ error: 'Failed to create user.' });
      return;
    }

    const token = signToken(user);
    setAuthCookie(res, token);

    res.status(201).json({ user: toSafeUser(user) });
  } catch (err) {
    if (isPgErrorWithCode(err, '23505')) {
      res.status(409).json({ error: 'An account with this email already exists.' });
      return;
    }
    next(err);
  }
});

// POST /auth/login
router.post('/login', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Validation failed.',
      details: formatZodError(parsed.error),
    });
    return;
  }

  const { email, password } = parsed.data;

  try {
    const result = await query<UserRow>(
      `SELECT id, name, email, password_hash, google_id, role, is_blocked, created_at
       FROM users
       WHERE email = $1`,
      [email]
    );

    const user = result.rows[0];
    if (!user || !user.password_hash) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    const passwordMatches = await bcrypt.compare(password, user.password_hash);
    if (!passwordMatches) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    if (user.is_blocked) {
      res.status(403).json({ error: 'Your account has been blocked.' });
      return;
    }

    const token = signToken(user);
    setAuthCookie(res, token);

    res.json({ user: toSafeUser(user) });
  } catch (err) {
    next(err);
  }
});

// POST /auth/google
router.post('/google', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!googleClient) {
    res.status(503).json({ error: 'Google sign-in is not configured on this server.' });
    return;
  }

  const parsed = googleSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Validation failed.',
      details: formatZodError(parsed.error),
    });
    return;
  }

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: parsed.data.idToken,
      audience: env.GOOGLE_CLIENT_ID,
    });
    payload = ticket.getPayload();
  } catch {
    res.status(401).json({ error: 'Invalid Google ID token.' });
    return;
  }

  if (!payload?.sub || !payload.email || !payload.email_verified) {
    res.status(401).json({ error: 'Google account email must be verified.' });
    return;
  }

  const googleId = payload.sub;
  const email = payload.email.trim().toLowerCase();
  const fallbackName = email.split('@')[0] ?? 'Player';
  const name = (payload.name || fallbackName).slice(0, 120);

  try {
    const byGoogle = await query<UserRow>(
      `SELECT id, name, email, password_hash, google_id, role, is_blocked, created_at
       FROM users
       WHERE google_id = $1`,
      [googleId]
    );

    let user: SafeUser | UserRow | undefined = byGoogle.rows[0];

    if (!user) {
      const byEmail = await query<UserRow>(
        `SELECT id, name, email, password_hash, google_id, role, is_blocked, created_at
         FROM users
         WHERE email = $1`,
        [email]
      );

      const existing = byEmail.rows[0];
      if (existing) {
        if (existing.google_id && existing.google_id !== googleId) {
          res.status(409).json({
            error: 'This email is already linked to a different Google account.',
          });
          return;
        }

        const updated = await query<SafeUser>(
          `UPDATE users
           SET google_id = $1
           WHERE id = $2
           RETURNING id, name, email, role, is_blocked, created_at`,
          [googleId, existing.id]
        );
        user = updated.rows[0];
      } else {
        const inserted = await query<SafeUser>(
          `INSERT INTO users (name, email, password_hash, google_id, role)
           VALUES ($1, $2, NULL, $3, 'player')
           RETURNING id, name, email, role, is_blocked, created_at`,
          [name, email, googleId]
        );
        user = inserted.rows[0];
      }
    }

    if (!user) {
      res.status(500).json({ error: 'Could not complete Google sign-in.' });
      return;
    }

    if (user.is_blocked) {
      res.status(403).json({ error: 'Your account has been blocked.' });
      return;
    }

    const token = signToken(user);
    setAuthCookie(res, token);

    res.json({ user: toSafeUser(user) });
  } catch (err) {
    next(err);
  }
});

// GET /auth/config — exposes only the public Google OAuth Client ID to the browser
router.get('/config', (_req: Request, res: Response): void => {
  res.json({
    googleClientId: env.GOOGLE_CLIENT_ID || null,
  });
});

// POST /auth/logout
router.post('/logout', (_req: Request, res: Response): void => {
  clearAuthCookie(res);
  res.json({ message: 'Logged out successfully.' });
});

// GET /auth/me
router.get('/me', verifyToken, (req: Request, res: Response): void => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  res.json({ user: toSafeUser(req.user) });
});

export default router;
