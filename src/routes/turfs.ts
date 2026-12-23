import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { query } from '../db/index.js';
import { verifyRole, verifyToken } from '../middleware/auth.js';
import { isPgErrorWithCode } from '../middleware/errorHandler.js';
import {
  SORT_KEYS,
  type BookingStatus,
  type TurfDTO,
  type TurfRow,
  type TurfSlot,
  type TurfSortKey,
} from '../types/index.js';
import {
  formatHourLabel,
  isValidCalendarDate,
  parsePositiveIntId,
} from '../utils/bookings.js';
import { formatZodError } from '../utils/validation.js';

const router = Router();

// Allowlist of sort options. User input only selects a key; SQL never uses user text.
const SORT_OPTIONS: Record<TurfSortKey, string> = {
  newest: 't.created_at DESC, t.id DESC',
  price_asc: 't.price_per_hour ASC, t.id ASC',
  price_desc: 't.price_per_hour DESC, t.id DESC',
  name_asc: 't.name ASC, t.id ASC',
  name_desc: 't.name DESC, t.id DESC',
};

const safeImageUrlSchema = z
  .string()
  .trim()
  .refine(
    (value) => {
      if (value === '') return true;
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'image_url must be a valid http or https URL' }
  )
  .transform((value) => (value === '' ? null : value));

const listTurfsQuerySchema = z.object({
  search: z.string().trim().max(100).optional(),
  area: z.string().trim().max(100).optional(),
  size: z.string().trim().max(50).optional(),
  sort: z.enum(SORT_KEYS).default('newest'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(12),
});

const createTurfSchema = z
  .object({
    name: z.string().trim().min(2, 'Name must be at least 2 characters').max(150),
    area: z.string().trim().min(2, 'Area must be at least 2 characters').max(100),
    size: z.string().trim().min(2, 'Size must be at least 2 characters').max(50),
    price_per_hour: z.coerce.number().finite().min(0, 'Price must be 0 or greater').max(1000000),
    open_hour: z.coerce.number().int().min(0).max(23),
    close_hour: z.coerce.number().int().min(1).max(24),
    description: z.string().trim().max(2000).optional().default(''),
    image_url: safeImageUrlSchema.nullable().optional().default(null),
  })
  .refine((data) => data.close_hour > data.open_hour, {
    message: 'close_hour must be greater than open_hour',
    path: ['close_hour'],
  });

const updateTurfSchema = z
  .object({
    name: z.string().trim().min(2).max(150).optional(),
    area: z.string().trim().min(2).max(100).optional(),
    size: z.string().trim().min(2).max(50).optional(),
    price_per_hour: z.coerce.number().finite().min(0).max(1000000).optional(),
    open_hour: z.coerce.number().int().min(0).max(23).optional(),
    close_hour: z.coerce.number().int().min(1).max(24).optional(),
    description: z.string().trim().max(2000).optional(),
    image_url: safeImageUrlSchema.nullable().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'Provide at least one field to update',
  });

type UpdatableField = keyof z.infer<typeof updateTurfSchema>;

// Hardcoded column map for safe PATCH updates
const UPDATABLE_COLUMNS: Record<UpdatableField, string> = {
  name: 'name',
  area: 'area',
  size: 'size',
  price_per_hour: 'price_per_hour',
  open_hour: 'open_hour',
  close_hour: 'close_hour',
  description: 'description',
  image_url: 'image_url',
};

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, '\\$&');
}

function formatTurf(row: TurfRow): TurfDTO {
  return {
    id: row.id,
    owner_id: row.owner_id,
    ...(row.owner_name !== undefined ? { owner_name: row.owner_name } : {}),
    name: row.name,
    area: row.area,
    size: row.size,
    price_per_hour: Number(row.price_per_hour),
    open_hour: row.open_hour,
    close_hour: row.close_hour,
    description: row.description,
    image_url: row.image_url,
    is_featured: Boolean(row.is_featured),
    featured_at: row.featured_at ?? null,
    created_at: row.created_at,
  };
}

