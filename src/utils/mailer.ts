import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../config/env.js';
import { query } from '../db/index.js';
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

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildEmailLayout(options: {
  eyebrow: string;
  title: string;
  intro: string;
  details?: Array<[string, string]>;
  quote?: { label: string; text: string };
  ctaLabel?: string;
  ctaUrl?: string;
  footer?: string;
}): string {
  const detailsHtml = options.details?.length
    ? `<div style="background:#0c1713;border:1px solid #1d2f27;border-radius:12px;padding:16px 18px;margin-bottom:20px;">
        ${options.details
          .map(
            ([label, value]) =>
              `<p style="margin:0 0 6px;color:#eef5ef;font-size:13px;"><span style="color:#8da397;">${escapeHtml(label)}:</span> <strong>${escapeHtml(value)}</strong></p>`
          )
          .join('')}
      </div>`
    : '';

  const quoteHtml = options.quote
    ? `<div style="background:#0c1713;border-left:3px solid #c8ff4d;border-radius:8px;padding:14px 16px;margin-bottom:20px;">
        <p style="margin:0 0 6px;color:#c8ff4d;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.12em;">${escapeHtml(options.quote.label)}</p>
        <p style="margin:0;color:#eef5ef;font-size:14px;line-height:1.55;white-space:pre-wrap;">${escapeHtml(options.quote.text)}</p>
      </div>`
    : '';

  const ctaHtml =
    options.ctaLabel && options.ctaUrl
      ? `<p style="margin:22px 0 0;">
          <a href="${escapeHtml(options.ctaUrl)}" style="display:inline-block;background:#c8ff4d;color:#081200;font-weight:700;font-size:14px;text-decoration:none;padding:12px 24px;border-radius:999px;">${escapeHtml(options.ctaLabel)}</a>
        </p>`
      : '';

  return `
  <div style="font-family:Inter,Arial,sans-serif;background:#050b09;color:#eef5ef;padding:32px;border-radius:16px;max-width:560px;margin:0 auto;">
    <div style="font-size:24px;font-weight:800;letter-spacing:1px;margin-bottom:4px;">
      BOOKMY<span style="color:#c8ff4d;">TURF</span>
    </div>
    <p style="margin:0 0 22px;color:#c8ff4d;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.16em;">${escapeHtml(options.eyebrow)}</p>

    <h1 style="margin:0 0 10px;font-size:20px;color:#eef5ef;line-height:1.3;">${escapeHtml(options.title)}</h1>
    <p style="margin:0 0 20px;color:#c3d3ca;font-size:14px;line-height:1.55;">${escapeHtml(options.intro)}</p>

    ${detailsHtml}
    ${quoteHtml}
    ${ctaHtml}

    <p style="margin:24px 0 0;color:#8da397;font-size:11px;line-height:1.5;">
      ${escapeHtml(options.footer || 'You received this notification from BookMyTurf so you stay up to date without needing to log in.')}
    </p>
  </div>
  `;
}

/**
 * Safely send a single notification email. Never throws so API routes stay reliable.
 */
async function sendEmailSafe(options: {
  to: string | string[];
  subject: string;
  html: string;
  attachments?: Array<{ filename: string; content: Buffer; contentType: string }>;
}): Promise<boolean> {
  const mailer = getTransporter();
  if (!mailer) {
    console.info(`[Mailer] SMTP not configured — skipped email "${options.subject}".`);
    return false;
  }

  const recipients = (Array.isArray(options.to) ? options.to : [options.to])
    .map((e) => e.trim())
    .filter(Boolean);
  if (recipients.length === 0) return false;

  const from = env.MAIL_FROM || env.SMTP_USER;

  try {
    await mailer.sendMail({
      from,
      to: recipients.join(', '),
      subject: options.subject,
      html: options.html,
      attachments: options.attachments,
    });
    console.info(`[Mailer] Sent "${options.subject}" to ${recipients.join(', ')}`);
    return true;
  } catch (err) {
    console.error(`[Mailer] Failed "${options.subject}" to ${recipients.join(', ')}:`, err);
    return false;
  }
}

async function getAdminEmails(): Promise<string[]> {
  try {
    const res = await query<{ email: string }>(
      `SELECT email FROM users WHERE role = 'admin' AND is_blocked = FALSE`
    );
    return res.rows.map((r) => r.email).filter(Boolean);
  } catch (err) {
    console.error('[Mailer] Could not load admin emails:', err);
    return [];
  }
}

/**
 * 1. Send the PDF invoice email to BOTH the player (buyer) and the turf owner after payment.
 */
