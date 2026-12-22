import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env.js';
import { AUTH_COOKIE_NAME } from '../utils/jwt.js';

const SAFE_METHODS = new Set<string>(['GET', 'HEAD', 'OPTIONS']);

// External payment gateway callbacks cannot send our site's Origin header.
// They are verified server-to-server with SSLCommerz's validation API instead.
const CSRF_EXEMPT_PATHS = new Set<string>([
  '/payments/success',
  '/payments/fail',
  '/payments/ipn',
]);

function extractOrigin(urlString: string): string | null {
  try {
    return new URL(urlString).origin;
  } catch {
    return null;
  }
}

/**
 * CSRF protection via Origin / Referer check.
 * Rejects state-changing requests coming from an unexpected website.
 */
export function csrfProtection(req: Request, res: Response, next: NextFunction): void {
  if (SAFE_METHODS.has(req.method) || CSRF_EXEMPT_PATHS.has(req.path)) {
    next();
    return;
  }

  const originHeader = req.get('Origin');
  if (originHeader) {
    const requestOrigin = extractOrigin(originHeader);
    if (requestOrigin !== env.CLIENT_URL) {
      res.status(403).json({ error: 'Forbidden: invalid Origin header.' });
      return;
    }
    next();
    return;
  }

  const refererHeader = req.get('Referer');
  if (refererHeader) {
    const refererOrigin = extractOrigin(refererHeader);
    if (refererOrigin !== env.CLIENT_URL) {
      res.status(403).json({ error: 'Forbidden: invalid Referer header.' });
      return;
    }
    next();
    return;
  }

  // No Origin or Referer: block if a browser session cookie is attached
  if (req.cookies?.[AUTH_COOKIE_NAME]) {
    res.status(403).json({ error: 'Forbidden: missing Origin header.' });
    return;
  }

  next();
}
