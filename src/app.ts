import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { env } from './config/env.js';
import { query } from './db/index.js';
import { csrfProtection } from './middleware/csrf.js';
import { errorHandler, notFound } from './middleware/errorHandler.js';
import authRoutes from './routes/auth.js';
import turfRoutes from './routes/turfs.js';
import bookingRoutes from './routes/bookings.js';
import ownerRoutes from './routes/owner.js';
import adminRoutes from './routes/admin.js';
import paymentRoutes from './routes/payments.js';

const app = express();

// Trust the first proxy (Next.js rewrite / hosting load balancer) in production
app.set('trust proxy', 1);

// Allow requests only from the configured client URL, with cookies enabled
app.use(
  cors({
    origin(origin, callback) {
      // Allow requests with no Origin header (e.g. curl, server-to-server health checks)
      if (!origin || origin === env.CLIENT_URL) {
        callback(null, true);
        return;
      }
      callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
  })
);

// Stripe webhook needs the unparsed raw body to verify the signature header
app.use('/payments/ipn', express.raw({ type: 'application/json' }));
// Profile route allows up to 1mb so resized avatar uploads fit safely
app.use('/auth/profile', express.json({ limit: '1mb' }));
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(csrfProtection);

// Simple health check that also verifies PostgreSQL is reachable
app.get('/health', async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    await query('SELECT 1');
    res.json({ status: 'ok', database: 'connected' });
  } catch (err) {
    next(err);
  }
});

app.use('/auth', authRoutes);
app.use('/turfs', turfRoutes);
app.use('/bookings', bookingRoutes);
app.use('/owner', ownerRoutes);
app.use('/admin', adminRoutes);
app.use('/payments', paymentRoutes);

app.use(notFound);
app.use(errorHandler);

export default app;
