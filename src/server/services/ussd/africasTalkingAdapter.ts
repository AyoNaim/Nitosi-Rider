import crypto from 'node:crypto';
import type { Request } from 'express';
import type { NormalizedUssdRequest } from './types';
import { AppError, ForbiddenError, UnauthorizedError } from '../../middleware/errorHandler';

export function normalizeNigerianPhone(raw: string): string {
  const digits = raw.replace(/[^\d]/g, '');
  if (!digits || digits.length < 10 || digits.length > 15) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid Nigerian phone number format.');
  }

  if (digits.startsWith('234') && digits.length === 13) {
    return `+${digits}`;
  }
  if (digits.startsWith('0') && digits.length === 11) {
    return `+234${digits.slice(1)}`;
  }
  if (digits.length === 10 && /^[789]/.test(digits)) {
    return `+234${digits}`;
  }
  return `+${digits}`;
}

export function maskPhoneForLog(normalizedPhone: string): string {
  if (normalizedPhone.length <= 6) return '***';
  return `${normalizedPhone.slice(0, 5)}***${normalizedPhone.slice(-4)}`;
}

function timingSafeMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function verifyAfricasTalkingRequest(req: Request, serviceCode: string): void {
  const allowedServiceCode = process.env.USSD_SERVICE_CODE?.trim();
  if (allowedServiceCode && serviceCode.trim() !== allowedServiceCode) {
    throw new ForbiddenError('Unrecognized USSD service code.');
  }

  const configuredSecret = process.env.USSD_CALLBACK_SECRET?.trim();
  const configuredAtApiKey = process.env.AT_API_KEY?.trim();

  const headerSecret =
    (req.headers['x-ussd-callback-secret'] as string | undefined)?.trim() ||
    (req.headers['x-callback-secret'] as string | undefined)?.trim() ||
    ((req.headers.authorization as string | undefined)?.startsWith('Bearer ')
      ? (req.headers.authorization as string).slice(7).trim()
      : '');
  const atApiKeyHeader =
    (req.headers['apikey'] as string | undefined)?.trim() ||
    (req.headers['x-at-apikey'] as string | undefined)?.trim() ||
    '';

  if (configuredSecret) {
    if (!headerSecret || !timingSafeMatch(configuredSecret, headerSecret)) {
      throw new UnauthorizedError('Invalid or missing USSD callback secret.');
    }
    return;
  }

  if (process.env.NODE_ENV === 'production') {
    if (!configuredAtApiKey || !atApiKeyHeader || !timingSafeMatch(configuredAtApiKey, atApiKeyHeader)) {
      throw new UnauthorizedError('Production USSD callbacks require configured callback authentication.');
    }
  }
}

export function parseAfricasTalkingCallback(body: Record<string, unknown>): NormalizedUssdRequest {
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  const serviceCode = typeof body.serviceCode === 'string' ? body.serviceCode.trim() : '';
  const phoneNumberRaw = typeof body.phoneNumber === 'string' ? body.phoneNumber.trim() : '';
  const networkCode = typeof body.networkCode === 'string' ? body.networkCode.trim() : '';
  const rawText = typeof body.text === 'string' ? body.text : '';

  if (!sessionId || sessionId.length < 2 || sessionId.length > 128) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Missing or invalid USSD sessionId.');
  }
  if (!serviceCode || !serviceCode.startsWith('*') || !serviceCode.endsWith('#')) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Missing or invalid USSD serviceCode.');
  }
  if (!phoneNumberRaw) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Missing USSD phoneNumber.');
  }

  const phoneNumberNormalized = normalizeNigerianPhone(phoneNumberRaw);
  const tokens = rawText === '' ? [] : rawText.split('*').map((t) => t.trim());
  const inputSeq = tokens.length;
  const latestInput = tokens.length > 0 ? tokens[tokens.length - 1] : '';

  return {
    provider: 'AFRICAS_TALKING',
    sessionId,
    serviceCode,
    phoneNumberRaw,
    phoneNumberNormalized,
    networkCode,
    rawText,
    tokens,
    inputSeq,
    latestInput,
  };
}

export function formatAfricasTalkingResponse(action: 'CON' | 'END', message: string): string {
  const cleaned = message.trim().slice(0, 480);
  return `${action} ${cleaned}`;
}