export async function sendInvoiceEmails(
  invoice: InvoiceData,
  pdfBuffer: Buffer
): Promise<{ sentToPlayer: boolean; sentToOwner: boolean }> {
  const moneyStr = formatInvoiceMoney(invoice.amount, invoice.currency);
  const filename = `${invoice.invoiceNumber}.pdf`;
  const pdfAttachment = [{ filename, content: pdfBuffer, contentType: 'application/pdf' }];

  const [sentToPlayer, sentToOwner] = await Promise.all([
    sendEmailSafe({
      to: invoice.playerEmail,
      subject: `Your BookMyTurf Invoice (${invoice.invoiceNumber}) — ${invoice.turfName}`,
      html: buildEmailLayout({
        eyebrow: `Invoice ${invoice.invoiceNumber}`,
        title: `Your booking is paid, ${invoice.playerName}!`,
        intro:
          'Thanks for booking with BookMyTurf. Your payment has been confirmed and your PDF invoice is attached below.',
        details: [
          ['Turf', `${invoice.turfName} (${invoice.turfArea} · ${invoice.turfSize})`],
          ['Match slot', `${invoice.bookingDate} (${invoice.slotLabel})`],
          ['Total paid', moneyStr],
          ['Stripe Session', invoice.tranId],
          ['Payment Intent', invoice.paymentIntentId || 'N/A'],
        ],
        ctaLabel: 'View My Bookings',
        ctaUrl: `${env.CLIENT_URL}/dashboard/player`,
      }),
      attachments: pdfAttachment,
    }),
    sendEmailSafe({
      to: invoice.ownerEmail,
      subject: `New Paid Booking & Invoice (${invoice.invoiceNumber}) — ${invoice.turfName}`,
      html: buildEmailLayout({
        eyebrow: `Invoice ${invoice.invoiceNumber}`,
        title: `New paid booking for ${invoice.turfName}!`,
        intro: `${invoice.playerName} completed payment for your turf. A copy of the PDF invoice is attached for your records — you can approve the match from your dashboard.`,
        details: [
          ['Player', `${invoice.playerName} (${invoice.playerEmail})`],
          ['Match slot', `${invoice.bookingDate} (${invoice.slotLabel})`],
          ['Total paid', moneyStr],
          ['Stripe Session', invoice.tranId],
        ],
        ctaLabel: 'Review Booking',
        ctaUrl: `${env.CLIENT_URL}/dashboard/owner#owner-bookings`,
      }),
      attachments: pdfAttachment,
    }),
  ]);

  return { sentToPlayer, sentToOwner };
}

/**
 * 2. Welcome email for new players (email/password register or first Google sign-in).
 */
export async function sendWelcomeEmail(user: {
  name: string;
  email: string;
  needsProfileCompletion?: boolean;
}): Promise<void> {
  await sendEmailSafe({
    to: user.email,
    subject: 'Welcome to BookMyTurf!',
    html: buildEmailLayout({
      eyebrow: 'Welcome',
      title: `Glad you joined, ${user.name}!`,
      intro: user.needsProfileCompletion
        ? 'Your account is ready. Finish adding your phone number and area in your profile so you can book your first football turf.'
        : 'Your account is ready. Browse turfs, pick your favorite hour under the lights, and book online.',
      ctaLabel: user.needsProfileCompletion ? 'Complete Profile' : 'Browse Turfs',
      ctaUrl: user.needsProfileCompletion
        ? `${env.CLIENT_URL}/profile?welcome=1`
        : `${env.CLIENT_URL}/turfs`,
    }),
  });
}

/**
 * 3. Booking requested / slot held (Pending) — notifies player & turf owner.
 */
export async function sendBookingCreatedEmails(info: {
  bookingId: number;
  turfName: string;
  turfArea: string;
  date: string;
  slotLabel: string;
  amount: number;
  playerName: string;
  playerEmail: string;
  ownerName: string;
  ownerEmail: string;
}): Promise<void> {
  const moneyStr = formatInvoiceMoney(info.amount, env.STRIPE_CURRENCY.toUpperCase());

  await Promise.all([
    sendEmailSafe({
      to: info.playerEmail,
      subject: `Slot held (10 min): ${info.turfName} — ${info.date}`,
      html: buildEmailLayout({
        eyebrow: `Booking #${info.bookingId} · Pending Payment`,
        title: `Your slot at ${info.turfName} is held!`,
        intro:
          'We are holding this hour for 10 minutes while you complete payment. If payment is not finished in time, the slot opens back up.',
        details: [
          ['Turf', `${info.turfName} (${info.turfArea})`],
          ['Match slot', `${info.date} (${info.slotLabel})`],
          ['Fee', moneyStr],
        ],
        ctaLabel: 'Pay Now',
        ctaUrl: `${env.CLIENT_URL}/dashboard/player`,
      }),
    }),
    sendEmailSafe({
      to: info.ownerEmail,
      subject: `New booking request: ${info.turfName} — ${info.date}`,
      html: buildEmailLayout({
        eyebrow: `Booking #${info.bookingId} · Held`,
        title: `${info.playerName} requested a slot at ${info.turfName}`,
        intro:
          'The slot is currently held for 10 minutes while the player completes online payment. You will receive the invoice email once payment clears.',
        details: [
          ['Player', `${info.playerName} (${info.playerEmail})`],
          ['Match slot', `${info.date} (${info.slotLabel})`],
          ['Fee', moneyStr],
        ],
        ctaLabel: 'View Bookings',
        ctaUrl: `${env.CLIENT_URL}/dashboard/owner#owner-bookings`,
      }),
    }),
  ]);
}

