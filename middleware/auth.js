import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { query } from '../db/index.js';
import { AUTH_COOKIE_NAME } from '../utils/jwt.js';

/**
 * Verify the JWT stored in the httpOnly cookie.
 * Always re-checks the user in PostgreSQL so blocks and role changes apply immediately.
 */
export async function verifyToken(req, res, next) {
  const token = req.cookies?.[AUTH_COOKIE_NAME];

  if (!token) {
    return res.status(401).json({ error: 'Authentication required.' });
  }

  let payload;
  try {
    payload = jwt.verify(token, env.JWT_SECRET);
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token.' });
  }

  try {
    const result = await query(
      `SELECT id, name, email, role, is_blocked, created_at
       FROM users
       WHERE id = $1`,
      [payload.sub]
    );

    const user = result.rows[0];

    if (!user) {
      return res.status(401).json({ error: 'User no longer exists.' });
    }

    if (user.is_blocked) {
      return res.status(403).json({ error: 'Your account has been blocked.' });
    }

    req.user = user;
    return next();
  } catch (err) {
    return next(err);
  }
}

/**
 * Allow access only to users with one of the listed roles.
 * Must be placed after verifyToken. Example: verifyRole('owner') or verifyRole('admin').
 */
export function verifyRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required.' });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Forbidden: insufficient permissions.' });
    }

    return next();
  };
}
