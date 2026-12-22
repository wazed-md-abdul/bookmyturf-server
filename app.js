import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { env } from './config/env.js';
import { query } from './db/index.js';
import { csrfProtection } from './middleware/csrf.js';
import { errorHandler, notFound } from './middleware/errorHandler.js';
import authRoutes from './routes/auth.js';

const app = express();

// Trust the first proxy (Next.js rewrite / hosting load balancer) in production
app.set('trust proxy', 1);

// Allow requests only from the configured client URL, with cookies enabled
app.use(
  cors({
    origin(origin, callback) {
      // Allow requests with no Origin header (e.g. curl, server-to-server health checks)
      if (!origin || origin === env.CLIENT_URL) {
        return callback(null, true);
      }
      return callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
  })
);

app.use(express.json({ limit: '100kb' }));
app.use(cookieParser());
app.use(csrfProtection);

// Simple health check that also verifies PostgreSQL is reachable
app.get('/health', async (req, res, next) => {
  try {
    await query('SELECT 1');
    return res.json({ status: 'ok', database: 'connected' });
  } catch (err) {
    return next(err);
  }
});

app.use('/auth', authRoutes);

app.use(notFound);
app.use(errorHandler);

export default app;
