import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env.js';
import type { PgError } from '../types/index.js';

export function isPgErrorWithCode(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as PgError).code === code
  );
}

export function notFound(req: Request, res: Response): void {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.originalUrl}` });
}

export function errorHandler(
  err: PgError,
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  if (res.headersSent) {
    next(err);
    return;
  }

  // Malformed JSON body sent by the client
  if (err.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'Invalid JSON in request body.' });
    return;
  }

  // CORS origin rejection
  if (err.message === 'Not allowed by CORS') {
    res.status(403).json({ error: 'Origin not allowed by CORS policy.' });
    return;
  }

  // Multer upload errors (file size, too many files, unsupported type)
  if (err.name === 'MulterError') {
    const msg =
      err.code === 'LIMIT_FILE_SIZE'
        ? 'Each image must be 10 MB or smaller.'
        : err.code === 'LIMIT_FILE_COUNT'
          ? 'You can upload up to 10 images at a time.'
          : err.message;
    res.status(400).json({ error: msg });
    return;
  }

  if (err.message === 'Only image files (JPG, PNG, WebP, GIF, AVIF) are allowed.') {
    res.status(400).json({ error: err.message });
    return;
  }

  // PostgreSQL error codes
  if (err.code === '23505') {
    res.status(409).json({ error: 'A record with these details already exists.' });
    return;
  }

  if (err.code === '22P02') {
    res.status(400).json({ error: 'Invalid input format.' });
    return;
  }

  if (err.code === '23503') {
    res.status(400).json({ error: 'Referenced record does not exist.' });
    return;
  }

  if (err.code === '23001') {
    res.status(409).json({ error: 'Cannot delete a record that is still in use.' });
    return;
  }

  if (!env.IS_PRODUCTION) {
    console.error('Unhandled error:', err);
  } else {
    console.error('Unhandled error:', err.message);
  }

  const status = err.statusCode ?? err.status ?? 500;
  res.status(status).json({
    error: status >= 500 ? 'Internal server error.' : err.message,
  });
}
