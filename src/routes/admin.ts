import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { query } from '../db/index.js';
import { verifyRole, verifyToken } from '../middleware/auth.js';
import {
  USER_ROLES,
  type AdminStats,
  type FeatureRequestDTO,
  type PaymentDTO,
  type PaymentRow,
  type RequestMessageDTO,
  type Role,
  type SafeUser,
  type TurfRow,
} from '../types/index.js';
import { expirePendingBookings, parsePositiveIntId } from '../utils/bookings.js';
import { toSafeUser } from '../utils/jwt.js';
import {
  sendAccountUpdateEmail,
  sendFeatureRequestStatusEmail,
  sendRequestMessageEmail,
} from '../utils/mailer.js';
import { formatZodError } from '../utils/validation.js';

const router = Router();

const USER_ADMIN_COLS =
  'id, name, email, role, avatar_url, phone, city, bio, preferred_position, business_name, profile_completed, is_featured, is_flagged, flag_reason, flagged_at, is_blocked, created_at';

const updateUserSchema = z
  .object({
    role: z.enum(USER_ROLES).optional(),
    is_blocked: z.boolean().optional(),
    is_featured: z.boolean().optional(),
    is_flagged: z.boolean().optional(),
    flag_reason: z.string().trim().max(300, 'Reason is too long').nullable().optional(),
  })
  .refine(
    (data) =>
      data.role !== undefined ||
      data.is_blocked !== undefined ||
      data.is_featured !== undefined ||
      data.is_flagged !== undefined ||
      data.flag_reason !== undefined,
    {
      message: 'Provide at least one field to update.',
    }
  );

const toggleFeaturedSchema = z.object({
  is_featured: z.boolean(),
});

const reviewRequestSchema = z.object({
  status: z.enum(['Approved', 'Rejected']),
  admin_note: z.string().trim().max(400).nullable().optional(),
});

