import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { query } from '../db/index.js';
import { verifyRole, verifyToken } from '../middleware/auth.js';
import {
  BOOKING_STATUSES,
  type BookingRow,
  type BookingStatus,
  type FeatureRequestDTO,
  type OwnerStats,
  type RequestMessageDTO,
  type TurfImageDTO,
  type TurfRow,
} from '../types/index.js';
import { expirePendingBookings, formatBookingRow, parsePositiveIntId } from '../utils/bookings.js';
import {
  sendFeatureRequestCreatedEmail,
  sendRequestMessageEmail,
} from '../utils/mailer.js';
import { formatZodError } from '../utils/validation.js';

const router = Router();

const ALLOWED_STATUS_FILTERS = new Set<string>(BOOKING_STATUSES);

const createFeatureRequestSchema = z
  .object({
    request_type: z.enum(['turf', 'profile']).default('turf'),
    turf_id: z.coerce.number().int().positive().nullable().optional(),
    message: z.string().trim().min(5, 'Write a short message (at least 5 characters)').max(1000),
  })
  .refine((data) => (data.request_type === 'turf' ? Boolean(data.turf_id) : true), {
    message: 'Please choose which turf you want featured.',
    path: ['turf_id'],
  });

const sendMessageSchema = z.object({
  body: z.string().trim().min(1, 'Message cannot be empty').max(1000, 'Message is too long'),
});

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
              description, image_url, location_address, latitude, longitude,
              is_featured, featured_at, created_at
       FROM turfs
       WHERE owner_id = $1
       ORDER BY created_at DESC, id DESC`,
      [req.user.id]
    );

    const turfIds = result.rows.map((r) => r.id);
    const imagesByTurf = new Map<number, TurfImageDTO[]>();

    if (turfIds.length > 0) {
      const imgsRes = await query<TurfImageDTO>(
        `SELECT id, turf_id, url, public_id, sort_order, created_at
         FROM turf_images
         WHERE turf_id = ANY($1::int[])
         ORDER BY sort_order ASC, id ASC`,
        [turfIds]
      );
      for (const img of imgsRes.rows) {
        const list = imagesByTurf.get(img.turf_id) ?? [];
        list.push(img);
        imagesByTurf.set(img.turf_id, list);
      }
    }

    res.json({
      turfs: result.rows.map((row) => ({
        ...row,
        price_per_hour: Number(row.price_per_hour),
        location_address: row.location_address ?? null,
        latitude:
          row.latitude === null || row.latitude === undefined
            ? null
            : Number(row.latitude),
        longitude:
          row.longitude === null || row.longitude === undefined
            ? null
            : Number(row.longitude),
        is_featured: Boolean(row.is_featured),
        featured_at: row.featured_at ?? null,
        images: imagesByTurf.get(row.id) ?? [],
      })),
    });
  } catch (err) {
    next(err);
  }
});

// GET /owner/feature-requests — owner's feature requests & message summary
router.get('/feature-requests', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  try {
    const result = await query<FeatureRequestDTO>(
      `SELECT fr.id, fr.owner_id, fr.turf_id, fr.request_type, fr.message,
              fr.status, fr.admin_note, fr.created_at, fr.updated_at,
              t.name AS turf_name, t.area AS turf_area, t.is_featured AS turf_is_featured,
              (SELECT COUNT(*)::int FROM request_messages rm WHERE rm.request_id = fr.id) AS message_count,
              (SELECT rm.body FROM request_messages rm WHERE rm.request_id = fr.id ORDER BY rm.created_at DESC, rm.id DESC LIMIT 1) AS last_message
       FROM feature_requests fr
       LEFT JOIN turfs t ON t.id = fr.turf_id
       WHERE fr.owner_id = $1
       ORDER BY fr.updated_at DESC, fr.id DESC`,
      [req.user.id]
    );

    res.json({ requests: result.rows });
  } catch (err) {
    next(err);
  }
});

// POST /owner/feature-requests — request admin to feature a turf or owner profile
router.post('/feature-requests', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  const parsed = createFeatureRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Please check your request details.',
      details: formatZodError(parsed.error),
    });
    return;
  }

  const { request_type, message } = parsed.data;
  const turfId = request_type === 'turf' ? (parsed.data.turf_id ?? null) : null;

  try {
    let targetLabel = 'Owner Profile Spotlight';
    if (request_type === 'turf' && turfId) {
      const turfRes = await query<{ id: number; owner_id: number; name: string }>(
        'SELECT id, owner_id, name FROM turfs WHERE id = $1',
        [turfId]
      );
      const turf = turfRes.rows[0];
      if (!turf) {
        res.status(404).json({ error: 'Turf not found.' });
        return;
      }
      if (turf.owner_id !== req.user.id) {
        res.status(403).json({ error: 'You can only request featuring for your own turfs.' });
        return;
      }
      targetLabel = turf.name;
    }

    // Avoid duplicate pending requests for the exact same turf or profile
    const dupRes = await query<{ id: number }>(
      request_type === 'turf'
        ? `SELECT id FROM feature_requests WHERE owner_id = $1 AND request_type = 'turf' AND turf_id = $2 AND status = 'Pending'`
        : `SELECT id FROM feature_requests WHERE owner_id = $1 AND request_type = 'profile' AND status = 'Pending'`,
      request_type === 'turf' ? [req.user.id, turfId] : [req.user.id]
    );
    if (dupRes.rows.length > 0) {
      res.status(409).json({
        error: 'You already have a pending request for this. Open Messages to follow up with the admin.',
      });
      return;
    }

    const inserted = await query<FeatureRequestDTO>(
      `INSERT INTO feature_requests (owner_id, turf_id, request_type, message, status)
       VALUES ($1, $2, $3, $4, 'Pending')
       RETURNING id, owner_id, turf_id, request_type, message, status, admin_note, created_at, updated_at`,
      [req.user.id, turfId, request_type, message]
    );

    const requestRow = inserted.rows[0];
    if (!requestRow) {
      res.status(500).json({ error: 'Could not create request.' });
      return;
    }

    // Seed the conversation thread with the owner's opening message
    await query(
      `INSERT INTO request_messages (request_id, sender_id, sender_role, body)
       VALUES ($1, $2, 'owner', $3)`,
      [requestRow.id, req.user.id, message]
    );

    await sendFeatureRequestCreatedEmail({
      requestId: requestRow.id,
      ownerName: req.user.name,
      ownerEmail: req.user.email,
      requestType: request_type,
      targetLabel,
      message,
    });

    res.status(201).json({ request: requestRow });
  } catch (err) {
    next(err);
  }
});

// GET /owner/feature-requests/:id/messages
router.get('/feature-requests/:id/messages', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  const requestId = parsePositiveIntId(req.params.id);
  if (!requestId) {
    res.status(400).json({ error: 'Invalid request ID.' });
    return;
  }

  try {
    const ownerCheck = await query<{ owner_id: number }>(
      'SELECT owner_id FROM feature_requests WHERE id = $1',
      [requestId]
    );
    const fr = ownerCheck.rows[0];
    if (!fr) {
      res.status(404).json({ error: 'Request not found.' });
      return;
    }
    if (fr.owner_id !== req.user.id) {
      res.status(403).json({ error: 'Forbidden.' });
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

// POST /owner/feature-requests/:id/messages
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
      error: 'Message cannot be empty.',
      details: formatZodError(parsed.error),
    });
    return;
  }

  try {
    const ownerCheck = await query<{
      owner_id: number;
      request_type: 'turf' | 'profile';
      turf_name: string | null;
    }>(
      `SELECT fr.owner_id, fr.request_type, t.name AS turf_name
       FROM feature_requests fr
       LEFT JOIN turfs t ON t.id = fr.turf_id
       WHERE fr.id = $1`,
      [requestId]
    );
    const fr = ownerCheck.rows[0];
    if (!fr) {
      res.status(404).json({ error: 'Request not found.' });
      return;
    }
    if (fr.owner_id !== req.user.id) {
      res.status(403).json({ error: 'Forbidden.' });
      return;
    }

    const inserted = await query<RequestMessageDTO>(
      `INSERT INTO request_messages (request_id, sender_id, sender_role, body)
       VALUES ($1, $2, 'owner', $3)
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
      senderRole: 'owner',
      senderName: req.user.name,
      targetLabel,
      body: parsed.data.body,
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

// DELETE /owner/feature-requests/:id — cancel a pending request
router.delete('/feature-requests/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  const requestId = parsePositiveIntId(req.params.id);
  if (!requestId) {
    res.status(400).json({ error: 'Invalid request ID.' });
    return;
  }

  try {
    const result = await query<{ owner_id: number; status: string }>(
      'SELECT owner_id, status FROM feature_requests WHERE id = $1',
      [requestId]
    );
    const fr = result.rows[0];
    if (!fr) {
      res.status(404).json({ error: 'Request not found.' });
      return;
    }
    if (fr.owner_id !== req.user.id) {
      res.status(403).json({ error: 'Forbidden.' });
      return;
    }
    if (fr.status !== 'Pending') {
      res.status(409).json({ error: 'Only pending requests can be cancelled.' });
      return;
    }

    await query('DELETE FROM feature_requests WHERE id = $1', [requestId]);
    res.json({ message: 'Request cancelled.' });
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