/**
 * 4. Booking status changed (Approved, Completed, or Cancelled).
 */
export async function sendBookingStatusEmail(info: {
  bookingId: number;
  status: 'Approved' | 'Completed' | 'Cancelled';
  turfName: string;
  turfArea: string;
  date: string;
  slotLabel: string;
  playerName: string;
  playerEmail: string;
  ownerName: string;
  ownerEmail: string;
}): Promise<void> {
  if (info.status === 'Approved') {
    await sendEmailSafe({
      to: info.playerEmail,
      subject: `Booking approved! ${info.turfName} — ${info.date}`,
      html: buildEmailLayout({
        eyebrow: `Booking #${info.bookingId} · Approved`,
        title: `You're confirmed to play at ${info.turfName}!`,
        intro: `${info.ownerName} approved your paid booking. Please arrive 15 minutes before kickoff and have a great match!`,
        details: [
          ['Turf', `${info.turfName} (${info.turfArea})`],
          ['Match slot', `${info.date} (${info.slotLabel})`],
          ['Owner contact', info.ownerEmail],
        ],
        ctaLabel: 'View My Bookings',
        ctaUrl: `${env.CLIENT_URL}/dashboard/player`,
      }),
    });
    return;
  }

  if (info.status === 'Completed') {
    await sendEmailSafe({
      to: info.playerEmail,
      subject: `Match completed: ${info.turfName} — ${info.date}`,
      html: buildEmailLayout({
        eyebrow: `Booking #${info.bookingId} · Completed`,
        title: 'Hope you had a great game!',
        intro: `${info.ownerName} marked your match at ${info.turfName} as completed. Ready for another round next week?`,
        details: [
          ['Turf', `${info.turfName} (${info.turfArea})`],
          ['Match slot', `${info.date} (${info.slotLabel})`],
        ],
        ctaLabel: 'Book Another Slot',
        ctaUrl: `${env.CLIENT_URL}/turfs`,
      }),
    });
    return;
  }

  // Cancelled — notify both player and turf owner
  await Promise.all([
    sendEmailSafe({
      to: info.playerEmail,
      subject: `Booking cancelled: ${info.turfName} — ${info.date}`,
      html: buildEmailLayout({
        eyebrow: `Booking #${info.bookingId} · Cancelled`,
        title: 'Your booking has been cancelled',
        intro: 'This slot has been released so other players can book it.',
        details: [
          ['Turf', `${info.turfName} (${info.turfArea})`],
          ['Match slot', `${info.date} (${info.slotLabel})`],
        ],
        ctaLabel: 'Browse Turfs',
        ctaUrl: `${env.CLIENT_URL}/turfs`,
      }),
    }),
    sendEmailSafe({
      to: info.ownerEmail,
      subject: `Booking cancelled by player: ${info.turfName} — ${info.date}`,
      html: buildEmailLayout({
        eyebrow: `Booking #${info.bookingId} · Cancelled`,
        title: `${info.playerName} cancelled a booking`,
        intro: `The slot at ${info.turfName} is now open again for other teams to book.`,
        details: [
          ['Player', `${info.playerName} (${info.playerEmail})`],
          ['Match slot', `${info.date} (${info.slotLabel})`],
        ],
        ctaLabel: 'Open Owner Dashboard',
        ctaUrl: `${env.CLIENT_URL}/dashboard/owner#owner-bookings`,
      }),
    }),
  ]);
}

/**
 * 5. Owner submitted a new feature request -> notify all admins.
 */
