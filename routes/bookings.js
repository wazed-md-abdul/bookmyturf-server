import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db/index.js';
import { verifyToken } from '../middleware/auth.js';
import {
  expirePendingBookings,
  formatBookingRow,
  isValidCalendarDate,
  parsePositiveIntId,
} from '../utils/bookings.js';

const router = Router();

const createBookingSchema = z.object({
  turf_id: z.coerce.number().int().positive('turf_id must be a positive integer'),
  date: z.string().trim().refine(isValidCalendarDate, {
    message: 'date must be a valid calendar date in YYYY-MM-DD format',
  }),
  hour: z.coerce.number().int().min(0).max(23),
});

const updateBookingStatusSchema = z.object({
  status: z.enum(['Pending', 'Paid', 'Approved', 'Completed', 'Cancelled']),
});

function formatZodError(error) {
  return error.issues.map((issue) => ({
    field: issue.path.join('.'),
    message: issue.message,
  }));
}

// POST /bookings — player reserves a slot (starts as Pending for 10 minutes)
router.post('/', verifyToken, async (req, res, next) => {
  const parsed = createBookingSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Validation failed.',
      details: formatZodError(parsed.error),
    });
  }

  const { turf_id, date, hour } = parsed.data;

  try {
    // Release any expired unpaid Pending holds before inserting
    await expirePendingBookings();

    const turfResult = await query(
      `SELECT id, name, area, price_per_hour, open_hour, close_hour
       FROM turfs
       WHERE id = $1`,
      [turf_id]
    );

    const turf = turfResult.rows[0];
    if (!turf) {
      return res.status(404).json({ error: 'Turf not found.' });
    }

    if (hour < turf.open_hour || hour >= turf.close_hour) {
      return res.status(400).json({
        error: `Selected hour is outside opening hours (${turf.open_hour}:00 - ${turf.close_hour}:00).`,
      });
    }

    // Price is always calculated on the server from the turf record
    const amount = Number(turf.price_per_hour);

    const insertResult = await query(
      `INSERT INTO bookings (turf_id, player_id, date, hour, amount, status)
       VALUES ($1, $2, $3, $4, $5, 'Pending')
       RETURNING id, turf_id, player_id, date::text AS date, hour, amount, status, created_at`,
      [turf_id, req.user.id, date, hour, amount]
    );

    return res.status(201).json({
      booking: {
        ...formatBookingRow(insertResult.rows[0]),
        turf_name: turf.name,
        turf_area: turf.area,
      },
    });
  } catch (err) {
    // Partial unique index one_active_booking prevents double booking
    if (err.code === '23505') {
      return res.status(409).json({
        error: 'This slot is already booked. Please choose another time.',
      });
    }
    return next(err);
  }
});

// GET /bookings/mine — player's own bookings
router.get('/mine', verifyToken, async (req, res, next) => {
  try {
    await expirePendingBookings();

    const result = await query(
      `SELECT b.id, b.turf_id, b.player_id, b.date::text AS date, b.hour,
              b.amount, b.status, b.created_at,
              t.name AS turf_name, t.area AS turf_area, t.size AS turf_size,
              t.image_url AS turf_image_url,
              p.status AS payment_status, p.tran_id AS payment_tran_id
       FROM bookings b
       JOIN turfs t ON t.id = b.turf_id
       LEFT JOIN LATERAL (
         SELECT status, tran_id
         FROM payments
         WHERE booking_id = b.id
         ORDER BY created_at DESC, id DESC
         LIMIT 1
       ) p ON TRUE
       WHERE b.player_id = $1
       ORDER BY b.created_at DESC, b.id DESC`,
      [req.user.id]
    );

    return res.json({
      bookings: result.rows.map(formatBookingRow),
    });
  } catch (err) {
    return next(err);
  }
});

