import type { ErrorRequestHandler } from 'express';
import { ZodError } from 'zod';
import type { AppConfig } from '../config/env';
import { AppError, ValidationError, isAppError } from '../utils/errors';
import type { Logger } from '../utils/logger';
import { redactSensitiveText } from '../utils/log-redaction';

interface ParsedHttpError extends Error {
  status?: number;
  statusCode?: number;
  type?: string;
  expose?: boolean;
}

function isParsedHttpError(error: unknown): error is ParsedHttpError {
  return error instanceof Error;
}

function normalizeError(error: unknown, isProduction: boolean): AppError {
  if (isAppError(error)) {
    return error;
  }

  if (error instanceof ZodError) {
    return new ValidationError(
      'The request contains invalid data',
      error.issues.map((issue) => ({
        field: issue.path.join('.'),
        message: issue.message,
      })),
    );
  }

  if (isParsedHttpError(error)) {
    if (error.type === 'entity.parse.failed') {
      return new AppError(400, 'INVALID_JSON', 'The request body is not valid JSON');
    }

    if (error.type === 'entity.too.large') {
      return new AppError(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large');
    }

    const status = error.status ?? error.statusCode;

    if (status && status >= 400 && status < 500) {
      return new AppError(
        status,
        'BAD_REQUEST',
        isProduction ? 'The request could not be processed' : error.message,
      );
    }
  }

  return new AppError(500, 'INTERNAL_SERVER_ERROR', 'An unexpected error occurred', {
    cause: error,
    expose: false,
  });
}

export function createErrorHandler(
  logger: Logger,
  config: Pick<AppConfig, 'isProduction'>,
): ErrorRequestHandler {
  return (error, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }

    const normalized = normalizeError(error, config.isProduction);
    const cause = (error as Error & { cause?: unknown })?.cause;
    const safeCause =
      cause === undefined
        ? undefined
        : cause instanceof Error
          ? {
              name: cause.name,
              message: redactSensitiveText(cause.message),
              ...(typeof (cause as Error & { code?: unknown }).code === 'string' ||
              typeof (cause as Error & { code?: unknown }).code === 'number'
                ? { code: redactSensitiveText(String((cause as Error & { code?: unknown }).code)) }
                : {}),
            }
          : typeof cause === 'object' && cause !== null
            ? Object.fromEntries(
                Object.entries(cause as Record<string, unknown>).map(([key, value]) => [
                  key,
                  typeof value === 'string'
                    ? redactSensitiveText(value)
                    : typeof value === 'number' || typeof value === 'boolean' || value === null
                      ? value
                      : redactSensitiveText(String(value)),
                ]),
              )
            : redactSensitiveText(String(cause));

    const safeError =
      error instanceof Error
        ? {
            name: error.name,
            message: redactSensitiveText(error.message),
            ...(error.stack ? { stack: redactSensitiveText(error.stack) } : {}),
            ...(typeof (error as Error & { code?: unknown }).code === 'string' ||
            typeof (error as Error & { code?: unknown }).code === 'number'
              ? {
                  code: redactSensitiveText(String((error as Error & { code?: unknown }).code)),
                }
              : {}),
            ...(safeCause !== undefined ? { cause: safeCause } : {}),
          }
        : {
            message: redactSensitiveText(String(error)),
            ...(safeCause !== undefined ? { cause: safeCause } : {}),
          };
    const context = {
      requestId: req.requestId,
      method: req.method,
      path: redactSensitiveText(req.originalUrl.split('?')[0] ?? req.originalUrl),
      statusCode: normalized.statusCode,
      code: normalized.code,
      error: safeError,
    };

    if (normalized.statusCode >= 500) {
      logger.error('request_error', context);
    } else {
      logger.warn('request_error', context);
    }

    const message =
      normalized.expose || !config.isProduction
        ? normalized.message
        : 'An unexpected error occurred';

    res.status(normalized.statusCode).json({
      success: false,
      error: {
        code: normalized.code,
        message,
        ...(normalized.details !== undefined ? { details: normalized.details } : {}),
        ...(normalized.requiredPermission !== undefined
          ? { requiredPermission: normalized.requiredPermission }
          : {}),
        requestId: req.requestId,
      },
    });
  };
}
