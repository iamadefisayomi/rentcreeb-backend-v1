import { recordEvent } from '../lib/monitor';
import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { HttpError } from '../lib/errors';
import { logger } from '../lib/logger';
import { reportError } from '../lib/sentry';

export const notFoundHandler = (_req: Request, res: Response) =>
  res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } });

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  // Rejected before the multipart body was read (auth, phone check, bad field)? Drain it so the phone receives this
  // JSON error instead of a dropped connection — Android reports the latter as "Network request failed".
  if (!req.complete) req.resume();
  if (err instanceof ZodError)
    return res.status(422).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid input',
      details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) } });
  if (err instanceof HttpError) {
    // Outside services failing (Paystack, NIN provider, Zoho…) are worth knowing about; the caller's mistakes are not.
    if (err.status >= 500 && err.status !== 503) reportError(err, { method: req.method, path: req.path, userId: (req as any).user?.id, status: err.status, level: 'warning' });
    return res.status(err.status).json({ error: { code: err.code ?? 'ERROR', message: err.message, details: err.details } });
  }
  if ((err as any)?.code === 'LIMIT_FILE_SIZE')
    return res.status(413).json({ error: { code: 'FILE_TOO_LARGE', message: 'That photo is too large. Choose a smaller one.' } });
  // Request-body problems from express.json (bad JSON, a bare string, too large) are the caller's fault, not a 500.
  const bodyErr = (err as any)?.type as string | undefined;
  if (bodyErr === 'entity.parse.failed') return res.status(400).json({ error: { code: 'BAD_JSON', message: 'The request body is not valid JSON' } });
  if (bodyErr === 'entity.too.large') return res.status(413).json({ error: { code: 'TOO_LARGE', message: 'The request is too large' } });
  if (bodyErr && /^(encoding|charset)\.unsupported$|^request\.(aborted|size\.invalid)$|^stream\.encoding\.set$/.test(bodyErr))
    return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'The request body could not be read' } });
  if ((err as any)?.name === 'MulterError')
    return res.status(400).json({ error: { code: 'BAD_UPLOAD', message: (err as any).code === 'LIMIT_FILE_COUNT' ? 'You can upload up to 10 files at once' : 'Upload could not be read' } });
  logger.error({ err, path: req.path }, 'unhandled error');
  recordEvent('unhandled_error');
  reportError(err, { method: req.method, path: req.path, userId: (req as any).user?.id, status: 500 });
  res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong' } });
}
