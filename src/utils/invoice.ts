import PDFDocument from 'pdfkit';
import { env } from '../config/env.js';
import { query } from '../db/index.js';
import { formatHourLabel } from './bookings.js';

export interface InvoiceData {
  invoiceNumber: string;
  bookingId: number;
  bookingStatus: string;
  bookingDate: string;
  bookingHour: number;
  slotLabel: string;
  paymentId: number;
  tranId: string;
  paymentIntentId: string | null;
  paymentStatus: string;
  amount: number;
  currency: string;
  paidAt: Date;
  turfId: number;
  turfName: string;
  turfArea: string;
  turfSize: string;
  playerId: number;
  playerName: string;
  playerEmail: string;
  playerPhone: string | null;
  ownerId: number;
  ownerName: string;
  ownerEmail: string;
  ownerPhone: string | null;
  ownerBusinessName: string | null;
}

interface InvoiceRow {
  booking_id: number;
  booking_status: string;
  booking_date: string;
  booking_hour: number;
  payment_id: number;
  tran_id: string;
  val_id: string | null;
  payment_status: string;
  amount: string;
  paid_at: Date;
  turf_id: number;
  turf_name: string;
  turf_area: string;
  turf_size: string;
  player_id: number;
  player_name: string;
  player_email: string;
  player_phone: string | null;
  owner_id: number;
  owner_name: string;
  owner_email: string;
  owner_phone: string | null;
  owner_business_name: string | null;
}

function mapInvoiceRow(row: InvoiceRow): InvoiceData {
  return {
    invoiceNumber: `BMT-INV-${String(row.booking_id).padStart(6, '0')}`,
    bookingId: row.booking_id,
    bookingStatus: row.booking_status,
    bookingDate: row.booking_date,
    bookingHour: row.booking_hour,
    slotLabel: formatHourLabel(row.booking_hour),
    paymentId: row.payment_id,
    tranId: row.tran_id,
    paymentIntentId: row.val_id,
    paymentStatus: row.payment_status,
    amount: Number(row.amount),
    currency: env.STRIPE_CURRENCY.toUpperCase(),
    paidAt: new Date(row.paid_at),
    turfId: row.turf_id,
    turfName: row.turf_name,
    turfArea: row.turf_area,
    turfSize: row.turf_size,
    playerId: row.player_id,
    playerName: row.player_name,
    playerEmail: row.player_email,
    playerPhone: row.player_phone,
    ownerId: row.owner_id,
    ownerName: row.owner_name,
    ownerEmail: row.owner_email,
    ownerPhone: row.owner_phone,
    ownerBusinessName: row.owner_business_name,
  };
}

const INVOICE_SELECT_SQL = `
  SELECT b.id AS booking_id,
         b.status AS booking_status,
         b.date::text AS booking_date,
         b.hour AS booking_hour,
         p.id AS payment_id,
         p.tran_id,
         p.val_id,
         p.status AS payment_status,
         p.amount,
         p.created_at AS paid_at,
         t.id AS turf_id,
         t.name AS turf_name,
         t.area AS turf_area,
         t.size AS turf_size,
         buyer.id AS player_id,
         buyer.name AS player_name,
         buyer.email AS player_email,
         buyer.phone AS player_phone,
         owner.id AS owner_id,
         owner.name AS owner_name,
         owner.email AS owner_email,
         owner.phone AS owner_phone,
         owner.business_name AS owner_business_name
  FROM bookings b
  JOIN payments p ON p.booking_id = b.id AND p.status = 'Paid'
  JOIN turfs t ON t.id = b.turf_id
  JOIN users buyer ON buyer.id = b.player_id
  JOIN users owner ON owner.id = t.owner_id
`;

export async function getInvoiceDataByBookingId(bookingId: number): Promise<InvoiceData | null> {
  const res = await query<InvoiceRow>(
    `${INVOICE_SELECT_SQL}
     WHERE b.id = $1
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT 1`,
    [bookingId]
  );
  const row = res.rows[0];
  return row ? mapInvoiceRow(row) : null;
}

export async function getInvoiceDataByTranId(tranId: string): Promise<InvoiceData | null> {
  const res = await query<InvoiceRow>(
    `${INVOICE_SELECT_SQL}
     WHERE p.tran_id = $1
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT 1`,
    [tranId]
  );
  const row = res.rows[0];
  return row ? mapInvoiceRow(row) : null;
}

/**
 * Format invoice money cleanly in PDFKit (uses currency code to avoid missing glyphs).
 */
