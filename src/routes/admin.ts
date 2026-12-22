import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { query } from '../db/index.js';
import { verifyRole, verifyToken } from '../middleware/auth.js';
import {
  USER_ROLES,
  type AdminStats,
  type PaymentDTO,
  type PaymentRow,
  type Role,
  type SafeUser,
} from '../types/index.js';
import { expirePendingBookings, parsePositiveIntId } from '../utils/bookings.js';
import { toSafeUser } from '../utils/jwt.js';
import { formatZodError } from '../utils/validation.js';

const router = Router();

const updateUserSchema = z
  .object({
    role: z.enum(USER_ROLES).optional(),
    is_blocked: z.boolean().optional(),
  })
  .refine((data) => data.role !== undefined || data.is_blocked !== undefined, {
    message: 'Provide role or is_blocked to update.',
  });

// All admin routes require a logged-in admin
router.use(verifyToken, verifyRole('admin'));

// GET /admin/users?search=&role=
router.get('/users', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
  const rawRole = typeof req.query.role === 'string' ? req.query.role.trim() : '';

  if (rawRole && !(USER_ROLES as readonly string[]).includes(rawRole)) {
    res.status(400).json({ error: 'Invalid role filter.' });
    return;
  }

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (search) {
    const escaped = search.replace(/[\\%_]/g, '\\$&');
    params.push(`%${escaped}%`);
    conditions.push(
      `(name ILIKE $${params.length} ESCAPE '\\' OR email ILIKE $${params.length} ESCAPE '\\')`
    );
  }

  if (rawRole) {
    params.push(rawRole as Role);
    conditions.push(`role = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  try {
    const result = await query<SafeUser>(
      `SELECT id, name, email, role, is_blocked, created_at
       FROM users
       ${whereClause}
       ORDER BY created_at DESC, id DESC`,
      params
    );

    res.json({ users: result.rows.map(toSafeUser) });
  } catch (err) {
    next(err);
  }
});

// PATCH /admin/users/:id — change role or block/unblock user
router.patch('/users/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  const userId = parsePositiveIntId(req.params.id);
  if (!userId) {
    res.status(400).json({ error: 'Invalid user ID.' });
    return;
  }

  const parsed = updateUserSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Validation failed.',
      details: formatZodError(parsed.error),
    });
    return;
  }

  if (userId === req.user.id) {
    if (parsed.data.is_blocked === true) {
      res.status(400).json({ error: 'You cannot block your own admin account.' });
      return;
    }
    if (parsed.data.role && parsed.data.role !== 'admin') {
      res.status(400).json({ error: 'You cannot remove your own admin role.' });
      return;
    }
  }

  const updates: string[] = [];
  const params: unknown[] = [];

  if (parsed.data.role !== undefined) {
    params.push(parsed.data.role);
    updates.push(`role = $${params.length}`);
  }

  if (parsed.data.is_blocked !== undefined) {
    params.push(parsed.data.is_blocked);
    updates.push(`is_blocked = $${params.length}`);
  }

  params.push(userId);

  try {
    const result = await query<SafeUser>(
      `UPDATE users
       SET ${updates.join(', ')}
       WHERE id = $${params.length}
       RETURNING id, name, email, role, is_blocked, created_at`,
      params
    );

    const updatedUser = result.rows[0];
    if (!updatedUser) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }

    res.json({ user: toSafeUser(updatedUser) });
  } catch (err) {
    next(err);
  }
});

// GET /admin/payments
router.get('/payments', async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const result = await query<PaymentRow>(
      `SELECT p.id, p.booking_id, p.player_id, p.tran_id, p.val_id,
              p.amount, p.status, p.created_at,
              u.name AS player_name, u.email AS player_email,
              b.date::text AS booking_date, b.hour AS booking_hour, b.status AS booking_status,
              t.name AS turf_name
       FROM payments p
       JOIN users u ON u.id = p.player_id
       JOIN bookings b ON b.id = p.booking_id
       JOIN turfs t ON t.id = b.turf_id
       ORDER BY p.created_at DESC, p.id DESC`
    );

    const payments: PaymentDTO[] = result.rows.map((row) => ({
      ...row,
      amount: Number(row.amount),
    }));

    res.json({ payments });
  } catch (err) {
    next(err);
  }
});

// GET /admin/stats
router.get('/stats', async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    await expirePendingBookings();

    const usersResult = await query<{
      total_users: number;
      total_players: number;
      total_owners: number;
      blocked_users: number;
    }>(
      `SELECT
         COUNT(*)::int AS total_users,
         COUNT(*) FILTER (WHERE role = 'player')::int AS total_players,
         COUNT(*) FILTER (WHERE role = 'owner')::int AS total_owners,
         COUNT(*) FILTER (WHERE is_blocked = TRUE)::int AS blocked_users
       FROM users`
    );

    const turfsResult = await query<{ total_turfs: number }>(
      `SELECT COUNT(*)::int AS total_turfs FROM turfs`
    );

    const bookingsResult = await query<{
      total_bookings: number;
      active_bookings: number;
      completed_bookings: number;
    }>(
      `SELECT
         COUNT(*)::int AS total_bookings,
         COUNT(*) FILTER (WHERE status IN ('Pending', 'Paid', 'Approved'))::int AS active_bookings,
         COUNT(*) FILTER (WHERE status = 'Completed')::int AS completed_bookings
       FROM bookings`
    );

    const paymentsResult = await query<{
      total_payments: number;
      paid_payments: number;
      total_revenue: string;
    }>(
      `SELECT
         COUNT(*)::int AS total_payments,
         COUNT(*) FILTER (WHERE status = 'Paid')::int AS paid_payments,
         COALESCE(SUM(amount) FILTER (WHERE status = 'Paid'), 0) AS total_revenue
       FROM payments`
    );

    const u = usersResult.rows[0];
    const b = bookingsResult.rows[0];
    const p = paymentsResult.rows[0];

    const stats: AdminStats = {
      totalUsers: u?.total_users ?? 0,
      totalPlayers: u?.total_players ?? 0,
      totalOwners: u?.total_owners ?? 0,
      blockedUsers: u?.blocked_users ?? 0,
      totalTurfs: turfsResult.rows[0]?.total_turfs ?? 0,
      totalBookings: b?.total_bookings ?? 0,
      activeBookings: b?.active_bookings ?? 0,
      completedBookings: b?.completed_bookings ?? 0,
      totalPayments: p?.total_payments ?? 0,
      paidPayments: p?.paid_payments ?? 0,
      totalRevenue: Number(p?.total_revenue ?? 0),
    };

    res.json({ stats });
  } catch (err) {
    next(err);
  }
});

export default router;
