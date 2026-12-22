import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db/index.js';
import { verifyRole, verifyToken } from '../middleware/auth.js';
import { expirePendingBookings, parsePositiveIntId } from '../utils/bookings.js';
import { toSafeUser } from '../utils/jwt.js';

const router = Router();

const updateUserSchema = z
  .object({
    role: z.enum(['player', 'owner', 'admin']).optional(),
    is_blocked: z.boolean().optional(),
  })
  .refine((data) => data.role !== undefined || data.is_blocked !== undefined, {
    message: 'Provide role or is_blocked to update.',
  });

// All admin routes require a logged-in admin
router.use(verifyToken, verifyRole('admin'));

// GET /admin/users?search=&role=
router.get('/users', async (req, res, next) => {
  const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
  const role = typeof req.query.role === 'string' ? req.query.role.trim() : '';

  if (role && !['player', 'owner', 'admin'].includes(role)) {
    return res.status(400).json({ error: 'Invalid role filter.' });
  }

  const conditions = [];
  const params = [];

  if (search) {
    const escaped = search.replace(/[\\%_]/g, '\\$&');
    params.push(`%${escaped}%`);
    conditions.push(`(name ILIKE $${params.length} ESCAPE '\\' OR email ILIKE $${params.length} ESCAPE '\\')`);
  }

  if (role) {
    params.push(role);
    conditions.push(`role = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  try {
    const result = await query(
      `SELECT id, name, email, role, is_blocked, created_at
       FROM users
       ${whereClause}
       ORDER BY created_at DESC, id DESC`,
      params
    );

    return res.json({ users: result.rows.map(toSafeUser) });
  } catch (err) {
    return next(err);
  }
});

// PATCH /admin/users/:id — change role or block/unblock user
router.patch('/users/:id', async (req, res, next) => {
  const userId = parsePositiveIntId(req.params.id);
  if (!userId) {
    return res.status(400).json({ error: 'Invalid user ID.' });
  }

  const parsed = updateUserSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Validation failed.',
      details: parsed.error.issues.map((i) => ({
        field: i.path.join('.'),
        message: i.message,
      })),
    });
  }

  if (userId === req.user.id) {
    if (parsed.data.is_blocked === true) {
      return res.status(400).json({ error: 'You cannot block your own admin account.' });
    }
    if (parsed.data.role && parsed.data.role !== 'admin') {
      return res.status(400).json({ error: 'You cannot remove your own admin role.' });
    }
  }

  const updates = [];
  const params = [];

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
    const result = await query(
      `UPDATE users
       SET ${updates.join(', ')}
       WHERE id = $${params.length}
       RETURNING id, name, email, role, is_blocked, created_at`,
      params
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found.' });
    }

    return res.json({ user: toSafeUser(result.rows[0]) });
  } catch (err) {
    return next(err);
  }
});

// GET /admin/payments
router.get('/payments', async (req, res, next) => {
  try {
    const result = await query(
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

    return res.json({
      payments: result.rows.map((row) => ({
        ...row,
        amount: Number(row.amount),
      })),
    });
  } catch (err) {
    return next(err);
  }
});

// GET /admin/stats
router.get('/stats', async (req, res, next) => {
  try {
    await expirePendingBookings();

    const usersResult = await query(
      `SELECT
         COUNT(*)::int AS total_users,
         COUNT(*) FILTER (WHERE role = 'player')::int AS total_players,
         COUNT(*) FILTER (WHERE role = 'owner')::int AS total_owners,
         COUNT(*) FILTER (WHERE is_blocked = TRUE)::int AS blocked_users
       FROM users`
    );

    const turfsResult = await query(`SELECT COUNT(*)::int AS total_turfs FROM turfs`);

    const bookingsResult = await query(
      `SELECT
         COUNT(*)::int AS total_bookings,
         COUNT(*) FILTER (WHERE status IN ('Pending', 'Paid', 'Approved'))::int AS active_bookings,
         COUNT(*) FILTER (WHERE status = 'Completed')::int AS completed_bookings
       FROM bookings`
    );

    const paymentsResult = await query(
      `SELECT
         COUNT(*)::int AS total_payments,
         COUNT(*) FILTER (WHERE status = 'Paid')::int AS paid_payments,
         COALESCE(SUM(amount) FILTER (WHERE status = 'Paid'), 0) AS total_revenue
       FROM payments`
    );

    const u = usersResult.rows[0];
    const b = bookingsResult.rows[0];
    const p = paymentsResult.rows[0];

    return res.json({
      stats: {
        totalUsers: u.total_users,
        totalPlayers: u.total_players,
        totalOwners: u.total_owners,
        blockedUsers: u.blocked_users,
        totalTurfs: turfsResult.rows[0].total_turfs,
        totalBookings: b.total_bookings,
        activeBookings: b.active_bookings,
        completedBookings: b.completed_bookings,
        totalPayments: p.total_payments,
        paidPayments: p.paid_payments,
        totalRevenue: Number(p.total_revenue),
      },
    });
  } catch (err) {
    return next(err);
  }
});

export default router;
