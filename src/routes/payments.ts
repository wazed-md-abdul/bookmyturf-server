import crypto from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { pool, query } from '../db/index.js';
import { verifyToken } from '../middleware/auth.js';
import type { BookingStatus } from '../types/index.js';
import { expirePendingBookings } from '../utils/bookings.js';
import { formatZodError } from '../utils/validation.js';

const router = Router();

const initPaymentSchema = z.object({
  booking_id: z.coerce.number().int().positive('booking_id must be a positive integer'),
});

interface SslCommerzInitResponse {
  status?: string;
  GatewayPageURL?: string;
  failedreason?: string;
}

interface SslCommerzValidationResponse {
  status?: string;
  tran_id?: string;
  amount?: string | number;
  currency_type?: string;
  currency?: string;
}

type SettleResult =
  | { ok: true; alreadyPaid: boolean; bookingId: number }
  | {
      ok: false;
      reason:
        | 'missing_params'
        | 'not_configured'
        | 'gateway_error'
        | 'invalid_payment'
        | 'payment_not_found'
        | 'amount_mismatch'
        | 'booking_not_pending';
    };

function getSslCommerzBaseUrl(): string {
  return env.SSLCOMMERZ_IS_LIVE
    ? 'https://securepay.sslcommerz.com'
    : 'https://sandbox.sslcommerz.com';
}

function isSslCommerzConfigured(): boolean {
  return Boolean(env.SSLCOMMERZ_STORE_ID && env.SSLCOMMERZ_STORE_PASSWD);
}

/**
 * Verify a transaction directly with SSLCommerz's Order Validation API.
 * Never trust callback payload fields alone.
 */
async function verifyWithSslCommerz(valId: string): Promise<SslCommerzValidationResponse> {
  const baseUrl = getSslCommerzBaseUrl();
  const url = new URL(`${baseUrl}/validator/api/validationserverAPI.php`);
  url.searchParams.set('val_id', valId);
  url.searchParams.set('store_id', env.SSLCOMMERZ_STORE_ID);
  url.searchParams.set('store_passwd', env.SSLCOMMERZ_STORE_PASSWD);
  url.searchParams.set('format', 'json');

  const response = await fetch(url, { method: 'GET' });
  if (!response.ok) {
    throw new Error(`SSLCommerz validation API returned HTTP ${response.status}`);
  }
  return (await response.json()) as SslCommerzValidationResponse;
}

/**
 * Atomically mark both payments and bookings as Paid inside a single transaction
 * after verifying the payment with SSLCommerz.
 */
async function verifyAndSettlePayment(params: {
  tranId: string;
  valId: string;
}): Promise<SettleResult> {
  const { tranId, valId } = params;

  if (!tranId || !valId) {
    return { ok: false, reason: 'missing_params' };
  }

  if (!isSslCommerzConfigured()) {
    return { ok: false, reason: 'not_configured' };
  }

  // Verify with the payment gateway BEFORE opening the DB transaction
  let validation: SslCommerzValidationResponse;
  try {
    validation = await verifyWithSslCommerz(valId);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('SSLCommerz validation error:', message);
    return { ok: false, reason: 'gateway_error' };
  }

  const validStatus = validation.status === 'VALID' || validation.status === 'VALIDATED';
  if (!validStatus || validation.tran_id !== tranId) {
    return { ok: false, reason: 'invalid_payment' };
  }

  const validatedAmount = Number(validation.amount);
  const currency = validation.currency_type ?? validation.currency ?? '';

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Lock the payment row so concurrent success/IPN callbacks cannot double-process
    const paymentResult = await client.query<{
      id: number;
      booking_id: number;
      tran_id: string;
      amount: string;
      status: string;
    }>(
      `SELECT id, booking_id, tran_id, amount, status
       FROM payments
       WHERE tran_id = $1
       FOR UPDATE`,
      [tranId]
    );

    const payment = paymentResult.rows[0];
    if (!payment) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'payment_not_found' };
    }

    if (payment.status === 'Paid') {
      await client.query('COMMIT');
      return { ok: true, alreadyPaid: true, bookingId: payment.booking_id };
    }

    if (
      !Number.isFinite(validatedAmount) ||
      Math.abs(validatedAmount - Number(payment.amount)) >= 0.01 ||
      (currency !== '' && currency !== 'BDT')
    ) {
      await client.query(`UPDATE payments SET status = 'Failed', val_id = $1 WHERE id = $2`, [
        valId,
        payment.id,
      ]);
      await client.query('COMMIT');
      return { ok: false, reason: 'amount_mismatch' };
    }

    const bookingResult = await client.query<{ id: number; status: BookingStatus }>(
      `SELECT id, status
       FROM bookings
       WHERE id = $1
       FOR UPDATE`,
      [payment.booking_id]
    );

    const booking = bookingResult.rows[0];
    if (!booking || booking.status !== 'Pending') {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'booking_not_pending' };
    }

    await client.query(
      `UPDATE payments
       SET status = 'Paid', val_id = $1
       WHERE id = $2`,
      [valId, payment.id]
    );

    await client.query(
      `UPDATE bookings
       SET status = 'Paid'
       WHERE id = $1`,
      [booking.id]
    );

    await client.query('COMMIT');
    return { ok: true, alreadyPaid: false, bookingId: booking.id };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// POST /payments/init — starts an SSLCommerz sandbox session for a Pending booking
