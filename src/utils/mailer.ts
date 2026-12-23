import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../config/env.js';
import { formatInvoiceMoney, type InvoiceData } from './invoice.js';

let transporter: Transporter | null = null;

export function isMailerConfigured(): boolean {
  return Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);
}

function getTransporter(): Transporter | null {
  if (!isMailerConfigured()) return null;
  if (!transporter) {
    // Strip spaces from Gmail App Passwords (e.g. "abcd efgh ijkl mnop")
    const normalizedPass = env.SMTP_PASS.replace(/\s+/g, '');
    transporter = nodemailer.createTransport({
      host: env.SMTP_HOST.trim(),
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      auth: {
        user: env.SMTP_USER.trim(),
        pass: normalizedPass,
      },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });
  }
  return transporter;
}

function buildInvoiceEmailHtml(
  invoice: InvoiceData,
  audience: 'player' | 'owner'
): string {
  const moneyStr = formatInvoiceMoney(invoice.amount, invoice.currency);
  const heading =
    audience === 'player'
      ? `Your booking is paid, ${invoice.playerName}!`
      : `New paid booking received for ${invoice.turfName}!`;
  const intro =
    audience === 'player'
      ? 'Thanks for booking with BookMyTurf. Your payment has been confirmed and your PDF invoice is attached below.'
      : `${invoice.playerName} just completed payment for your turf. A copy of the PDF invoice is attached for your records.`;

  return `
  <div style="font-family:Inter,Arial,sans-serif;background:#050b09;color:#eef5ef;padding:32px;border-radius:16px;max-width:560px;margin:0 auto;">
    <div style="font-size:24px;font-weight:800;letter-spacing:1px;margin-bottom:4px;">
      BOOKMY<span style="color:#c8ff4d;">TURF</span>
    </div>
    <p style="margin:0 0 20px;color:#8da397;font-size:12px;">Invoice ${invoice.invoiceNumber}</p>

    <h1 style="margin:0 0 10px;font-size:20px;color:#eef5ef;">${heading}</h1>
    <p style="margin:0 0 20px;color:#c3d3ca;font-size:14px;line-height:1.5;">${intro}</p>

    <div style="background:#0c1713;border:1px solid #1d2f27;border-radius:12px;padding:18px;margin-bottom:20px;">
      <p style="margin:0 0 8px;color:#c8ff4d;font-size:15px;font-weight:700;">${invoice.turfName}</p>
      <p style="margin:0 0 4px;color:#eef5ef;font-size:13px;">Area: ${invoice.turfArea} · ${invoice.turfSize}</p>
      <p style="margin:0 0 4px;color:#eef5ef;font-size:13px;">Match slot: ${invoice.bookingDate} (${invoice.slotLabel})</p>
      <p style="margin:0 0 4px;color:#eef5ef;font-size:13px;">Player: ${invoice.playerName} (${invoice.playerEmail})</p>
      <p style="margin:12px 0 0;color:#fff4cf;font-size:18px;font-weight:800;">Total Paid: ${moneyStr}</p>
    </div>

    <p style="margin:0 0 4px;color:#8da397;font-size:11px;">Stripe Session: ${invoice.tranId}</p>
    <p style="margin:0;color:#8da397;font-size:11px;">Payment Intent: ${invoice.paymentIntentId || 'N/A'}</p>
  </div>
  `;
}

/**
 * Send the PDF invoice email to BOTH the player (buyer) and the turf owner.
 * Safely skips sending if SMTP credentials are not configured yet.
 */
export async function sendInvoiceEmails(
  invoice: InvoiceData,
  pdfBuffer: Buffer
): Promise<{ sentToPlayer: boolean; sentToOwner: boolean }> {
  const mailer = getTransporter();
  if (!mailer) {
    console.info(
      `[Mailer] SMTP not configured — skipped sending invoice emails for ${invoice.invoiceNumber}.`
    );
    return { sentToPlayer: false, sentToOwner: false };
  }

  const from = env.MAIL_FROM || env.SMTP_USER;
  const filename = `${invoice.invoiceNumber}.pdf`;

  const [playerResult, ownerResult] = await Promise.allSettled([
    mailer.sendMail({
      from,
      to: invoice.playerEmail,
      subject: `Your BookMyTurf Invoice (${invoice.invoiceNumber}) — ${invoice.turfName}`,
      html: buildInvoiceEmailHtml(invoice, 'player'),
      attachments: [
        {
          filename,
          content: pdfBuffer,
          contentType: 'application/pdf',
        },
      ],
    }),
    mailer.sendMail({
      from,
      to: invoice.ownerEmail,
      subject: `New Paid Booking & Invoice (${invoice.invoiceNumber}) — ${invoice.turfName}`,
      html: buildInvoiceEmailHtml(invoice, 'owner'),
      attachments: [
        {
          filename,
          content: pdfBuffer,
          contentType: 'application/pdf',
        },
      ],
    }),
  ]);

  if (playerResult.status === 'rejected') {
    console.error(`[Mailer] Failed to send invoice to player ${invoice.playerEmail}:`, playerResult.reason);
  } else {
    console.info(`[Mailer] Invoice ${invoice.invoiceNumber} sent to player ${invoice.playerEmail}`);
  }
  if (ownerResult.status === 'rejected') {
    console.error(`[Mailer] Failed to send invoice to owner ${invoice.ownerEmail}:`, ownerResult.reason);
  } else {
    console.info(`[Mailer] Invoice ${invoice.invoiceNumber} sent to owner ${invoice.ownerEmail}`);
  }

  return {
    sentToPlayer: playerResult.status === 'fulfilled',
    sentToOwner: ownerResult.status === 'fulfilled',
  };
}
