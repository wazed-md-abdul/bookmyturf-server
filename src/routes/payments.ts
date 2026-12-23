import Stripe from 'stripe';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { pool, query } from '../db/index.js';
import { verifyRole, verifyToken } from '../middleware/auth.js';
import type { BookingStatus } from '../types/index.js';
import { expirePendingBookings, parsePositiveIntId } from '../utils/bookings.js';
import {
  generateInvoicePdfBuffer,
  getInvoiceDataByBookingId,
  getInvoiceDataByTranId,
} from '../utils/invoice.js';
import { sendInvoiceEmails } from '../utils/mailer.js';
import { formatZodError } from '../utils/validation.js';

const router = Router();

const initPaymentSchema = z.object({
  booking_id: z.coerce.number().int().positive('booking_id must be a positive integer'),
});

type SettleResult =
  | { ok: true; alreadyPaid: boolean; bookingId: number; tranId: string }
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

function getStripeClient(): Stripe | null {
  if (!env.STRIPE_SECRET_KEY) return null;
  return new Stripe(env.STRIPE_SECRET_KEY);
}

/**
 * Generate the PDF invoice and email it to both the player (buyer) and turf owner.
 * Runs asynchronously after payment commits so checkout redirects stay fast.
 */
async function dispatchInvoiceEmails(bookingId: number): Promise<void> {
  try {
    const invoice = await getInvoiceDataByBookingId(bookingId);
    if (!invoice) return;
    const pdfBuffer = await generateInvoicePdfBuffer(invoice);
    await sendInvoiceEmails(invoice, pdfBuffer);
  } catch (err) {
    console.error(`[Invoice] Failed to dispatch invoice emails for booking #${bookingId}:`, err);
  }
}

/**
 * Retrieve a Stripe Checkout Session directly from Stripe, verify amount/currency/status,
 * and atomically mark both payments and bookings as Paid in one DB transaction.
 */
async function verifyAndSettleStripeSession(sessionId: string): Promise<SettleResult> {
  if (!sessionId) {
    return { ok: false, reason: 'missing_params' };
  }

  const stripe = getStripeClient();
  if (!stripe) {
    return { ok: false, reason: 'not_configured' };
  }

  let session: Stripe.Checkout.Session;
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('Stripe session verification error:', message);
    return { ok: false, reason: 'gateway_error' };
  }

  if (session.payment_status !== 'paid') {
    return { ok: false, reason: 'invalid_payment' };
  }

  const paymentIntentId =
    typeof session.payment_intent === 'string'
      ? session.payment_intent
      : session.payment_intent?.id ?? null;

  const client = await pool.connect();
  let settledResult: SettleResult;
  try {
    await client.query('BEGIN');

    // Lock the payment row so concurrent redirect + webhook cannot double-process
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
      [session.id]
    );

    const payment = paymentResult.rows[0];
    if (!payment) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'payment_not_found' };
    }

    if (payment.status === 'Paid') {
      await client.query('COMMIT');
      return {
        ok: true,
        alreadyPaid: true,
        bookingId: payment.booking_id,
        tranId: payment.tran_id,
      };
    }

    const expectedMinorAmount = Math.round(Number(payment.amount) * 100);
    const sessionCurrency = (session.currency ?? '').toLowerCase();

    if (
      session.amount_total !== expectedMinorAmount ||
      sessionCurrency !== env.STRIPE_CURRENCY
    ) {
      await client.query(
        `UPDATE payments SET status = 'Failed', val_id = $1 WHERE id = $2`,
        [paymentIntentId, payment.id]
      );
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
      [paymentIntentId, payment.id]
    );

    await client.query(
      `UPDATE bookings
       SET status = 'Paid'
       WHERE id = $1`,
      [booking.id]
    );

    await client.query('COMMIT');

    settledResult = {
      ok: true,
      alreadyPaid: false,
      bookingId: booking.id,
      tranId: payment.tran_id,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  // Await email delivery AFTER releasing the DB client so Vercel serverless
  // finishes sending both PDF invoices before freezing the function.
  await dispatchInvoiceEmails(settledResult.bookingId);
  return settledResult;
}

// POST /payments/init — creates a Stripe Checkout session (test mode) for a player's Pending booking
router.post(
  '/init',
  verifyToken,
  verifyRole('player'),
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    const stripe = getStripeClient();
    if (!stripe) {
      res.status(503).json({
        error: 'Stripe is not configured. Set STRIPE_SECRET_KEY in server/.env.',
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

      const amount = Number(booking.amount);
      const unitAmount = Math.round(amount * 100);

      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        customer_email: req.user.email,
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: env.STRIPE_CURRENCY,
              unit_amount: unitAmount,
              product_data: {
                name: `${booking.turf_name} — ${booking.date}`,
                description: `Football turf slot (${String(booking.hour).padStart(2, '0')}:00 - ${String(booking.hour + 1).padStart(2, '0')}:00) · ${booking.turf_area}`,
              },
            },
          },
        ],
        metadata: {
          booking_id: String(booking.id),
          player_id: String(req.user.id),
        },
        success_url: `${env.SERVER_URL}/payments/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${env.SERVER_URL}/payments/fail?booking_id=${booking.id}`,
      });

      if (!session.url) {
        res.status(502).json({ error: 'Stripe did not return a checkout URL.' });
        return;
      }

      // Store Stripe Checkout Session ID in tran_id for server-side verification
      await query(
        `INSERT INTO payments (booking_id, player_id, tran_id, amount, status)
         VALUES ($1, $2, $3, $4, 'Pending')`,
        [booking.id, req.user.id, session.id, amount]
      );

      res.json({
        gatewayUrl: session.url,
        tran_id: session.id,
      });
    } catch (err) {
      next(err);
    }
  }
);

