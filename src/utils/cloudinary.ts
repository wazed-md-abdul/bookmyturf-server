import { v2 as cloudinary, type UploadApiResponse } from 'cloudinary';
import { env } from '../config/env.js';

let configured = false;

export function isCloudinaryConfigured(): boolean {
  return Boolean(
    env.CLOUDINARY_CLOUD_NAME &&
      env.CLOUDINARY_API_KEY &&
      env.CLOUDINARY_API_SECRET
  );
}

function ensureConfigured(): void {
  if (!configured && isCloudinaryConfigured()) {
    cloudinary.config({
      cloud_name: env.CLOUDINARY_CLOUD_NAME,
      api_key: env.CLOUDINARY_API_KEY,
      api_secret: env.CLOUDINARY_API_SECRET,
      secure: true,
    });
    configured = true;
  }
}

export interface UploadedCloudinaryImage {
  url: string;
  publicId: string;
}

/**
 * Upload an image buffer to Cloudinary and automatically convert it to optimized WebP.
 */
export function uploadImageBufferToWebp(
  buffer: Buffer,
  options: {
    folder: string;
    isAvatar?: boolean;
  }
): Promise<UploadedCloudinaryImage> {
  if (!isCloudinaryConfigured()) {
    return Promise.reject(
      new Error(
        'Cloudinary is not configured. Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET in server/.env.'
      )
    );
  }

  ensureConfigured();

  const transformation = options.isAvatar
    ? [{ width: 512, height: 512, crop: 'fill', gravity: 'face', quality: 'auto:good' }]
    : [{ width: 1600, crop: 'limit', quality: 'auto:good' }];

  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: options.folder,
        resource_type: 'image',
        format: 'webp',
        transformation,
      },
      (err: unknown, result: UploadApiResponse | undefined) => {
        if (err || !result?.secure_url || !result.public_id) {
          reject(err instanceof Error ? err : new Error('Cloudinary upload failed.'));
          return;
        }
        resolve({
          url: result.secure_url,
          publicId: result.public_id,
        });
      }
    );

    stream.end(buffer);
  });
}

/**
 * Safely delete an asset from Cloudinary. Never throws if already missing.
 */
export async function deleteCloudinaryAsset(
  publicId: string | null | undefined
): Promise<void> {
  if (!publicId || !isCloudinaryConfigured()) return;
  ensureConfigured();
  try {
    await cloudinary.uploader.destroy(publicId, { resource_type: 'image' });
  } catch (err) {
    console.warn(`Could not delete Cloudinary asset "${publicId}":`, err);
  }
}
