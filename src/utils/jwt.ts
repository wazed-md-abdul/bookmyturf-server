import jwt, { type SignOptions } from 'jsonwebtoken';
import type { CookieOptions, Response } from 'express';
import { env } from '../config/env.js';
import type { AuthTokenPayload, Role, SafeUser, UserRow } from '../types/index.js';

export const AUTH_COOKIE_NAME = 'token';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export function signToken(user: Pick<UserRow | SafeUser, 'id' | 'role'>): string {
  const payload: { sub: number; role: Role } = {
    sub: user.id,
    role: user.role,
  };
  const options: SignOptions = {
    expiresIn: env.JWT_EXPIRES_IN as SignOptions['expiresIn'],
  };
  return jwt.sign(payload, env.JWT_SECRET, options);
}

export function verifyJwtToken(token: string): AuthTokenPayload {
  const decoded = jwt.verify(token, env.JWT_SECRET);
  if (typeof decoded !== 'object' || decoded === null) {
    throw new Error('Invalid token payload.');
  }
  const sub = Number(decoded.sub);
  const role = decoded.role as Role | undefined;
  if (!Number.isSafeInteger(sub) || sub <= 0 || !role) {
    throw new Error('Invalid token claims.');
  }
  return { sub, role, iat: decoded.iat, exp: decoded.exp };
}

function getBaseCookieOptions(): CookieOptions {
  return {
    httpOnly: true, // Prevents page JavaScript from reading the token (XSS protection)
    secure: env.IS_PRODUCTION, // HTTPS only in production; allows http://localhost in dev
    sameSite: 'lax', // Blocks cookies on most cross-site POST requests
    path: '/',
  };
}

export function setAuthCookie(res: Response, token: string): void {
  res.cookie(AUTH_COOKIE_NAME, token, {
    ...getBaseCookieOptions(),
    maxAge: SEVEN_DAYS_MS,
  });
}

export function clearAuthCookie(res: Response): void {
  res.clearCookie(AUTH_COOKIE_NAME, getBaseCookieOptions());
}

/**
 * Strip sensitive columns (like password_hash and google_id) before returning a user.
 */
export function toSafeUser(user: SafeUser | UserRow): SafeUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    avatar_url: user.avatar_url ?? null,
    phone: user.phone ?? null,
    city: user.city ?? null,
    bio: user.bio ?? '',
    preferred_position: user.preferred_position ?? null,
    business_name: user.business_name ?? null,
    profile_completed: Boolean(user.profile_completed),
    is_featured: Boolean(user.is_featured),
    is_flagged: Boolean(user.is_flagged),
    flag_reason: user.flag_reason ?? null,
    flagged_at: user.flagged_at ?? null,
    is_blocked: user.is_blocked,
    created_at: user.created_at,
  };
}