// GET /payments/success — Stripe redirects browser here after checkout
router.get(
  '/success',
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const sessionId = typeof req.query.session_id === 'string' ? req.query.session_id.trim() : '';

    try {
      const result = await verifyAndSettleStripeSession(sessionId);
      const statusParam = result.ok ? 'success' : 'failed';
      const target = `${env.CLIENT_URL}/checkout/result?payment=${statusParam}&tran_id=${encodeURIComponent(sessionId)}`;
      res.redirect(303, target);
    } catch (err) {
      next(err);
    }
  }
);

// GET /payments/fail — Stripe redirects browser here if checkout is cancelled
router.get(
  '/fail',
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const bookingId =
      typeof req.query.booking_id === 'string' && /^\d+$/.test(req.query.booking_id)
        ? Number(req.query.booking_id)
        : null;
    const sessionId = typeof req.query.session_id === 'string' ? req.query.session_id.trim() : '';

    try {
      let failedTranId = sessionId;

      if (sessionId) {
        await query(
          `UPDATE payments
           SET status = 'Failed'
           WHERE tran_id = $1 AND status = 'Pending'`,
          [sessionId]
        );
      } else if (bookingId) {
        const latest = await query<{ tran_id: string }>(
          `UPDATE payments
           SET status = 'Failed'
           WHERE id = (
             SELECT id FROM payments
             WHERE booking_id = $1 AND status = 'Pending'
             ORDER BY created_at DESC, id DESC
             LIMIT 1
           )
           RETURNING tran_id`,
          [bookingId]
        );
        failedTranId = latest.rows[0]?.tran_id ?? '';
      }

      const target = `${env.CLIENT_URL}/checkout/result?payment=failed&tran_id=${encodeURIComponent(failedTranId)}`;
      res.redirect(303, target);
    } catch (err) {
      next(err);
    }
  }
);

// POST /payments/ipn — Stripe webhook endpoint (raw body required for signature verification)
router.post(
  '/ipn',
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const stripe = getStripeClient();
    if (!stripe) {
      res.status(503).json({ verified: false, reason: 'not_configured' });
      return;
    }

    if (!env.STRIPE_WEBHOOK_SECRET) {
      res.status(503).json({
        verified: false,
        reason: 'webhook_secret_missing',
      });
      return;
    }

    const signature = req.get('stripe-signature');
    if (!signature || !Buffer.isBuffer(req.body)) {
      res.status(400).json({ verified: false, reason: 'missing_signature' });
      return;
    }

    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(req.body, signature, env.STRIPE_WEBHOOK_SECRET);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Invalid signature';
      console.error('Stripe webhook signature error:', message);
      res.status(400).json({ verified: false, reason: 'invalid_signature' });
      return;
    }

    try {
      if (
        event.type === 'checkout.session.completed' ||
        event.type === 'checkout.session.async_payment_succeeded'
      ) {
        const session = event.data.object as Stripe.Checkout.Session;
        const result = await verifyAndSettleStripeSession(session.id);
        if (!result.ok) {
          res.status(400).json({ verified: false, reason: result.reason });
          return;
        }
        res.json({
          received: true,
          verified: true,
          alreadyPaid: result.alreadyPaid,
          bookingId: result.bookingId,
        });
        return;
      }

      if (event.type === 'checkout.session.expired') {
        const session = event.data.object as Stripe.Checkout.Session;
        await query(
          `UPDATE payments SET status = 'Failed' WHERE tran_id = $1 AND status = 'Pending'`,
          [session.id]
        );
      }

      res.json({ received: true });
    } catch (err) {
      next(err);
    }
  }
);

// GET /payments/invoice/by-tran/:tranId — download PDF invoice by Stripe session ID
router.get(
  '/invoice/by-tran/:tranId',
  verifyToken,
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    const tranId = typeof req.params.tranId === 'string' ? req.params.tranId.trim() : '';
    if (!tranId) {
      res.status(400).json({ error: 'Invalid transaction ID.' });
      return;
    }

    try {
      const invoice = await getInvoiceDataByTranId(tranId);
      if (!invoice) {
        res.status(404).json({ error: 'Paid invoice not found.' });
        return;
      }

      const canAccess =
        req.user.role === 'admin' ||
        invoice.playerId === req.user.id ||
        invoice.ownerId === req.user.id;

      if (!canAccess) {
        res.status(403).json({ error: 'Forbidden: you cannot download this invoice.' });
        return;
      }

      const pdfBuffer = await generateInvoicePdfBuffer(invoice);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${invoice.invoiceNumber}.pdf"`
      );
      res.send(pdfBuffer);
    } catch (err) {
      next(err);
    }
  }
);

// GET /payments/invoice/:bookingId — download PDF invoice (player buyer, turf owner, or admin)
router.get(
  '/invoice/:bookingId',
  verifyToken,
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    const bookingId = parsePositiveIntId(req.params.bookingId);
    if (!bookingId) {
      res.status(400).json({ error: 'Invalid booking ID.' });
      return;
    }

    try {
      const invoice = await getInvoiceDataByBookingId(bookingId);
      if (!invoice) {
        res.status(404).json({ error: 'No paid invoice found for this booking.' });
        return;
      }

      const canAccess =
        req.user.role === 'admin' ||
        invoice.playerId === req.user.id ||
        invoice.ownerId === req.user.id;

      if (!canAccess) {
        res.status(403).json({ error: 'Forbidden: you cannot download this invoice.' });
        return;
      }

      const pdfBuffer = await generateInvoicePdfBuffer(invoice);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${invoice.invoiceNumber}.pdf"`
      );
      res.send(pdfBuffer);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
