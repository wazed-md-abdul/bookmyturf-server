import { query } from '../db/index.js';

/**
 * Mark unpaid Pending bookings older than 10 minutes as Cancelled.
 * Keeps the partial unique index free so other players can book the slot.
 */
export async function expirePendingBookings(runner = { query }) {
  await runner.query(
    `UPDATE bookings
     SET status = 'Cancelled'
     WHERE status = 'Pending'
       AND created_at < NOW() - INTERVAL '10 minutes'`
  );
}

export function parsePositiveIntId(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function isValidCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function formatHourLabel(hour) {
  return `${String(hour).padStart(2, '0')}:00 - ${String(hour + 1).padStart(2, '0')}:00`;
}

export function formatBookingRow(row) {
  return {
    ...row,
    amount: Number(row.amount),
    ...(row.date instanceof Date
      ? { date: row.date.toISOString().slice(0, 10) }
      : {}),
  };
}
