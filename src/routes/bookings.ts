import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { query } from '../db/index.js';
import { verifyRole, verifyToken } from '../middleware/auth.js';
import { isPgErrorWithCode } from '../middleware/errorHandler.js';
import { BOOKING_STATUSES, type BookingRow, type BookingStatus } from '../types/index.js';
import {
  expirePendingBookings,
  formatBookingRow,
  formatHourLabel,
  isValidCalendarDate,
  parsePositiveIntId,
} from '../utils/bookings.js';
import {
  sendBookingCreatedEmails,
  sendBookingStatusEmail,
} from '../utils/mailer.js';
import { formatZodError } from '../utils/validation.js';

const router = Router();

const createBookingSchema = z.object({
  turf_id: z.coerce.number().int().positive('turf_id must be a positive integer'),
  date: z.string().trim().refine(isValidCalendarDate, {
    message: 'date must be a valid calendar date in YYYY-MM-DD format',
  }),
  hour: z.coerce.number().int().min(0).max(23),
});

const updateBookingStatusSchema = z.object({
  status: z.enum(BOOKING_STATUSES),
});

// POST /bookings — only players can reserve a slot (starts as Pending for 10 minutes)
router.post('/', verifyToken, verifyRole('player'), async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  if (!req.user.profile_completed) {
    res.status(403).json({
      error: 'Please complete your profile (name, phone number, and city) before booking a turf.',
      code: 'PROFILE_INCOMPLETE',
    });
    return;
  }

  const parsed = createBookingSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Validation failed.',
      details: formatZodError(parsed.error),
    });
    return;
  }

  const { turf_id, date, hour } = parsed.data;

  try {
    await expirePendingBookings();

    const turfResult = await query<{
      id: number;
      name: string;
      area: string;
      price_per_hour: string;
      open_hour: number;
      close_hour: number;
      owner_name: string;
      owner_email: string;
    }>(
      `SELECT t.id, t.name, t.area, t.price_per_hour, t.open_hour, t.close_hour,
              u.name AS owner_name, u.email AS owner_email
       FROM turfs t
       JOIN users u ON u.id = t.owner_id
       WHERE t.id = $1`,
      [turf_id]
    );

    const turf = turfResult.rows[0];
    if (!turf) {
      res.status(404).json({ error: 'Turf not found.' });
      return;
    }

    if (hour < turf.open_hour || hour >= turf.close_hour) {
      res.status(400).json({
        error: `Selected hour is outside opening hours (${turf.open_hour}:00 - ${turf.close_hour}:00).`,
      });
      return;
    }

    // Price is always calculated on the server from the turf record
    const amount = Number(turf.price_per_hour);

    const insertResult = await query<BookingRow>(
      `INSERT INTO bookings (turf_id, player_id, date, hour, amount, status)
       VALUES ($1, $2, $3, $4, $5, 'Pending')
       RETURNING id, turf_id, player_id, date::text AS date, hour, amount, status, created_at`,
      [turf_id, req.user.id, date, hour, amount]
    );

    const inserted = insertResult.rows[0];
    if (!inserted) {
      res.status(500).json({ error: 'Failed to create booking.' });
      return;
    }

    await sendBookingCreatedEmails({
      bookingId: inserted.id,
      turfName: turf.name,
      turfArea: turf.area,
      date,
      slotLabel: formatHourLabel(hour),
      amount,
      playerName: req.user.name,
      playerEmail: req.user.email,
      ownerName: turf.owner_name,
      ownerEmail: turf.owner_email,
    });

    res.status(201).json({
      booking: {
        ...formatBookingRow(inserted),
        turf_name: turf.name,
        turf_area: turf.area,
      },
    });
  } catch (err) {
    // Partial unique index one_active_booking prevents double booking
    if (isPgErrorWithCode(err, '23505')) {
      res.status(409).json({
        error: 'This slot is already booked. Please choose another time.',
      });
      return;
    }
    next(err);
  }
});

// GET /bookings/mine — player's own bookings
router.get('/mine', verifyToken, async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  try {
    await expirePendingBookings();

    const result = await query<BookingRow>(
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

    res.json({
      bookings: result.rows.map(formatBookingRow),
    });
  } catch (err) {
    next(err);
  }
});

