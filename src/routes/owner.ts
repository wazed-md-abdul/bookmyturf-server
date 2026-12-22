import { Router, type NextFunction, type Request, type Response } from 'express';
import { query } from '../db/index.js';
import { verifyRole, verifyToken } from '../middleware/auth.js';
import {
  BOOKING_STATUSES,
  type BookingRow,
  type BookingStatus,
  type OwnerStats,
  type TurfRow,
} from '../types/index.js';
import { expirePendingBookings, formatBookingRow } from '../utils/bookings.js';

const router = Router();

const ALLOWED_STATUS_FILTERS = new Set<string>(BOOKING_STATUSES);

// All owner routes require a logged-in owner
router.use(verifyToken, verifyRole('owner'));

// GET /owner/bookings?status=
router.get('/bookings', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  const rawStatus =
    typeof req.query.status === 'string' && req.query.status.trim() !== ''
      ? req.query.status.trim()
      : null;

  if (rawStatus && !ALLOWED_STATUS_FILTERS.has(rawStatus)) {
    res.status(400).json({ error: 'Invalid status filter.' });
    return;
  }

  try {
    await expirePendingBookings();

    const params: unknown[] = [req.user.id];
    let statusClause = '';
    if (rawStatus) {
      params.push(rawStatus as BookingStatus);
      statusClause = `AND b.status = $${params.length}`;
    }

    const result = await query<BookingRow>(
      `SELECT b.id, b.turf_id, b.player_id, b.date::text AS date, b.hour,
              b.amount, b.status, b.created_at,
              t.name AS turf_name, t.area AS turf_area, t.size AS turf_size,
              u.name AS player_name, u.email AS player_email,
              p.status AS payment_status, p.tran_id AS payment_tran_id
       FROM bookings b
       JOIN turfs t ON t.id = b.turf_id
       JOIN users u ON u.id = b.player_id
       LEFT JOIN LATERAL (
         SELECT status, tran_id
         FROM payments
         WHERE booking_id = b.id
         ORDER BY created_at DESC, id DESC
         LIMIT 1
       ) p ON TRUE
       WHERE t.owner_id = $1
         ${statusClause}
       ORDER BY b.date DESC, b.hour DESC, b.id DESC`,
      params
    );

    res.json({
      bookings: result.rows.map(formatBookingRow),
    });
  } catch (err) {
    next(err);
  }
});

// GET /owner/turfs — owner's own turfs for management
router.get('/turfs', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  try {
    const result = await query<TurfRow>(
      `SELECT id, owner_id, name, area, size, price_per_hour, open_hour, close_hour,
              description, image_url, created_at
       FROM turfs
       WHERE owner_id = $1
       ORDER BY created_at DESC, id DESC`,
      [req.user.id]
    );

    res.json({
      turfs: result.rows.map((row) => ({
        ...row,
        price_per_hour: Number(row.price_per_hour),
      })),
    });
  } catch (err) {
    next(err);
  }
});

// GET /owner/stats
router.get('/stats', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  try {
    await expirePendingBookings();

    const turfCountResult = await query<{ total_turfs: number }>(
      `SELECT COUNT(*)::int AS total_turfs
       FROM turfs
       WHERE owner_id = $1`,
      [req.user.id]
    );

    const bookingStatsResult = await query<{
      total_bookings: number;
      pending_approvals: number;
      approved_bookings: number;
      completed_bookings: number;
      cancelled_bookings: number;
      revenue: string;
    }>(
      `SELECT
         COUNT(*)::int AS total_bookings,
         COUNT(*) FILTER (WHERE b.status = 'Paid')::int AS pending_approvals,
         COUNT(*) FILTER (WHERE b.status = 'Approved')::int AS approved_bookings,
         COUNT(*) FILTER (WHERE b.status = 'Completed')::int AS completed_bookings,
         COUNT(*) FILTER (WHERE b.status = 'Cancelled')::int AS cancelled_bookings,
         COALESCE(SUM(b.amount) FILTER (WHERE b.status IN ('Paid', 'Approved', 'Completed')), 0) AS revenue
       FROM bookings b
       JOIN turfs t ON t.id = b.turf_id
       WHERE t.owner_id = $1`,
      [req.user.id]
    );

    const statsRow = bookingStatsResult.rows[0];
    const stats: OwnerStats = {
      totalTurfs: turfCountResult.rows[0]?.total_turfs ?? 0,
      totalBookings: statsRow?.total_bookings ?? 0,
      pendingApprovals: statsRow?.pending_approvals ?? 0,
      approvedBookings: statsRow?.approved_bookings ?? 0,
      completedBookings: statsRow?.completed_bookings ?? 0,
      cancelledBookings: statsRow?.cancelled_bookings ?? 0,
      revenue: Number(statsRow?.revenue ?? 0),
    };

    res.json({ stats });
  } catch (err) {
    next(err);
  }
});

export default router;