// GET /turfs?search=&area=&size=&sort=&page=&limit=
router.get('/', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const parsed = listTurfsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Invalid query parameters.',
      details: formatZodError(parsed.error),
    });
    return;
  }

  const { search, area, size, sort, page, limit } = parsed.data;
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (search) {
    params.push(`%${escapeLike(search)}%`);
    const idx = params.length;
    conditions.push(
      `(t.name ILIKE $${idx} ESCAPE '\\' OR t.area ILIKE $${idx} ESCAPE '\\' OR t.description ILIKE $${idx} ESCAPE '\\')`
    );
  }

  if (area) {
    params.push(area);
    conditions.push(`LOWER(t.area) = LOWER($${params.length})`);
  }

  if (size) {
    params.push(size);
    conditions.push(`LOWER(t.size) = LOWER($${params.length})`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const orderByClause = SORT_OPTIONS[sort];
  const offset = (page - 1) * limit;

  try {
    const countResult = await query<{ total: number }>(
      `SELECT COUNT(*)::int AS total
       FROM turfs t
       ${whereClause}`,
      params
    );
    const total = countResult.rows[0]?.total ?? 0;

    const listParams = [...params, limit, offset];
    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;

    const listResult = await query<TurfRow>(
      `SELECT t.id, t.owner_id, u.name AS owner_name, t.name, t.area, t.size,
              t.price_per_hour, t.open_hour, t.close_hour, t.description,
              t.image_url, t.is_featured, t.featured_at, t.created_at
       FROM turfs t
       JOIN users u ON u.id = t.owner_id
       ${whereClause}
       ORDER BY ${orderByClause}
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      listParams
    );

    res.json({
      turfs: listResult.rows.map(formatTurf),
      pagination: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
    });
  } catch (err) {
    next(err);
  }
});

// GET /turfs/featured — public homepage featured turfs & featured owners chosen by admin
router.get('/featured', async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const turfsResult = await query<TurfRow>(
      `SELECT t.id, t.owner_id, u.name AS owner_name, t.name, t.area, t.size,
              t.price_per_hour, t.open_hour, t.close_hour, t.description,
              t.image_url, t.is_featured, t.featured_at, t.created_at
       FROM turfs t
       JOIN users u ON u.id = t.owner_id
       WHERE t.is_featured = TRUE
       ORDER BY t.featured_at DESC NULLS LAST, t.id DESC`
    );

    const ownersResult = await query<{
      id: number;
      name: string;
      avatar_url: string | null;
      city: string | null;
      business_name: string | null;
      bio: string;
      turf_count: number;
    }>(
      `SELECT u.id, u.name, u.avatar_url, u.city, u.business_name, u.bio,
              COUNT(t.id)::int AS turf_count
       FROM users u
       LEFT JOIN turfs t ON t.owner_id = u.id
       WHERE u.role = 'owner' AND u.is_featured = TRUE AND u.is_blocked = FALSE
       GROUP BY u.id
       ORDER BY u.name ASC`
    );

    res.json({
      turfs: turfsResult.rows.map(formatTurf),
      owners: ownersResult.rows,
    });
  } catch (err) {
    next(err);
  }
});

// GET /turfs/:id
router.get('/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const turfId = parsePositiveIntId(req.params.id);
  if (!turfId) {
    res.status(400).json({ error: 'Invalid turf ID.' });
    return;
  }

  try {
    const result = await query<TurfRow>(
      `SELECT t.id, t.owner_id, u.name AS owner_name, t.name, t.area, t.size,
              t.price_per_hour, t.open_hour, t.close_hour, t.description,
              t.image_url, t.is_featured, t.featured_at, t.created_at
       FROM turfs t
       JOIN users u ON u.id = t.owner_id
       WHERE t.id = $1`,
      [turfId]
    );

    const turf = result.rows[0];
    if (!turf) {
      res.status(404).json({ error: 'Turf not found.' });
      return;
    }

    res.json({ turf: formatTurf(turf) });
  } catch (err) {
    next(err);
  }
});

// GET /turfs/:id/slots?date=YYYY-MM-DD
router.get('/:id/slots', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const turfId = parsePositiveIntId(req.params.id);
  if (!turfId) {
    res.status(400).json({ error: 'Invalid turf ID.' });
    return;
  }

  const rawDate = typeof req.query.date === 'string' ? req.query.date.trim() : '';
  if (!isValidCalendarDate(rawDate)) {
    res.status(400).json({ error: 'Please provide a valid date in YYYY-MM-DD format.' });
    return;
  }

  try {
    const turfResult = await query<{
      id: number;
      open_hour: number;
      close_hour: number;
      price_per_hour: string;
    }>(
      `SELECT id, open_hour, close_hour, price_per_hour
       FROM turfs
       WHERE id = $1`,
      [turfId]
    );

    const turf = turfResult.rows[0];
    if (!turf) {
      res.status(404).json({ error: 'Turf not found.' });
      return;
    }

    // Treat unpaid Pending bookings older than 10 minutes as no longer blocking the slot
    const bookingResult = await query<{ hour: number; status: BookingStatus }>(
      `SELECT hour, status
       FROM bookings
       WHERE turf_id = $1
         AND date = $2
         AND (
           status IN ('Paid', 'Approved')
           OR (status = 'Pending' AND created_at >= NOW() - INTERVAL '10 minutes')
         )`,
      [turfId, rawDate]
    );

    const bookedByHour = new Map<number, BookingStatus>();
    for (const row of bookingResult.rows) {
      bookedByHour.set(row.hour, row.status);
    }

    const slots: TurfSlot[] = [];
    for (let hour = turf.open_hour; hour < turf.close_hour; hour++) {
      const bookingStatus = bookedByHour.get(hour) ?? null;
      slots.push({
        hour,
        label: formatHourLabel(hour),
        price: Number(turf.price_per_hour),
        available: bookingStatus === null,
        status: bookingStatus,
      });
    }

    res.json({
      turf_id: turf.id,
      date: rawDate,
      slots,
    });
  } catch (err) {
    next(err);
  }
});

// POST /turfs (owner only)
router.post(
  '/',
  verifyToken,
  verifyRole('owner'),
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    const parsed = createTurfSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Validation failed.',
        details: formatZodError(parsed.error),
      });
      return;
    }

    const { name, area, size, price_per_hour, open_hour, close_hour, description, image_url } =
      parsed.data;

    try {
      const result = await query<TurfRow>(
        `INSERT INTO turfs
           (owner_id, name, area, size, price_per_hour, open_hour, close_hour, description, image_url)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id, owner_id, name, area, size, price_per_hour, open_hour, close_hour,
                   description, image_url, created_at`,
        [
          req.user.id,
          name,
          area,
          size,
          price_per_hour,
          open_hour,
          close_hour,
          description,
          image_url,
        ]
      );

      const turf = result.rows[0];
      if (!turf) {
        res.status(500).json({ error: 'Failed to create turf.' });
        return;
      }

      res.status(201).json({ turf: formatTurf(turf) });
    } catch (err) {
      next(err);
    }
  }
);

// PATCH /turfs/:id (owner only, own turf only)
router.patch(
  '/:id',
  verifyToken,
  verifyRole('owner'),
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    const turfId = parsePositiveIntId(req.params.id);
    if (!turfId) {
      res.status(400).json({ error: 'Invalid turf ID.' });
      return;
    }

    const parsed = updateTurfSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Validation failed.',
        details: formatZodError(parsed.error),
      });
      return;
    }

    try {
      const existingResult = await query<{
        id: number;
        owner_id: number;
        open_hour: number;
        close_hour: number;
      }>(
        `SELECT id, owner_id, open_hour, close_hour
         FROM turfs
         WHERE id = $1`,
        [turfId]
      );

      const existing = existingResult.rows[0];
      if (!existing) {
        res.status(404).json({ error: 'Turf not found.' });
        return;
      }

      if (existing.owner_id !== req.user.id) {
        res.status(403).json({ error: 'Forbidden: you can only update your own turfs.' });
        return;
      }

      const nextOpenHour = parsed.data.open_hour ?? existing.open_hour;
      const nextCloseHour = parsed.data.close_hour ?? existing.close_hour;
      if (nextCloseHour <= nextOpenHour) {
        res.status(400).json({
          error: 'Validation failed.',
          details: [{ field: 'close_hour', message: 'close_hour must be greater than open_hour' }],
        });
        return;
      }

      const updates: string[] = [];
      const params: unknown[] = [];

      for (const key of Object.keys(parsed.data) as UpdatableField[]) {
        const value = parsed.data[key];
        if (value === undefined) continue;
        const column = UPDATABLE_COLUMNS[key];
        params.push(value);
        updates.push(`${column} = $${params.length}`);
      }

      params.push(turfId);
      const idIdx = params.length;

      const result = await query<TurfRow>(
        `UPDATE turfs
         SET ${updates.join(', ')}
         WHERE id = $${idIdx}
         RETURNING id, owner_id, name, area, size, price_per_hour, open_hour, close_hour,
                   description, image_url, created_at`,
        params
      );

      const updated = result.rows[0];
      if (!updated) {
        res.status(404).json({ error: 'Turf not found.' });
        return;
      }

      res.json({ turf: formatTurf(updated) });
    } catch (err) {
      next(err);
    }
  }
);

// DELETE /turfs/:id (owner only, own turf only)
router.delete(
  '/:id',
  verifyToken,
  verifyRole('owner'),
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    const turfId = parsePositiveIntId(req.params.id);
    if (!turfId) {
      res.status(400).json({ error: 'Invalid turf ID.' });
      return;
    }

    try {
      const existingResult = await query<{ id: number; owner_id: number }>(
        'SELECT id, owner_id FROM turfs WHERE id = $1',
        [turfId]
      );
      const existing = existingResult.rows[0];

      if (!existing) {
        res.status(404).json({ error: 'Turf not found.' });
        return;
      }

      if (existing.owner_id !== req.user.id) {
        res.status(403).json({ error: 'Forbidden: you can only delete your own turfs.' });
        return;
      }

      await query('DELETE FROM turfs WHERE id = $1 AND owner_id = $2', [turfId, req.user.id]);

      res.json({ message: 'Turf deleted successfully.', id: turfId });
    } catch (err) {
      // 23001 = restrict_violation (ON DELETE RESTRICT), 23503 = foreign_key_violation
      if (isPgErrorWithCode(err, '23001') || isPgErrorWithCode(err, '23503')) {
        res.status(409).json({
          error: 'Cannot delete a turf that has existing bookings.',
        });
        return;
      }
      next(err);
    }
  }
);

export default router;
