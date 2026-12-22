import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db/index.js';
import { verifyRole, verifyToken } from '../middleware/auth.js';

const router = Router();

// Allowlist of sort options. User input only selects a key; SQL never uses user text.
const SORT_OPTIONS = {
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
  sort: z.enum(['newest', 'price_asc', 'price_desc', 'name_asc', 'name_desc']).default('newest'),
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

// Hardcoded column map for safe PATCH updates
const UPDATABLE_COLUMNS = {
  name: 'name',
  area: 'area',
  size: 'size',
  price_per_hour: 'price_per_hour',
  open_hour: 'open_hour',
  close_hour: 'close_hour',
  description: 'description',
  image_url: 'image_url',
};

function formatZodError(error) {
  return error.issues.map((issue) => ({
    field: issue.path.join('.'),
    message: issue.message,
  }));
}

function parsePositiveIntId(raw) {
  if (!/^\d+$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function isValidCalendarDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

// Escape LIKE wildcards so search text like "100%" is matched literally
function escapeLike(text) {
  return text.replace(/[\\%_]/g, '\\$&');
}

function formatHourLabel(hour) {
  const start = String(hour).padStart(2, '0');
  const end = String(hour + 1).padStart(2, '0');
  return `${start}:00 - ${end}:00`;
}

function formatTurf(row) {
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
    created_at: row.created_at,
  };
}

// GET /turfs?search=&area=&size=&sort=&page=&limit=
router.get('/', async (req, res, next) => {
  const parsed = listTurfsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Invalid query parameters.',
      details: formatZodError(parsed.error),
    });
  }

  const { search, area, size, sort, page, limit } = parsed.data;
  const conditions = [];
  const params = [];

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
    const countResult = await query(
      `SELECT COUNT(*)::int AS total
       FROM turfs t
       ${whereClause}`,
      params
    );
    const total = countResult.rows[0].total;

    const listParams = [...params, limit, offset];
    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;

    const listResult = await query(
      `SELECT t.id, t.owner_id, u.name AS owner_name, t.name, t.area, t.size,
              t.price_per_hour, t.open_hour, t.close_hour, t.description,
              t.image_url, t.created_at
       FROM turfs t
       JOIN users u ON u.id = t.owner_id
       ${whereClause}
       ORDER BY ${orderByClause}
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      listParams
    );

    return res.json({
      turfs: listResult.rows.map(formatTurf),
      pagination: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
    });
  } catch (err) {
    return next(err);
  }
});

// GET /turfs/:id
router.get('/:id', async (req, res, next) => {
  const turfId = parsePositiveIntId(req.params.id);
  if (!turfId) {
    return res.status(400).json({ error: 'Invalid turf ID.' });
  }

  try {
    const result = await query(
      `SELECT t.id, t.owner_id, u.name AS owner_name, t.name, t.area, t.size,
              t.price_per_hour, t.open_hour, t.close_hour, t.description,
              t.image_url, t.created_at
       FROM turfs t
       JOIN users u ON u.id = t.owner_id
       WHERE t.id = $1`,
      [turfId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Turf not found.' });
    }

    return res.json({ turf: formatTurf(result.rows[0]) });
  } catch (err) {
    return next(err);
  }
});

// GET /turfs/:id/slots?date=YYYY-MM-DD
router.get('/:id/slots', async (req, res, next) => {
  const turfId = parsePositiveIntId(req.params.id);
  if (!turfId) {
    return res.status(400).json({ error: 'Invalid turf ID.' });
  }

  const date = typeof req.query.date === 'string' ? req.query.date.trim() : '';
  if (!isValidCalendarDate(date)) {
    return res.status(400).json({ error: 'Please provide a valid date in YYYY-MM-DD format.' });
  }

  try {
    const turfResult = await query(
      `SELECT id, open_hour, close_hour, price_per_hour
       FROM turfs
       WHERE id = $1`,
      [turfId]
    );

    if (turfResult.rows.length === 0) {
      return res.status(404).json({ error: 'Turf not found.' });
    }

    const turf = turfResult.rows[0];

    // Treat unpaid Pending bookings older than 10 minutes as no longer blocking the slot
    const bookingResult = await query(
      `SELECT hour, status
       FROM bookings
       WHERE turf_id = $1
         AND date = $2
         AND (
           status IN ('Paid', 'Approved')
           OR (status = 'Pending' AND created_at >= NOW() - INTERVAL '10 minutes')
         )`,
      [turfId, date]
    );

    const bookedByHour = new Map();
    for (const row of bookingResult.rows) {
      bookedByHour.set(row.hour, row.status);
    }

    const slots = [];
    for (let hour = turf.open_hour; hour < turf.close_hour; hour++) {
      const bookingStatus = bookedByHour.get(hour) || null;
      slots.push({
        hour,
        label: formatHourLabel(hour),
        price: Number(turf.price_per_hour),
        available: bookingStatus === null,
        status: bookingStatus,
      });
    }

    return res.json({
      turf_id: turf.id,
      date,
      slots,
    });
  } catch (err) {
    return next(err);
  }
});

// POST /turfs (owner only)
router.post('/', verifyToken, verifyRole('owner'), async (req, res, next) => {
  const parsed = createTurfSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Validation failed.',
      details: formatZodError(parsed.error),
    });
  }

  const { name, area, size, price_per_hour, open_hour, close_hour, description, image_url } =
    parsed.data;

  try {
    const result = await query(
      `INSERT INTO turfs
         (owner_id, name, area, size, price_per_hour, open_hour, close_hour, description, image_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, owner_id, name, area, size, price_per_hour, open_hour, close_hour,
                 description, image_url, created_at`,
      [req.user.id, name, area, size, price_per_hour, open_hour, close_hour, description, image_url]
    );

    return res.status(201).json({ turf: formatTurf(result.rows[0]) });
  } catch (err) {
    return next(err);
  }
});

// PATCH /turfs/:id (owner only, own turf only)
router.patch('/:id', verifyToken, verifyRole('owner'), async (req, res, next) => {
  const turfId = parsePositiveIntId(req.params.id);
  if (!turfId) {
    return res.status(400).json({ error: 'Invalid turf ID.' });
  }

  const parsed = updateTurfSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Validation failed.',
      details: formatZodError(parsed.error),
    });
  }

  try {
    const existingResult = await query(
      `SELECT id, owner_id, open_hour, close_hour
       FROM turfs
       WHERE id = $1`,
      [turfId]
    );

    const existing = existingResult.rows[0];
    if (!existing) {
      return res.status(404).json({ error: 'Turf not found.' });
    }

    if (existing.owner_id !== req.user.id) {
      return res.status(403).json({ error: 'Forbidden: you can only update your own turfs.' });
    }

    const nextOpenHour = parsed.data.open_hour ?? existing.open_hour;
    const nextCloseHour = parsed.data.close_hour ?? existing.close_hour;
    if (nextCloseHour <= nextOpenHour) {
      return res.status(400).json({
        error: 'Validation failed.',
        details: [{ field: 'close_hour', message: 'close_hour must be greater than open_hour' }],
      });
    }

    const updates = [];
    const params = [];

    for (const [key, value] of Object.entries(parsed.data)) {
      if (value === undefined) continue;
      const column = UPDATABLE_COLUMNS[key];
      params.push(value);
      updates.push(`${column} = $${params.length}`);
    }

    params.push(turfId);
    const idIdx = params.length;

    const result = await query(
      `UPDATE turfs
       SET ${updates.join(', ')}
       WHERE id = $${idIdx}
       RETURNING id, owner_id, name, area, size, price_per_hour, open_hour, close_hour,
                 description, image_url, created_at`,
      params
    );

    return res.json({ turf: formatTurf(result.rows[0]) });
  } catch (err) {
    return next(err);
  }
});

// DELETE /turfs/:id (owner only, own turf only)
router.delete('/:id', verifyToken, verifyRole('owner'), async (req, res, next) => {
  const turfId = parsePositiveIntId(req.params.id);
  if (!turfId) {
    return res.status(400).json({ error: 'Invalid turf ID.' });
  }

  try {
    const existingResult = await query('SELECT id, owner_id FROM turfs WHERE id = $1', [turfId]);
    const existing = existingResult.rows[0];

    if (!existing) {
      return res.status(404).json({ error: 'Turf not found.' });
    }

    if (existing.owner_id !== req.user.id) {
      return res.status(403).json({ error: 'Forbidden: you can only delete your own turfs.' });
    }

    await query('DELETE FROM turfs WHERE id = $1 AND owner_id = $2', [turfId, req.user.id]);

    return res.json({ message: 'Turf deleted successfully.', id: turfId });
  } catch (err) {
    // 23001 = restrict_violation (ON DELETE RESTRICT), 23503 = foreign_key_violation
    if (err.code === '23001' || err.code === '23503') {
      return res.status(409).json({
        error: 'Cannot delete a turf that has existing bookings.',
      });
    }
    return next(err);
  }
});

export default router;