export function formatInvoiceMoney(amount: number, currency: string): string {
  return `${currency} ${amount.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * Generate a clean, branded PDF invoice buffer with full booking and Stripe payment details.
 */
export function generateInvoicePdfBuffer(invoice: InvoiceData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48 });
    const chunks: Buffer[] = [];

    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const pageWidth = doc.page.width - 96;
    const paidDateStr = invoice.paidAt.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    const moneyStr = formatInvoiceMoney(invoice.amount, invoice.currency);

    // Header band (BookMyTurf night + lime theme)
    doc.rect(0, 0, doc.page.width, 110).fill('#050b09');
    doc.rect(0, 110, doc.page.width, 4).fill('#c8ff4d');

    doc.fillColor('#eef5ef').font('Helvetica-Bold').fontSize(26).text('BOOKMY', 48, 36, { continued: true });
    doc.fillColor('#c8ff4d').text('TURF');
    doc.fillColor('#8da397').font('Helvetica').fontSize(10).text('Official Booking & Payment Invoice', 48, 70);

    // Invoice number + PAID badge on right
    doc.fillColor('#eef5ef').font('Helvetica-Bold').fontSize(14).text(invoice.invoiceNumber, 320, 36, {
      align: 'right',
      width: doc.page.width - 368,
    });
    doc.fillColor('#8da397').font('Helvetica').fontSize(9).text(`Issued: ${paidDateStr}`, 320, 56, {
      align: 'right',
      width: doc.page.width - 368,
    });

    // PAID pill
    const pillX = doc.page.width - 118;
    doc.roundedRect(pillX, 74, 70, 22, 11).fill('#c8ff4d');
    doc.fillColor('#081200').font('Helvetica-Bold').fontSize(9).text('PAID', pillX, 81, {
      width: 70,
      align: 'center',
    });

    // Parties section (Buyer & Turf Owner)
    let y = 142;
    const colWidth = (pageWidth - 24) / 2;

    doc.fillColor('#050b09').font('Helvetica-Bold').fontSize(10).text('BILLED TO (PLAYER)', 48, y);
    doc.text('TURF OWNER', 48 + colWidth + 24, y);
    y += 18;

    doc.font('Helvetica-Bold').fontSize(12).fillColor('#111815').text(invoice.playerName, 48, y, { width: colWidth });
    doc.text(invoice.ownerBusinessName || invoice.ownerName, 48 + colWidth + 24, y, { width: colWidth });
    y += 17;

    doc.font('Helvetica').fontSize(10).fillColor('#44524b');
    doc.text(invoice.playerEmail, 48, y, { width: colWidth });
    doc.text(`${invoice.ownerName} (${invoice.ownerEmail})`, 48 + colWidth + 24, y, { width: colWidth });
    y += 15;

    if (invoice.playerPhone) {
      doc.text(`Phone: ${invoice.playerPhone}`, 48, y, { width: colWidth });
    }
    if (invoice.ownerPhone) {
      doc.text(`Phone: ${invoice.ownerPhone}`, 48 + colWidth + 24, y, { width: colWidth });
    }
    y += 32;

    // Booking & Turf Item Table
    doc.rect(48, y, pageWidth, 28).fill('#0c1713');
    doc.fillColor('#c8ff4d').font('Helvetica-Bold').fontSize(9);
    doc.text('DESCRIPTION', 60, y + 10);
    doc.text('DATE & TIME', 290, y + 10);
    doc.text('AMOUNT', 430, y + 10, { width: pageWidth - 394, align: 'right' });
    y += 28;

    doc.rect(48, y, pageWidth, 58).fillAndStroke('#f6faf7', '#d8e3dc');
    doc.fillColor('#0c1713').font('Helvetica-Bold').fontSize(11).text(invoice.turfName, 60, y + 13, { width: 215 });
    doc.fillColor('#44524b').font('Helvetica').fontSize(9).text(
      `${invoice.turfArea} · ${invoice.turfSize} · Booking #${invoice.bookingId}`,
      60,
      y + 30,
      { width: 215 }
    );
    doc.fillColor('#0c1713').font('Helvetica').fontSize(10).text(invoice.bookingDate, 290, y + 14);
    doc.fillColor('#44524b').fontSize(9).text(invoice.slotLabel, 290, y + 30);
    doc.fillColor('#0c1713').font('Helvetica-Bold').fontSize(11).text(moneyStr, 430, y + 22, {
      width: pageWidth - 394,
      align: 'right',
    });
    y += 74;

    // Totals box
    const boxWidth = 220;
    const boxX = 48 + pageWidth - boxWidth;
    doc.rect(boxX, y, boxWidth, 60).fillAndStroke('#0c1713', '#0c1713');
    doc.fillColor('#8da397').font('Helvetica').fontSize(9).text('TOTAL PAID', boxX + 16, y + 14);
    doc.fillColor('#c8ff4d').font('Helvetica-Bold').fontSize(18).text(moneyStr, boxX + 16, y + 28, {
      width: boxWidth - 32,
    });
    y += 88;

    // Payment Details Section
    doc.fillColor('#050b09').font('Helvetica-Bold').fontSize(10).text('PAYMENT DETAILS', 48, y);
    y += 16;
    doc.rect(48, y, pageWidth, 108).fillAndStroke('#f6faf7', '#d8e3dc');

    const details: Array<[string, string]> = [
      ['Payment Method', 'Stripe Checkout (Online)'],
      ['Payment Status', invoice.paymentStatus],
      ['Booking Status', invoice.bookingStatus],
      ['Stripe Session ID', invoice.tranId],
      ['Payment Intent ID', invoice.paymentIntentId || 'N/A'],
    ];

    let dy = y + 12;
    for (const [label, value] of details) {
      doc.fillColor('#55665d').font('Helvetica-Bold').fontSize(9).text(label, 62, dy, { width: 120 });
      doc.fillColor('#111815').font('Helvetica').fontSize(9).text(value, 185, dy, { width: pageWidth - 150 });
      dy += 18;
    }

    // Footer
    const footerY = doc.page.height - 64;
    doc.moveTo(48, footerY - 12).lineTo(48 + pageWidth, footerY - 12).stroke('#d8e3dc');
    doc.fillColor('#6b7b73').font('Helvetica').fontSize(8.5).text(
      'Thank you for booking with BookMyTurf. Please arrive 15 minutes before kickoff and keep this invoice for your records.',
      48,
      footerY,
      { width: pageWidth, align: 'center' }
    );

    doc.end();
  });
}
