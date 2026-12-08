import crypto from 'node:crypto';
import { getDb, type DbExecutor } from '../db/client';
import { AppError } from '../middleware/errorHandler';

export const MAX_VERIFICATION_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/**
 * Verifies real image format from file magic bytes rather than trusting filename or headers alone.
 */
export function detectImageMimeFromMagicBytes(buf: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (buf.length < 12) return null;

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WebP: RIFF .... WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }

  return null;
}

export function validateVerificationImageBuffer(params: {
  buffer: Buffer;
  declaredMimeType?: string;
}): {
  storageKey: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  sizeBytes: number;
} {
  if (!Buffer.isBuffer(params.buffer) || params.buffer.length === 0) {
    throw new AppError(400, 'EMPTY_FILE', 'Uploaded photograph file is empty.');
  }
  if (params.buffer.length > MAX_VERIFICATION_IMAGE_BYTES) {
    throw new AppError(
      413,
      'FILE_TOO_LARGE',
      'Photograph exceeds the 5 MB maximum upload limit. Please compress or choose a smaller image.',
    );
  }

  const detectedMime = detectImageMimeFromMagicBytes(params.buffer);
  if (!detectedMime) {
    throw new AppError(
      400,
      'UNSUPPORTED_IMAGE_FORMAT',
      'Unsupported file format. Please upload a valid JPEG, PNG, or WebP photograph.',
    );
  }

  const normalizedDeclared = params.declaredMimeType?.split(';')[0]?.trim().toLowerCase();
  if (
    normalizedDeclared &&
    normalizedDeclared !== 'application/octet-stream' &&
    (!ALLOWED_MIME_TYPES.has(normalizedDeclared) || normalizedDeclared !== detectedMime)
  ) {
    throw new AppError(
      400,
      'MIME_MISMATCH',
      'Image content does not match declared file format. Upload a genuine JPEG, PNG, or WebP photo.',
    );
  }

  const ext = EXT_BY_MIME[detectedMime];
  const storageKey = `${crypto.randomUUID()}.${ext}`;

  return {
    storageKey,
    mimeType: detectedMime,
    sizeBytes: params.buffer.length,
  };
}

export async function saveVerificationImageBlob(
  params: {
    storageKey: string;
    mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
    buffer: Buffer;
  },
  executor?: DbExecutor,
): Promise<void> {
  const db = executor ?? getDb();
  await db.execute(
    `INSERT INTO business_verification_photo_blobs (storage_key, mime_type, size_bytes, data, created_at)
     VALUES ($1, $2, $3, $4, NOW())`,
    [params.storageKey, params.mimeType, params.buffer.length, params.buffer],
  );
}

export async function readVerificationImage(storageKey: string, executor?: DbExecutor): Promise<Buffer | null> {
  if (!/^[a-zA-Z0-9._-]+$/.test(storageKey)) {
    return null;
  }
  const db = executor ?? getDb();
  const row = await db.queryOne<{ data: Buffer | Uint8Array }>(
    'SELECT data FROM business_verification_photo_blobs WHERE storage_key = $1',
    [storageKey],
  );
  if (!row || !row.data) return null;
  return Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
}

export async function deleteVerificationImage(storageKey: string, executor?: DbExecutor): Promise<void> {
  try {
    const db = executor ?? getDb();
    await db.execute('DELETE FROM business_verification_photo_blobs WHERE storage_key = $1', [storageKey]);
  } catch {
    // Best-effort cleanup
  }
}