router.post('/init', verifyToken, async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  if (!isSslCommerzConfigured()) {
    res.status(503).json({
      error:
        'SSLCommerz is not configured. Set SSLCOMMERZ_STORE_ID and SSLCOMMERZ_STORE_PASSWD in server/.env.',
    });
    return;
  }

  const parsed = initPaymentSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Validation failed.',
      details: formatZodError(parsed.error),
    });
    return;
  }

  try {
    await expirePendingBookings();

    const bookingResult = await query<{
      id: number;
      player_id: number;
      date: string;
      hour: number;
      amount: string;
      status: BookingStatus;
      turf_name: string;
      turf_area: string;
    }>(
      `SELECT b.id, b.player_id, b.date::text AS date, b.hour, b.amount, b.status,
              t.name AS turf_name, t.area AS turf_area
       FROM bookings b
       JOIN turfs t ON t.id = b.turf_id
       WHERE b.id = $1`,
      [parsed.data.booking_id]
    );

    const booking = bookingResult.rows[0];
    if (!booking) {
      res.status(404).json({ error: 'Booking not found.' });
      return;
    }

    if (booking.player_id !== req.user.id) {
      res.status(403).json({ error: 'Forbidden: you can only pay for your own booking.' });
      return;
    }

    if (booking.status !== 'Pending') {
      res.status(409).json({
        error: `This booking cannot be paid because its status is "${booking.status}".`,
      });
      return;
    }

    const tranId = `BMT-${booking.id}-${crypto.randomBytes(6).toString('hex')}`;
    const amount = Number(booking.amount);

    await query(
      `INSERT INTO payments (booking_id, player_id, tran_id, amount, status)
       VALUES ($1, $2, $3, $4, 'Pending')`,
      [booking.id, req.user.id, tranId, amount]
    );

    const payload = new URLSearchParams({
      store_id: env.SSLCOMMERZ_STORE_ID,
      store_passwd: env.SSLCOMMERZ_STORE_PASSWD,
      total_amount: amount.toFixed(2),
      currency: 'BDT',
      tran_id: tranId,
      success_url: `${env.SERVER_URL}/payments/success`,
      fail_url: `${env.SERVER_URL}/payments/fail`,
      cancel_url: `${env.SERVER_URL}/payments/fail`,
      ipn_url: `${env.SERVER_URL}/payments/ipn`,
      product_name: `${booking.turf_name} (${booking.date} ${booking.hour}:00)`,
      product_category: 'Football Turf Booking',
      product_profile: 'non-physical-goods',
      shipping_method: 'NO',
      cus_name: req.user.name,
      cus_email: req.user.email,
      cus_add1: booking.turf_area,
      cus_city: 'Dhaka',
      cus_country: 'Bangladesh',
      cus_phone: '01700000000',
    });

    const gatewayRes = await fetch(`${getSslCommerzBaseUrl()}/gwprocess/v4/api.php`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: payload,
    });

    const gatewayData = (await gatewayRes.json()) as SslCommerzInitResponse;

    if (gatewayData.status !== 'SUCCESS' || !gatewayData.GatewayPageURL) {
      await query(`UPDATE payments SET status = 'Failed' WHERE tran_id = $1`, [tranId]);
      res.status(502).json({
        error: gatewayData.failedreason || 'Could not start SSLCommerz payment session.',
      });
      return;
    }

    res.json({
      gatewayUrl: gatewayData.GatewayPageURL,
      tran_id: tranId,
    });
  } catch (err) {
    next(err);
  }
});

// POST /payments/success — SSLCommerz redirects browser here after payment
router.post('/success', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const tranId = typeof req.body?.tran_id === 'string' ? req.body.tran_id.trim() : '';
  const valId = typeof req.body?.val_id === 'string' ? req.body.val_id.trim() : '';

  try {
    const result = await verifyAndSettlePayment({ tranId, valId });
    const statusParam = result.ok ? 'success' : 'failed';
    const target = `${env.CLIENT_URL}/dashboard/player?payment=${statusParam}&tran_id=${encodeURIComponent(tranId)}`;
    res.redirect(303, target);
  } catch (err) {
    next(err);
  }
});

// POST /payments/fail — SSLCommerz redirects browser here on failure or cancel
router.post('/fail', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const tranId = typeof req.body?.tran_id === 'string' ? req.body.tran_id.trim() : '';

  try {
    if (tranId) {
      await query(
        `UPDATE payments
         SET status = 'Failed'
         WHERE tran_id = $1 AND status = 'Pending'`,
        [tranId]
      );
    }

    const target = `${env.CLIENT_URL}/dashboard/player?payment=failed&tran_id=${encodeURIComponent(tranId)}`;
    res.redirect(303, target);
  } catch (err) {
    next(err);
  }
});

// POST /payments/ipn — server-to-server Instant Payment Notification from SSLCommerz
router.post('/ipn', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const tranId = typeof req.body?.tran_id === 'string' ? req.body.tran_id.trim() : '';
  const valId = typeof req.body?.val_id === 'string' ? req.body.val_id.trim() : '';

  try {
    const result = await verifyAndSettlePayment({ tranId, valId });
    if (!result.ok) {
      res.status(400).json({ verified: false, reason: result.reason });
      return;
    }
    res.json({
      verified: true,
      alreadyPaid: result.alreadyPaid,
      bookingId: result.bookingId,
    });
  } catch (err) {
    next(err);
  }
});

export default router;
