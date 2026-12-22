import { query } from '../db/index.js';
import type { BookingDTO, BookingRow } from '../types/index.js';

interface QueryRunner {
  query: typeof query;
}

/**
 * Mark unpaid Pending bookings older than 10 minutes as Cancelled.
 * Keeps the partial unique index free so other players can book the slot.
 */
export async function expirePendingBookings(runner: QueryRunner = { query }): Promise<void> {
  await runner.query(
    `UPDATE bookings
     SET status = 'Cancelled'
     WHERE status = 'Pending'
       AND created_at < NOW() - INTERVAL '10 minutes'`
  );
}

export function parsePositiveIntId(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function isValidCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parts = value.split('-').map(Number);
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  if (!year || !month || !day) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function formatHourLabel(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00 - ${String(hour + 1).padStart(2, '0')}:00`;
}

export function formatBookingRow(row: BookingRow): BookingDTO {
  return {
    ...row,
    amount: Number(row.amount),
    date: row.date instanceof Date ? row.date.toISOString().slice(0, 10) : row.date,
  };
}
