import { env } from '../config/env.js';
import { AUTH_COOKIE_NAME } from '../utils/jwt.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function extractOrigin(urlString) {
  try {
    return new URL(urlString).origin;
  } catch {
    return null;
  }
}

/**
 * CSRF protection via Origin / Referer check.
 * Rejects state-changing requests coming from an unexpected website.
 * (Payment gateway callbacks will bypass this when added in Step 4.)
 */
export function csrfProtection(req, res, next) {
  if (SAFE_METHODS.has(req.method)) {
    return next();
  }

  const originHeader = req.get('Origin');
  if (originHeader) {
    const requestOrigin = extractOrigin(originHeader);
    if (requestOrigin !== env.CLIENT_URL) {
      return res.status(403).json({ error: 'Forbidden: invalid Origin header.' });
    }
    return next();
  }

  const refererHeader = req.get('Referer');
  if (refererHeader) {
    const refererOrigin = extractOrigin(refererHeader);
    if (refererOrigin !== env.CLIENT_URL) {
      return res.status(403).json({ error: 'Forbidden: invalid Referer header.' });
    }
    return next();
  }

  // No Origin or Referer: block if a browser session cookie is attached
  if (req.cookies?.[AUTH_COOKIE_NAME]) {
    return res.status(403).json({ error: 'Forbidden: missing Origin header.' });
  }

  return next();
}
