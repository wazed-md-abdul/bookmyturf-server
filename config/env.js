import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(5000),
  SERVER_URL: z.string().url('SERVER_URL must be a valid URL').optional(),
  CLIENT_URL: z.string().url('CLIENT_URL must be a valid URL'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  DATABASE_SSL: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters long'),
  JWT_EXPIRES_IN: z.string().min(1).default('7d'),
  GOOGLE_CLIENT_ID: z.string().optional().default(''),
  SSLCOMMERZ_STORE_ID: z.string().optional().default(''),
  SSLCOMMERZ_STORE_PASSWD: z.string().optional().default(''),
  SSLCOMMERZ_IS_LIVE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment variables:');
  for (const issue of parsed.error.issues) {
    console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}

// Store normalized origins without trailing slash for exact CORS / CSRF checks
const normalizedClientUrl = new URL(parsed.data.CLIENT_URL).origin;
const normalizedServerUrl = parsed.data.SERVER_URL
  ? new URL(parsed.data.SERVER_URL).origin
  : `http://localhost:${parsed.data.PORT}`;

export const env = {
  ...parsed.data,
  CLIENT_URL: normalizedClientUrl,
  SERVER_URL: normalizedServerUrl,
  IS_PRODUCTION: parsed.data.NODE_ENV === 'production',
};