// PATCH /bookings/:id — status transitions with strict role & ownership checks
router.patch('/:id', verifyToken, async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  const bookingId = parsePositiveIntId(req.params.id);
  if (!bookingId) {
    res.status(400).json({ error: 'Invalid booking ID.' });
    return;
  }

  const parsed = updateBookingStatusSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Validation failed.',
      details: formatZodError(parsed.error),
    });
    return;
  }

  const nextStatus: BookingStatus = parsed.data.status;

  if (nextStatus === 'Paid') {
    res.status(403).json({
      error: 'Only the server can mark a booking as Paid after verifying payment.',
    });
    return;
  }

  if (nextStatus === 'Pending') {
    res.status(400).json({
      error: 'Cannot move a booking back to Pending.',
    });
    return;
  }

  try {
    await expirePendingBookings();

    const result = await query<{
      id: number;
      turf_id: number;
      player_id: number;
      status: BookingStatus;
      date: string;
      hour: number;
      turf_name: string;
      turf_area: string;
      owner_id: number;
      owner_name: string;
      owner_email: string;
      player_name: string;
      player_email: string;
    }>(
      `SELECT b.id, b.turf_id, b.player_id, b.status, b.date::text AS date, b.hour,
              t.name AS turf_name, t.area AS turf_area,
              t.owner_id, owner.name AS owner_name, owner.email AS owner_email,
              buyer.name AS player_name, buyer.email AS player_email
       FROM bookings b
       JOIN turfs t ON t.id = b.turf_id
       JOIN users owner ON owner.id = t.owner_id
       JOIN users buyer ON buyer.id = b.player_id
       WHERE b.id = $1`,
      [bookingId]
    );

    const booking = result.rows[0];
    if (!booking) {
      res.status(404).json({ error: 'Booking not found.' });
      return;
    }

    if (nextStatus === 'Approved') {
      if (booking.owner_id !== req.user.id) {
        res.status(403).json({
          error: 'Forbidden: only the turf owner can approve this booking.',
        });
        return;
      }
      if (booking.status !== 'Paid') {
        res.status(409).json({
          error: 'Only Paid bookings can be approved.',
        });
        return;
      }
    }

    if (nextStatus === 'Completed') {
      if (booking.owner_id !== req.user.id) {
        res.status(403).json({
          error: 'Forbidden: only the turf owner can complete this booking.',
        });
        return;
      }
      if (booking.status !== 'Approved') {
        res.status(409).json({
          error: 'Only Approved bookings can be marked as completed.',
        });
        return;
      }
    }

    if (nextStatus === 'Cancelled') {
      if (booking.player_id !== req.user.id) {
        res.status(403).json({
          error: 'Forbidden: players can only cancel their own bookings.',
        });
        return;
      }
      if (!(['Pending', 'Paid', 'Approved'] as BookingStatus[]).includes(booking.status)) {
        res.status(409).json({
          error: `Cannot cancel a booking with status "${booking.status}".`,
        });
        return;
      }
    }

    const updated = await query<BookingRow>(
      `UPDATE bookings
       SET status = $1
       WHERE id = $2
       RETURNING id, turf_id, player_id, date::text AS date, hour, amount, status, created_at`,
      [nextStatus, bookingId]
    );

    const updatedRow = updated.rows[0];
    if (!updatedRow) {
      res.status(404).json({ error: 'Booking not found.' });
      return;
    }

    if (nextStatus === 'Approved' || nextStatus === 'Completed' || nextStatus === 'Cancelled') {
      await sendBookingStatusEmail({
        bookingId: booking.id,
        status: nextStatus,
        turfName: booking.turf_name,
        turfArea: booking.turf_area,
        date: booking.date,
        slotLabel: formatHourLabel(booking.hour),
        playerName: booking.player_name,
        playerEmail: booking.player_email,
        ownerName: booking.owner_name,
        ownerEmail: booking.owner_email,
      });
    }

    res.json({ booking: formatBookingRow(updatedRow) });
  } catch (err) {
    next(err);
  }
});

// DELETE /bookings/:id — cancels player's own booking (keeps record for payment history)
router.delete('/:id', verifyToken, async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  const bookingId = parsePositiveIntId(req.params.id);
  if (!bookingId) {
    res.status(400).json({ error: 'Invalid booking ID.' });
    return;
  }

  try {
    await expirePendingBookings();

    const result = await query<{
      id: number;
      player_id: number;
      status: BookingStatus;
      date: string;
      hour: number;
      turf_name: string;
      turf_area: string;
      owner_name: string;
      owner_email: string;
      player_name: string;
      player_email: string;
    }>(
      `SELECT b.id, b.player_id, b.status, b.date::text AS date, b.hour,
              t.name AS turf_name, t.area AS turf_area,
              owner.name AS owner_name, owner.email AS owner_email,
              buyer.name AS player_name, buyer.email AS player_email
       FROM bookings b
       JOIN turfs t ON t.id = b.turf_id
       JOIN users owner ON owner.id = t.owner_id
       JOIN users buyer ON buyer.id = b.player_id
       WHERE b.id = $1`,
      [bookingId]
    );

    const booking = result.rows[0];
    if (!booking) {
      res.status(404).json({ error: 'Booking not found.' });
      return;
    }

    if (booking.player_id !== req.user.id) {
      res.status(403).json({
        error: 'Forbidden: you can only cancel your own bookings.',
      });
      return;
    }

    if (!(['Pending', 'Paid', 'Approved'] as BookingStatus[]).includes(booking.status)) {
      res.status(409).json({
        error: `Cannot cancel a booking with status "${booking.status}".`,
      });
      return;
    }

    const updated = await query<BookingRow>(
      `UPDATE bookings
       SET status = 'Cancelled'
       WHERE id = $1
       RETURNING id, turf_id, player_id, date::text AS date, hour, amount, status, created_at`,
      [bookingId]
    );

    const updatedRow = updated.rows[0];
    if (!updatedRow) {
      res.status(404).json({ error: 'Booking not found.' });
      return;
    }

    await sendBookingStatusEmail({
      bookingId: booking.id,
      status: 'Cancelled',
      turfName: booking.turf_name,
      turfArea: booking.turf_area,
      date: booking.date,
      slotLabel: formatHourLabel(booking.hour),
      playerName: booking.player_name,
      playerEmail: booking.player_email,
      ownerName: booking.owner_name,
      ownerEmail: booking.owner_email,
    });

    res.json({
      message: 'Booking cancelled successfully.',
      booking: formatBookingRow(updatedRow),
    });
  } catch (err) {
    next(err);
  }
});

export default router;
