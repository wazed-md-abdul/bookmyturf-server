import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { query } from '../db/index.js';
import type { Role, SafeUser } from '../types/index.js';
import { AUTH_COOKIE_NAME, verifyJwtToken } from '../utils/jwt.js';

/**
 * Verify the JWT stored in the httpOnly cookie.
 * Always re-checks the user in PostgreSQL so blocks and role changes apply immediately.
 */
export async function verifyToken(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const token: unknown = req.cookies?.[AUTH_COOKIE_NAME];

  if (typeof token !== 'string' || !token) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  let payload;
  try {
    payload = verifyJwtToken(token);
  } catch {
    res.status(401).json({ error: 'Invalid or expired token.' });
    return;
  }

  try {
    const result = await query<SafeUser>(
      `SELECT id, name, email, role, avatar_url, phone, city, bio,
              preferred_position, business_name, profile_completed,
              is_featured, is_flagged, flag_reason, flagged_at,
              is_blocked, created_at
       FROM users
       WHERE id = $1`,
      [payload.sub]
    );

    const user = result.rows[0];

    if (!user) {
      res.status(401).json({ error: 'User no longer exists.' });
      return;
    }

    if (user.is_blocked) {
      res.status(403).json({ error: 'Your account has been blocked.' });
      return;
    }

    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Allow access only to users with one of the listed roles.
 * Must be placed after verifyToken. Example: verifyRole('owner') or verifyRole('admin').
 */
export function verifyRole(...allowedRoles: Role[]): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      res.status(403).json({ error: 'Forbidden: insufficient permissions.' });
      return;
    }

    next();
  };
}
