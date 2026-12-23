import { Router, type NextFunction, type Request, type Response } from 'express';
import bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import { z } from 'zod';
import { env } from '../config/env.js';
import { query } from '../db/index.js';
import { verifyToken } from '../middleware/auth.js';
import { isPgErrorWithCode } from '../middleware/errorHandler.js';
import { imageUpload } from '../middleware/upload.js';
import type { SafeUser, UserRow } from '../types/index.js';
import {
  deleteCloudinaryAsset,
  isCloudinaryConfigured,
  uploadImageBufferToWebp,
} from '../utils/cloudinary.js';
import { clearAuthCookie, setAuthCookie, signToken, toSafeUser } from '../utils/jwt.js';
import { sendWelcomeEmail } from '../utils/mailer.js';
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

const USER_SAFE_COLS =
  'id, name, email, role, avatar_url, phone, city, bio, preferred_position, business_name, profile_completed, is_featured, is_flagged, flag_reason, flagged_at, is_blocked, created_at';

const USER_AUTH_COLS =
  'id, name, email, password_hash, google_id, role, avatar_url, phone, city, bio, preferred_position, business_name, profile_completed, is_featured, is_flagged, flag_reason, flagged_at, is_blocked, created_at';

function isValidAvatarUrl(value: string): boolean {
  if (value === '') return true;
  if (/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(value)) {
    return value.length <= 700_000;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const updateProfileSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Name must be at least 2 characters')
    .max(120, 'Name is too long'),
  phone: z
    .string()
    .trim()
    .min(7, 'Please enter a valid phone number')
    .max(30, 'Phone number is too long')
    .regex(/^[+\d\s()-]+$/, 'Phone number can only include digits, spaces, +, -, and ()'),
  city: z
    .string()
    .trim()
    .min(2, 'Please enter your city or area')
    .max(80, 'City or area is too long'),
  avatar_url: z
    .string()
    .trim()
    .refine(isValidAvatarUrl, {
      message: 'Profile picture must be a valid image link or uploaded JPG/PNG/WebP image (under 500 KB).',
    })
    .nullable()
    .optional(),
  bio: z.string().trim().max(400, 'Bio must be 400 characters or fewer').optional(),
  preferred_position: z.string().trim().max(40, 'Position is too long').nullable().optional(),
  business_name: z.string().trim().max(120, 'Business name is too long').nullable().optional(),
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
       RETURNING ${USER_SAFE_COLS}`,
      [name, email, passwordHash]
    );

    const user = result.rows[0];
    if (!user) {
      res.status(500).json({ error: 'Failed to create user.' });
      return;
    }

    const token = signToken(user);
    setAuthCookie(res, token);

    await sendWelcomeEmail({
      name: user.name,
      email: user.email,
      needsProfileCompletion: !user.profile_completed,
    });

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
      `SELECT ${USER_AUTH_COLS}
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
  const picture =
    typeof payload.picture === 'string' && /^https?:\/\//i.test(payload.picture)
      ? payload.picture
      : null;

  try {
    const byGoogle = await query<UserRow>(
      `SELECT ${USER_AUTH_COLS}
       FROM users
       WHERE google_id = $1`,
      [googleId]
    );

    let user: SafeUser | UserRow | undefined = byGoogle.rows[0];
    let isNewUser = false;

    if (!user) {
      const byEmail = await query<UserRow>(
        `SELECT ${USER_AUTH_COLS}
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
           SET google_id = $1,
               avatar_url = COALESCE(avatar_url, $2)
           WHERE id = $3
           RETURNING ${USER_SAFE_COLS}`,
          [googleId, picture, existing.id]
        );
        user = updated.rows[0];
      } else {
        const inserted = await query<SafeUser>(
          `INSERT INTO users (name, email, password_hash, google_id, role, avatar_url, profile_completed)
           VALUES ($1, $2, NULL, $3, 'player', $4, FALSE)
           RETURNING ${USER_SAFE_COLS}`,
          [name, email, googleId, picture]
        );
        user = inserted.rows[0];
        isNewUser = true;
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

    if (isNewUser) {
      await sendWelcomeEmail({
        name: user.name,
        email: user.email,
        needsProfileCompletion: true,
      });
    }

    res.json({ user: toSafeUser(user), isNewUser });
  } catch (err) {
    next(err);
  }
});

// POST /auth/profile/avatar — upload profile picture to Cloudinary (auto-converted to WebP)
router.post(
  '/profile/avatar',
  verifyToken,
  imageUpload.single('image'),
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    if (!isCloudinaryConfigured()) {
      res.status(503).json({
        error:
          'Cloudinary is not configured yet. Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET in server/.env.',
      });
      return;
    }

    if (!req.file?.buffer) {
      res.status(400).json({ error: 'Please choose an image file to upload.' });
      return;
    }

    try {
      const oldRes = await query<{ avatar_public_id: string | null }>(
        'SELECT avatar_public_id FROM users WHERE id = $1',
        [req.user.id]
      );
      const oldPublicId = oldRes.rows[0]?.avatar_public_id ?? null;

      const uploaded = await uploadImageBufferToWebp(req.file.buffer, {
        folder: 'bookmyturf/avatars',
        isAvatar: true,
      });

      const updatedRes = await query<SafeUser>(
        `UPDATE users
         SET avatar_url = $1,
             avatar_public_id = $2
         WHERE id = $3
         RETURNING ${USER_SAFE_COLS}`,
        [uploaded.url, uploaded.publicId, req.user.id]
      );

      if (oldPublicId && oldPublicId !== uploaded.publicId) {
        await deleteCloudinaryAsset(oldPublicId);
      }

      const updated = updatedRes.rows[0];
      if (!updated) {
        res.status(404).json({ error: 'Account not found.' });
        return;
      }

      res.json({
        user: toSafeUser(updated),
        url: uploaded.url,
      });
    } catch (err) {
      next(err);
    }
  }
);