export async function sendFeatureRequestCreatedEmail(info: {
  requestId: number;
  ownerName: string;
  ownerEmail: string;
  requestType: 'turf' | 'profile';
  targetLabel: string;
  message: string;
}): Promise<void> {
  const adminEmails = await getAdminEmails();
  if (adminEmails.length === 0) return;

  await sendEmailSafe({
    to: adminEmails,
    subject: `New feature request from ${info.ownerName}: ${info.targetLabel}`,
    html: buildEmailLayout({
      eyebrow: `Feature Request #${info.requestId}`,
      title: `${info.ownerName} requested a featured spot`,
      intro: `A turf owner asked to feature their ${info.requestType === 'profile' ? 'owner profile' : 'turf listing'} on the homepage.`,
      details: [
        ['Owner', `${info.ownerName} (${info.ownerEmail})`],
        ['Target', info.targetLabel],
      ],
      quote: { label: 'Owner message', text: info.message },
      ctaLabel: 'Review Request',
      ctaUrl: `${env.CLIENT_URL}/dashboard/admin#admin-requests`,
    }),
  });
}

/**
 * 6. Owner <-> Admin conversation message notification.
 */
export async function sendRequestMessageEmail(info: {
  requestId: number;
  senderRole: 'owner' | 'admin';
  senderName: string;
  targetLabel: string;
  body: string;
  ownerEmail?: string;
}): Promise<void> {
  if (info.senderRole === 'owner') {
    const adminEmails = await getAdminEmails();
    if (adminEmails.length === 0) return;
    await sendEmailSafe({
      to: adminEmails,
      subject: `New message from ${info.senderName} (${info.targetLabel})`,
      html: buildEmailLayout({
        eyebrow: `Request #${info.requestId} · Owner Message`,
        title: `${info.senderName} sent you a message`,
        intro: 'Reply directly from your Admin Dashboard.',
        details: [['Regarding', info.targetLabel]],
        quote: { label: 'Message', text: info.body },
        ctaLabel: 'Reply in Admin Panel',
        ctaUrl: `${env.CLIENT_URL}/dashboard/admin#admin-requests`,
      }),
    });
    return;
  }

  if (!info.ownerEmail) return;
  await sendEmailSafe({
    to: info.ownerEmail,
    subject: `Admin replied to your feature request (${info.targetLabel})`,
    html: buildEmailLayout({
      eyebrow: `Request #${info.requestId} · Admin Reply`,
      title: 'The admin team replied to your request',
      intro: 'Open your Owner Dashboard to read the full conversation and send a follow-up.',
      details: [['Regarding', info.targetLabel]],
      quote: { label: 'Admin reply', text: info.body },
      ctaLabel: 'View Messages',
      ctaUrl: `${env.CLIENT_URL}/dashboard/owner#owner-featured`,
    }),
  });
}

/**
 * 7. Feature request approved or rejected -> notify the owner.
 */
export async function sendFeatureRequestStatusEmail(info: {
  requestId: number;
  ownerName: string;
  ownerEmail: string;
  targetLabel: string;
  status: 'Approved' | 'Rejected';
  adminNote?: string | null;
}): Promise<void> {
  const isApproved = info.status === 'Approved';
  await sendEmailSafe({
    to: info.ownerEmail,
    subject: isApproved
      ? `Approved! ${info.targetLabel} is now featured`
      : `Update on your feature request: ${info.targetLabel}`,
    html: buildEmailLayout({
      eyebrow: `Request #${info.requestId} · ${info.status}`,
      title: isApproved
        ? `Good news, ${info.ownerName}!`
        : `Update on your request for ${info.targetLabel}`,
      intro: isApproved
        ? `${info.targetLabel} is now live in the Featured section on the BookMyTurf homepage.`
        : 'Your feature request was not approved this time. You can message the admin from your dashboard if you have questions.',
      quote: info.adminNote
        ? { label: 'Admin note', text: info.adminNote }
        : undefined,
      ctaLabel: isApproved ? 'See Homepage' : 'Open Dashboard',
      ctaUrl: isApproved
        ? `${env.CLIENT_URL}/`
        : `${env.CLIENT_URL}/dashboard/owner#owner-featured`,
    }),
  });
}

/**
 * 8. Admin account update (role changed, blocked/unblocked, flagged/unflagged, featured/unfeatured).
 */
export async function sendAccountUpdateEmail(info: {
  userName: string;
  userEmail: string;
  title: string;
  intro: string;
  subject: string;
  note?: string | null;
  ctaLabel?: string;
  ctaUrl?: string;
}): Promise<void> {
  await sendEmailSafe({
    to: info.userEmail,
    subject: info.subject,
    html: buildEmailLayout({
      eyebrow: 'Account Update',
      title: info.title,
      intro: info.intro,
      quote: info.note ? { label: 'Note', text: info.note } : undefined,
      ctaLabel: info.ctaLabel || 'Open BookMyTurf',
      ctaUrl: info.ctaUrl || env.CLIENT_URL,
    }),
  });
}
