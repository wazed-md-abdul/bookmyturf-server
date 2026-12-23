import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { query, pool } from '../db/index.js';
import { verifyRole, verifyToken } from '../middleware/auth.js';
import { isPgErrorWithCode } from '../middleware/errorHandler.js';
import { imageUpload } from '../middleware/upload.js';
import {
  SORT_KEYS,
  type BookingStatus,
  type TurfDTO,
  type TurfImageDTO,
  type TurfRow,
  type TurfSlot,
  type TurfSortKey,
} from '../types/index.js';
import {
  deleteCloudinaryAsset,
  isCloudinaryConfigured,
  uploadImageBufferToWebp,
} from '../utils/cloudinary.js';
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

const optionalCoordSchema = (min: number, max: number, label: string) =>
  z.preprocess(
    (value) => (value === '' || value === undefined ? null : value),
    z.coerce
      .number()
      .finite(`${label} must be a valid number`)
      .min(min, `${label} must be between ${min} and ${max}`)
      .max(max, `${label} must be between ${min} and ${max}`)
      .nullable()
  );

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
    location_address: z.string().trim().max(300).nullable().optional().default(null),
    latitude: optionalCoordSchema(-90, 90, 'Latitude').optional().default(null),
    longitude: optionalCoordSchema(-180, 180, 'Longitude').optional().default(null),
  })
  .refine((data) => data.close_hour > data.open_hour, {
    message: 'close_hour must be greater than open_hour',
    path: ['close_hour'],
  })
  .refine(
    (data) =>
      (data.latitude === null && data.longitude === null) ||
      (data.latitude !== null && data.longitude !== null),
    {
      message: 'Provide both latitude and longitude, or leave both empty.',
      path: ['latitude'],
    }
  );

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
    location_address: z.string().trim().max(300).nullable().optional(),
    latitude: optionalCoordSchema(-90, 90, 'Latitude').optional(),
    longitude: optionalCoordSchema(-180, 180, 'Longitude').optional(),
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
  location_address: 'location_address',
  latitude: 'latitude',
  longitude: 'longitude',
};

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, '\\$&');
}

async function getTurfImages(turfId: number): Promise<TurfImageDTO[]> {
  const res = await query<TurfImageDTO>(
    `SELECT id, turf_id, url, public_id, sort_order, created_at
     FROM turf_images
     WHERE turf_id = $1
     ORDER BY sort_order ASC, id ASC`,
    [turfId]
  );
  return res.rows;
}

/**
 * Keep turfs.image_url synced to the first image in turf_images so listing cards
 * always show the owner's chosen #1 cover photo.
 */
async function syncTurfCoverImage(turfId: number): Promise<void> {
  const firstRes = await query<{ url: string }>(
    `SELECT url
     FROM turf_images
     WHERE turf_id = $1
     ORDER BY sort_order ASC, id ASC
     LIMIT 1`,
    [turfId]
  );
  const coverUrl = firstRes.rows[0]?.url ?? null;
  await query('UPDATE turfs SET image_url = $1 WHERE id = $2', [coverUrl, turfId]);
}