const sendMessageSchema = z.object({
  body: z.string().trim().min(1, 'Reply cannot be empty').max(1000, 'Reply is too long'),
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
      `SELECT ${USER_ADMIN_COLS}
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

// PATCH /admin/users/:id — change role, block/unblock, feature/unfeature owner, or flag/unflag user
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
    if (parsed.data.is_flagged === true) {
      res.status(400).json({ error: 'You cannot flag your own admin account.' });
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

  if (parsed.data.is_featured !== undefined) {
    params.push(parsed.data.is_featured);
    updates.push(`is_featured = $${params.length}`);
  }

  if (parsed.data.is_flagged !== undefined) {
    params.push(parsed.data.is_flagged);
    updates.push(`is_flagged = $${params.length}`);
    if (parsed.data.is_flagged) {
      updates.push(`flagged_at = NOW()`);
      params.push(parsed.data.flag_reason?.trim() || null);
      updates.push(`flag_reason = $${params.length}`);
    } else {
      updates.push(`flagged_at = NULL`);
      updates.push(`flag_reason = NULL`);
    }
  } else if (parsed.data.flag_reason !== undefined) {
    params.push(parsed.data.flag_reason?.trim() || null);
    updates.push(`flag_reason = $${params.length}`);
  }

  params.push(userId);

  try {
    const result = await query<SafeUser>(
      `UPDATE users
       SET ${updates.join(', ')}
       WHERE id = $${params.length}
       RETURNING ${USER_ADMIN_COLS}`,
      params
    );

    const updatedUser = result.rows[0];
    if (!updatedUser) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }

    // Send clear account update email for role, block, flag, or feature changes
    const { role, is_blocked, is_flagged, is_featured, flag_reason } = parsed.data;
    if (is_blocked !== undefined) {
      await sendAccountUpdateEmail({
        userName: updatedUser.name,
        userEmail: updatedUser.email,
        subject: is_blocked ? 'Your BookMyTurf account has been blocked' : 'Your BookMyTurf account is active again',
        title: is_blocked ? 'Account blocked' : 'Account unblocked',
        intro: is_blocked
          ? 'An admin temporarily blocked your account. Please contact support if you believe this was a mistake.'
          : 'Good news — an admin unblocked your account. You can sign in and use BookMyTurf again.',
      });
    } else if (is_flagged !== undefined) {
      await sendAccountUpdateEmail({
        userName: updatedUser.name,
        userEmail: updatedUser.email,
        subject: is_flagged ? 'Important notice about your BookMyTurf account' : 'Flag removed from your BookMyTurf account',
        title: is_flagged ? 'Your account was flagged' : 'Account flag removed',
        intro: is_flagged
          ? 'An admin added a flag to your account. Please review the note below.'
          : 'An admin removed the flag from your account. Thanks for keeping BookMyTurf awesome!',
        note: is_flagged ? (flag_reason?.trim() || null) : null,
      });
    } else if (role !== undefined) {
      await sendAccountUpdateEmail({
        userName: updatedUser.name,
        userEmail: updatedUser.email,
        subject: `Your BookMyTurf role is now ${role}`,
        title: `Account role updated to ${role}`,
        intro: `An admin updated your BookMyTurf account role to ${role}. Sign in to access your dashboard.`,
      });
    } else if (is_featured !== undefined && updatedUser.role === 'owner') {
      await sendAccountUpdateEmail({
        userName: updatedUser.name,
        userEmail: updatedUser.email,
        subject: is_featured ? 'Your owner profile is now featured!' : 'Your owner profile is no longer featured',
        title: is_featured ? 'You are spotlighted on the homepage!' : 'Homepage spotlight updated',
        intro: is_featured
          ? 'An admin featured your owner profile on the BookMyTurf homepage.'
          : 'An admin removed your owner profile from the homepage Featured section.',
        ctaLabel: 'Open BookMyTurf',
        ctaUrl: `${env.CLIENT_URL}/`,
      });
    }

    res.json({ user: toSafeUser(updatedUser) });
  } catch (err) {
    next(err);
  }
});

// GET /admin/turfs — list all turfs so admin can manually pick homepage featured turfs
router.get('/turfs', async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const result = await query<TurfRow>(
      `SELECT t.id, t.owner_id, u.name AS owner_name, t.name, t.area, t.size,
              t.price_per_hour, t.open_hour, t.close_hour, t.description,
              t.image_url, t.is_featured, t.featured_at, t.created_at
       FROM turfs t
       JOIN users u ON u.id = t.owner_id
       ORDER BY t.is_featured DESC, t.featured_at DESC NULLS LAST, t.id DESC`
    );

    res.json({
      turfs: result.rows.map((row) => ({
        ...row,
        price_per_hour: Number(row.price_per_hour),
        is_featured: Boolean(row.is_featured),
        featured_at: row.featured_at ?? null,
      })),
    });
  } catch (err) {
    next(err);
  }
});

// PATCH /admin/turfs/:id/featured — manually feature or unfeature any turf on the homepage
router.patch('/turfs/:id/featured', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const turfId = parsePositiveIntId(req.params.id);
  if (!turfId) {
    res.status(400).json({ error: 'Invalid turf ID.' });
    return;
  }

  const parsed = toggleFeaturedSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Validation failed.',
      details: formatZodError(parsed.error),
    });
    return;
  }

  try {
    const result = await query<TurfRow>(
      `UPDATE turfs
       SET is_featured = $1,
           featured_at = CASE WHEN $1 THEN NOW() ELSE NULL END
       WHERE id = $2
       RETURNING id, owner_id, name, area, size, price_per_hour, open_hour, close_hour,
                 description, image_url, is_featured, featured_at, created_at`,
      [parsed.data.is_featured, turfId]
    );

    const turf = result.rows[0];
    if (!turf) {
      res.status(404).json({ error: 'Turf not found.' });
      return;
    }

    const ownerRes = await query<{ name: string; email: string }>(
      'SELECT name, email FROM users WHERE id = $1',
      [turf.owner_id]
    );
    const owner = ownerRes.rows[0];
    if (owner) {
      await sendAccountUpdateEmail({
        userName: owner.name,
        userEmail: owner.email,
        subject: parsed.data.is_featured
          ? `${turf.name} is now featured on BookMyTurf!`
          : `${turf.name} was removed from Featured`,
        title: parsed.data.is_featured
          ? `${turf.name} is now spotlighted!`
          : 'Homepage featured update',
        intro: parsed.data.is_featured
          ? `An admin added your turf "${turf.name}" to the Featured section on the homepage.`
          : `An admin removed your turf "${turf.name}" from the homepage Featured section.`,
        ctaLabel: 'View Homepage',
        ctaUrl: `${env.CLIENT_URL}/`,
      });
    }

    res.json({
      turf: {
        ...turf,
        price_per_hour: Number(turf.price_per_hour),
        is_featured: Boolean(turf.is_featured),
        featured_at: turf.featured_at ?? null,
      },
    });
  } catch (err) {
    next(err);
  }
});

// GET /admin/feature-requests — review incoming owner feature requests
router.get('/feature-requests', async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const result = await query<FeatureRequestDTO>(
      `SELECT fr.id, fr.owner_id, fr.turf_id, fr.request_type, fr.message,
              fr.status, fr.admin_note, fr.created_at, fr.updated_at,
              u.name AS owner_name, u.email AS owner_email, u.avatar_url AS owner_avatar_url,
              u.is_flagged AS owner_is_flagged, u.is_featured AS owner_is_featured,
              t.name AS turf_name, t.area AS turf_area, t.is_featured AS turf_is_featured,
              (SELECT COUNT(*)::int FROM request_messages rm WHERE rm.request_id = fr.id) AS message_count,
              (SELECT rm.body FROM request_messages rm WHERE rm.request_id = fr.id ORDER BY rm.created_at DESC, rm.id DESC LIMIT 1) AS last_message
       FROM feature_requests fr
       JOIN users u ON u.id = fr.owner_id
       LEFT JOIN turfs t ON t.id = fr.turf_id
       ORDER BY
         CASE fr.status WHEN 'Pending' THEN 0 WHEN 'Approved' THEN 1 ELSE 2 END,
         fr.updated_at DESC, fr.id DESC`
    );

    res.json({ requests: result.rows });
  } catch (err) {
    next(err);
  }
});

// PATCH /admin/feature-requests/:id — approve or reject (auto-features turf/owner on approval)
router.patch('/feature-requests/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const requestId = parsePositiveIntId(req.params.id);
  if (!requestId) {
    res.status(400).json({ error: 'Invalid request ID.' });
    return;
  }

  const parsed = reviewRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Validation failed.',
      details: formatZodError(parsed.error),
    });
    return;
  }

  try {
    const existingRes = await query<{
      id: number;
      owner_id: number;
      turf_id: number | null;
      request_type: 'turf' | 'profile';
      owner_name: string;
      owner_email: string;
      turf_name: string | null;
    }>(
      `SELECT fr.id, fr.owner_id, fr.turf_id, fr.request_type,
              u.name AS owner_name, u.email AS owner_email,
              t.name AS turf_name
       FROM feature_requests fr
       JOIN users u ON u.id = fr.owner_id
       LEFT JOIN turfs t ON t.id = fr.turf_id
       WHERE fr.id = $1`,
      [requestId]
    );
    const fr = existingRes.rows[0];
    if (!fr) {
      res.status(404).json({ error: 'Request not found.' });
      return;
    }

    const updatedRes = await query<FeatureRequestDTO>(
      `UPDATE feature_requests
       SET status = $1,
           admin_note = $2,
           updated_at = NOW()
       WHERE id = $3
       RETURNING id, owner_id, turf_id, request_type, message, status, admin_note, created_at, updated_at`,
      [parsed.data.status, parsed.data.admin_note?.trim() || null, requestId]
    );

    if (parsed.data.status === 'Approved') {
      if (fr.request_type === 'turf' && fr.turf_id) {
        await query(
          `UPDATE turfs SET is_featured = TRUE, featured_at = NOW() WHERE id = $1`,
          [fr.turf_id]
        );
      } else if (fr.request_type === 'profile') {
        await query(
          `UPDATE users SET is_featured = TRUE WHERE id = $1`,
          [fr.owner_id]
        );
      }
    }

    const targetLabel =
      fr.request_type === 'profile'
        ? 'Owner Profile Spotlight'
        : fr.turf_name || 'Turf Listing';

    await sendFeatureRequestStatusEmail({
      requestId: fr.id,
      ownerName: fr.owner_name,
      ownerEmail: fr.owner_email,
      targetLabel,
      status: parsed.data.status,
      adminNote: parsed.data.admin_note?.trim() || null,
    });

    res.json({ request: updatedRes.rows[0] });
  } catch (err) {
    next(err);
  }
});

// GET /admin/feature-requests/:id/messages
router.get('/feature-requests/:id/messages', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const requestId = parsePositiveIntId(req.params.id);
  if (!requestId) {
    res.status(400).json({ error: 'Invalid request ID.' });
    return;
  }

  try {
    const existsRes = await query<{ id: number }>(
      'SELECT id FROM feature_requests WHERE id = $1',
      [requestId]
    );
    if (existsRes.rows.length === 0) {
      res.status(404).json({ error: 'Request not found.' });
      return;
    }

    const messagesRes = await query<RequestMessageDTO>(
      `SELECT rm.id, rm.request_id, rm.sender_id, rm.sender_role,
              u.name AS sender_name, rm.body, rm.created_at
       FROM request_messages rm
       JOIN users u ON u.id = rm.sender_id
       WHERE rm.request_id = $1
       ORDER BY rm.created_at ASC, rm.id ASC`,
      [requestId]
    );

    res.json({ messages: messagesRes.rows });
  } catch (err) {
    next(err);
  }
});

// POST /admin/feature-requests/:id/messages — admin replies to owner
router.post('/feature-requests/:id/messages', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  const requestId = parsePositiveIntId(req.params.id);
  if (!requestId) {
    res.status(400).json({ error: 'Invalid request ID.' });
    return;
  }

  const parsed = sendMessageSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Reply cannot be empty.',
      details: formatZodError(parsed.error),
    });
    return;
  }

  try {
    const existsRes = await query<{
      id: number;
      request_type: 'turf' | 'profile';
      owner_email: string;
      turf_name: string | null;
    }>(
      `SELECT fr.id, fr.request_type, u.email AS owner_email, t.name AS turf_name
       FROM feature_requests fr
       JOIN users u ON u.id = fr.owner_id
       LEFT JOIN turfs t ON t.id = fr.turf_id
       WHERE fr.id = $1`,
      [requestId]
    );
    const fr = existsRes.rows[0];
    if (!fr) {
      res.status(404).json({ error: 'Request not found.' });
      return;
    }

    const inserted = await query<RequestMessageDTO>(
      `INSERT INTO request_messages (request_id, sender_id, sender_role, body)
       VALUES ($1, $2, 'admin', $3)
       RETURNING id, request_id, sender_id, sender_role, body, created_at`,
      [requestId, req.user.id, parsed.data.body]
    );

    await query(
      `UPDATE feature_requests SET updated_at = NOW() WHERE id = $1`,
      [requestId]
    );

    const targetLabel =
      fr.request_type === 'profile'
        ? 'Owner Profile Spotlight'
        : fr.turf_name || 'Turf Listing';

    await sendRequestMessageEmail({
      requestId,
      senderRole: 'admin',
      senderName: req.user.name,
      targetLabel,
      body: parsed.data.body,
      ownerEmail: fr.owner_email,
    });

    res.status(201).json({
      message: {
        ...inserted.rows[0]!,
        sender_name: req.user.name,
      },
    });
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
      flagged_users: number;
    }>(
      `SELECT
         COUNT(*)::int AS total_users,
         COUNT(*) FILTER (WHERE role = 'player')::int AS total_players,
         COUNT(*) FILTER (WHERE role = 'owner')::int AS total_owners,
         COUNT(*) FILTER (WHERE is_blocked = TRUE)::int AS blocked_users,
         COUNT(*) FILTER (WHERE is_flagged = TRUE)::int AS flagged_users
       FROM users`
    );

    const turfsResult = await query<{ total_turfs: number; featured_turfs: number }>(
      `SELECT
         COUNT(*)::int AS total_turfs,
         COUNT(*) FILTER (WHERE is_featured = TRUE)::int AS featured_turfs
       FROM turfs`
    );

    const requestsResult = await query<{ pending_requests: number }>(
      `SELECT COUNT(*)::int AS pending_requests
       FROM feature_requests
       WHERE status = 'Pending'`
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
    const t = turfsResult.rows[0];
    const b = bookingsResult.rows[0];
    const p = paymentsResult.rows[0];

    const stats: AdminStats = {
      totalUsers: u?.total_users ?? 0,
      totalPlayers: u?.total_players ?? 0,
      totalOwners: u?.total_owners ?? 0,
      blockedUsers: u?.blocked_users ?? 0,
      flaggedUsers: u?.flagged_users ?? 0,
      pendingFeatureRequests: requestsResult.rows[0]?.pending_requests ?? 0,
      featuredTurfs: t?.featured_turfs ?? 0,
      totalTurfs: t?.total_turfs ?? 0,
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
