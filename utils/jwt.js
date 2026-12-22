import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';

export const AUTH_COOKIE_NAME = 'token';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export function signToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      role: user.role,
    },
    env.JWT_SECRET,
    { expiresIn: env.JWT_EXPIRES_IN }
  );
}

function getBaseCookieOptions() {
  return {
    httpOnly: true, // Prevents page JavaScript from reading the token (XSS protection)
    secure: env.IS_PRODUCTION, // HTTPS only in production; allows http://localhost in dev
    sameSite: 'lax', // Blocks cookies on most cross-site POST requests
    path: '/',
  };
}

export function setAuthCookie(res, token) {
  res.cookie(AUTH_COOKIE_NAME, token, {
    ...getBaseCookieOptions(),
    maxAge: SEVEN_DAYS_MS,
  });
}

export function clearAuthCookie(res) {
  res.clearCookie(AUTH_COOKIE_NAME, getBaseCookieOptions());
}

/**
 * Strip sensitive columns (like password_hash) before sending a user to the client.
 */
export function toSafeUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    is_blocked: user.is_blocked,
    created_at: user.created_at,
  };
}
