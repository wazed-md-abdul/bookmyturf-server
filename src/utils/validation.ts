import type { ZodError } from 'zod';
import type { ValidationDetail } from '../types/index.js';

export function formatZodError(error: ZodError): ValidationDetail[] {
  return error.issues.map((issue) => ({
    field: issue.path.join('.'),
    message: issue.message,
  }));
}