// PATCH /auth/profile — update signed-in user's own profile (any role)
router.patch('/profile', verifyToken, async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  const parsed = updateProfileSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Please check your profile details.',
      details: formatZodError(parsed.error),
    });
    return;
  }

  const data = parsed.data;
  const avatarValue =
    data.avatar_url === undefined
      ? req.user.avatar_url
      : data.avatar_url === '' || data.avatar_url === null
        ? null
        : data.avatar_url;
  const bioValue = data.bio === undefined ? req.user.bio : data.bio;
  const positionValue =
    data.preferred_position === undefined
      ? req.user.preferred_position
      : data.preferred_position === '' || data.preferred_position === null
        ? null
        : data.preferred_position;
  const businessValue =
    data.business_name === undefined
      ? req.user.business_name
      : data.business_name === '' || data.business_name === null
        ? null
        : data.business_name;

  // Profile counts as complete once required details (name, phone, city) are saved
  const profileCompleted = Boolean(data.name.trim() && data.phone.trim() && data.city.trim());

  try {
    // Clean up old Cloudinary avatar if the user removed or replaced it manually
    if (data.avatar_url !== undefined && avatarValue !== req.user.avatar_url) {
      const oldRes = await query<{ avatar_public_id: string | null }>(
        'SELECT avatar_public_id FROM users WHERE id = $1',
        [req.user.id]
      );
      const oldPublicId = oldRes.rows[0]?.avatar_public_id ?? null;
      if (oldPublicId) {
        await deleteCloudinaryAsset(oldPublicId);
        await query('UPDATE users SET avatar_public_id = NULL WHERE id = $1', [req.user.id]);
      }
    }

    const result = await query<SafeUser>(
      `UPDATE users
       SET name = $1,
           phone = $2,
           city = $3,
           avatar_url = $4,
           bio = $5,
           preferred_position = $6,
           business_name = $7,
           profile_completed = $8
       WHERE id = $9
       RETURNING ${USER_SAFE_COLS}`,
      [
        data.name,
        data.phone,
        data.city,
        avatarValue,
        bioValue,
        positionValue,
        businessValue,
        profileCompleted,
        req.user.id,
      ]
    );

    const updated = result.rows[0];
    if (!updated) {
      res.status(404).json({ error: 'Account not found.' });
      return;
    }

    res.json({
      user: toSafeUser(updated),
      message: 'Your profile has been updated.',
    });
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