const reorderImagesSchema = z.object({
  imageIds: z
    .array(z.coerce.number().int().positive())
    .min(1, 'Provide at least one image ID'),
});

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
    location_address: row.location_address ?? null,
    latitude:
      row.latitude === null || row.latitude === undefined
        ? null
        : Number(row.latitude),
    longitude:
      row.longitude === null || row.longitude === undefined
        ? null
        : Number(row.longitude),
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
              t.image_url, t.location_address, t.latitude, t.longitude,
              t.is_featured, t.featured_at, t.created_at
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

    const images = await getTurfImages(turf.id);
    res.json({ turf: { ...formatTurf(turf), images } });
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

    const {
      name,
      area,
      size,
      price_per_hour,
      open_hour,
      close_hour,
      description,
      image_url,
      location_address,
      latitude,
      longitude,
    } = parsed.data;

    try {
      const result = await query<TurfRow>(
        `INSERT INTO turfs
           (owner_id, name, area, size, price_per_hour, open_hour, close_hour, description, image_url, location_address, latitude, longitude)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING id, owner_id, name, area, size, price_per_hour, open_hour, close_hour,
                   description, image_url, location_address, latitude, longitude, created_at`,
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
          location_address || null,
          latitude,
          longitude,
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
                   description, image_url, location_address, latitude, longitude, created_at`,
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

      const imgsRes = await query<{ public_id: string }>(
        'SELECT public_id FROM turf_images WHERE turf_id = $1',
        [turfId]
      );

      await query('DELETE FROM turfs WHERE id = $1 AND owner_id = $2', [turfId, req.user.id]);

      // Remove deleted turf's images from Cloudinary after DB delete succeeds
      for (const img of imgsRes.rows) {
        await deleteCloudinaryAsset(img.public_id);
      }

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

// POST /turfs/:id/images — upload multiple images for a turf via Cloudinary (auto WebP)
router.post(
  '/:id/images',
  verifyToken,
  verifyRole('owner'),
  imageUpload.array('images', 10),
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    if (!isCloudinaryConfigured()) {
      res.status(503).json({
        error:
          'Cloudinary is not configured yet. Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET in server/.env.',
      });
      return;
    }

    const turfId = parsePositiveIntId(req.params.id);
    if (!turfId) {
      res.status(400).json({ error: 'Invalid turf ID.' });
      return;
    }

    const files = Array.isArray(req.files) ? req.files : [];
    if (files.length === 0) {
      res.status(400).json({ error: 'Please select at least one image to upload.' });
      return;
    }

    try {
      const turfRes = await query<{ id: number; owner_id: number }>(
        'SELECT id, owner_id FROM turfs WHERE id = $1',
        [turfId]
      );
      const turf = turfRes.rows[0];
      if (!turf) {
        res.status(404).json({ error: 'Turf not found.' });
        return;
      }
      if (turf.owner_id !== req.user.id) {
        res.status(403).json({ error: 'Forbidden: you can only manage images for your own turfs.' });
        return;
      }

      const maxOrderRes = await query<{ max_order: number }>(
        'SELECT COALESCE(MAX(sort_order), -1)::int AS max_order FROM turf_images WHERE turf_id = $1',
        [turfId]
      );
      let nextOrder = (maxOrderRes.rows[0]?.max_order ?? -1) + 1;

      const uploadedAssets = await Promise.all(
        files.map((file) =>
          uploadImageBufferToWebp(file.buffer, {
            folder: `bookmyturf/turfs/${turfId}`,
          })
        )
      );

      for (const asset of uploadedAssets) {
        await query(
          `INSERT INTO turf_images (turf_id, url, public_id, sort_order)
           VALUES ($1, $2, $3, $4)`,
          [turfId, asset.url, asset.publicId, nextOrder]
        );
        nextOrder += 1;
      }

      await syncTurfCoverImage(turfId);
      const images = await getTurfImages(turfId);

      res.status(201).json({ images });
    } catch (err) {
      next(err);
    }
  }
);

// PATCH /turfs/:id/images/reorder — reorder gallery images (first image becomes cover)
router.patch(
  '/:id/images/reorder',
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

    const parsed = reorderImagesSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Validation failed.',
        details: formatZodError(parsed.error),
      });
      return;
    }

    const { imageIds } = parsed.data;
    const uniqueIds = new Set(imageIds);
    if (uniqueIds.size !== imageIds.length) {
      res.status(400).json({ error: 'imageIds must not contain duplicates.' });
      return;
    }

    try {
      const turfRes = await query<{ id: number; owner_id: number }>(
        'SELECT id, owner_id FROM turfs WHERE id = $1',
        [turfId]
      );
      const turf = turfRes.rows[0];
      if (!turf) {
        res.status(404).json({ error: 'Turf not found.' });
        return;
      }
      if (turf.owner_id !== req.user.id) {
        res.status(403).json({ error: 'Forbidden: you can only reorder images for your own turfs.' });
        return;
      }

      const existingRes = await query<{ id: number }>(
        'SELECT id FROM turf_images WHERE turf_id = $1',
        [turfId]
      );
      const existingIds = new Set(existingRes.rows.map((row) => row.id));

      if (
        existingIds.size !== imageIds.length ||
        !imageIds.every((id) => existingIds.has(id))
      ) {
        res.status(400).json({
          error: 'imageIds must include every image currently belonging to this turf.',
        });
        return;
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (let idx = 0; idx < imageIds.length; idx += 1) {
          await client.query(
            `UPDATE turf_images SET sort_order = $1 WHERE id = $2 AND turf_id = $3`,
            [idx, imageIds[idx], turfId]
          );
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      await syncTurfCoverImage(turfId);
      const images = await getTurfImages(turfId);

      res.json({ images });
    } catch (err) {
      next(err);
    }
  }
);

// DELETE /turfs/:id/images/:imageId — delete an image from both DB and Cloudinary
router.delete(
  '/:id/images/:imageId',
  verifyToken,
  verifyRole('owner'),
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    const turfId = parsePositiveIntId(req.params.id);
    const imageId = parsePositiveIntId(req.params.imageId);
    if (!turfId || !imageId) {
      res.status(400).json({ error: 'Invalid turf or image ID.' });
      return;
    }

    try {
      const turfRes = await query<{ id: number; owner_id: number }>(
        'SELECT id, owner_id FROM turfs WHERE id = $1',
        [turfId]
      );
      const turf = turfRes.rows[0];
      if (!turf) {
        res.status(404).json({ error: 'Turf not found.' });
        return;
      }
      if (turf.owner_id !== req.user.id) {
        res.status(403).json({ error: 'Forbidden: you can only delete images for your own turfs.' });
        return;
      }

      const deletedRes = await query<{ id: number; public_id: string }>(
        `DELETE FROM turf_images
         WHERE id = $1 AND turf_id = $2
         RETURNING id, public_id`,
        [imageId, turfId]
      );
      const deleted = deletedRes.rows[0];
      if (!deleted) {
        res.status(404).json({ error: 'Image not found.' });
        return;
      }

      await deleteCloudinaryAsset(deleted.public_id);

      // Re-index remaining images cleanly (0, 1, 2, ...)
      const remaining = await getTurfImages(turfId);
      for (let idx = 0; idx < remaining.length; idx += 1) {
        if (remaining[idx]!.sort_order !== idx) {
          await query('UPDATE turf_images SET sort_order = $1 WHERE id = $2', [
            idx,
            remaining[idx]!.id,
          ]);
        }
      }

      await syncTurfCoverImage(turfId);
      const images = await getTurfImages(turfId);

      res.json({ images });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
