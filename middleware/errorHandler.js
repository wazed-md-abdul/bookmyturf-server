import { env } from '../config/env.js';

export function notFound(req, res) {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.originalUrl}` });
}

export function errorHandler(err, req, res, next) {
  if (res.headersSent) {
    return next(err);
  }

  // Malformed JSON body sent by the client
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON in request body.' });
  }

  // CORS origin rejection
  if (err.message === 'Not allowed by CORS') {
    return res.status(403).json({ error: 'Origin not allowed by CORS policy.' });
  }

  // PostgreSQL error codes
  if (err.code === '23505') {
    return res.status(409).json({ error: 'A record with these details already exists.' });
  }

  if (err.code === '22P02') {
    return res.status(400).json({ error: 'Invalid input format.' });
  }

  if (err.code === '23503') {
    return res.status(400).json({ error: 'Referenced record does not exist.' });
  }

  if (err.code === '23001') {
    return res.status(409).json({ error: 'Cannot delete a record that is still in use.' });
  }

  if (!env.IS_PRODUCTION) {
    console.error('Unhandled error:', err);
  } else {
    console.error('Unhandled error:', err.message);
  }

  const status = err.statusCode || err.status || 500;
  return res.status(status).json({
    error: status >= 500 ? 'Internal server error.' : err.message,
  });
}