// PATCH /bookings/:id — status transitions with strict role & ownership checks
router.patch('/:id', verifyToken, async (req, res, next) => {
  const bookingId = parsePositiveIntId(req.params.id);
  if (!bookingId) {
    return res.status(400).json({ error: 'Invalid booking ID.' });
  }

  const parsed = updateBookingStatusSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Validation failed.',
      details: formatZodError(parsed.error),
    });
  }

  const nextStatus = parsed.data.status;

  if (nextStatus === 'Paid') {
    return res.status(403).json({
      error: 'Only the server can mark a booking as Paid after verifying payment.',
    });
  }

  if (nextStatus === 'Pending') {
    return res.status(400).json({
      error: 'Cannot move a booking back to Pending.',
    });
  }

  try {
    await expirePendingBookings();

    const result = await query(
      `SELECT b.id, b.turf_id, b.player_id, b.status, t.owner_id
       FROM bookings b
       JOIN turfs t ON t.id = b.turf_id
       WHERE b.id = $1`,
      [bookingId]
    );

    const booking = result.rows[0];
    if (!booking) {
      return res.status(404).json({ error: 'Booking not found.' });
    }

    if (nextStatus === 'Approved') {
      if (booking.owner_id !== req.user.id) {
        return res.status(403).json({
          error: 'Forbidden: only the turf owner can approve this booking.',
        });
      }
      if (booking.status !== 'Paid') {
        return res.status(409).json({
          error: 'Only Paid bookings can be approved.',
        });
      }
    }

    if (nextStatus === 'Completed') {
      if (booking.owner_id !== req.user.id) {
        return res.status(403).json({
          error: 'Forbidden: only the turf owner can complete this booking.',
        });
      }
      if (booking.status !== 'Approved') {
        return res.status(409).json({
          error: 'Only Approved bookings can be marked as completed.',
        });
      }
    }

    if (nextStatus === 'Cancelled') {
      if (booking.player_id !== req.user.id) {
        return res.status(403).json({
          error: 'Forbidden: players can only cancel their own bookings.',
        });
      }
      if (!['Pending', 'Paid', 'Approved'].includes(booking.status)) {
        return res.status(409).json({
          error: `Cannot cancel a booking with status "${booking.status}".`,
        });
      }
    }

    const updated = await query(
      `UPDATE bookings
       SET status = $1
       WHERE id = $2
       RETURNING id, turf_id, player_id, date::text AS date, hour, amount, status, created_at`,
      [nextStatus, bookingId]
    );

    return res.json({ booking: formatBookingRow(updated.rows[0]) });
  } catch (err) {
    return next(err);
  }
});

// DELETE /bookings/:id — cancels player's own booking (keeps record for payment history)
router.delete('/:id', verifyToken, async (req, res, next) => {
  const bookingId = parsePositiveIntId(req.params.id);
  if (!bookingId) {
    return res.status(400).json({ error: 'Invalid booking ID.' });
  }

  try {
    await expirePendingBookings();

    const result = await query(
      `SELECT id, player_id, status
       FROM bookings
       WHERE id = $1`,
      [bookingId]
    );

    const booking = result.rows[0];
    if (!booking) {
      return res.status(404).json({ error: 'Booking not found.' });
    }

    if (booking.player_id !== req.user.id) {
      return res.status(403).json({
        error: 'Forbidden: you can only cancel your own bookings.',
      });
    }

    if (!['Pending', 'Paid', 'Approved'].includes(booking.status)) {
      return res.status(409).json({
        error: `Cannot cancel a booking with status "${booking.status}".`,
      });
    }

    const updated = await query(
      `UPDATE bookings
       SET status = 'Cancelled'
       WHERE id = $1
       RETURNING id, turf_id, player_id, date::text AS date, hour, amount, status, created_at`,
      [bookingId]
    );

    return res.json({
      message: 'Booking cancelled successfully.',
      booking: formatBookingRow(updated.rows[0]),
    });
  } catch (err) {
    return next(err);
  }
});

export default router;
