import { z } from 'zod';

export const ERROR_CODES = {
  CLIENT_OFFLINE: 'CLIENT_OFFLINE',
  CLIENT_BUSY: 'CLIENT_BUSY',
  DEBUGGER_DETACHED: 'DEBUGGER_DETACHED',
  ELEMENT_NOT_FOUND: 'ELEMENT_NOT_FOUND',
  TIMEOUT: 'TIMEOUT',
  CDP_ERROR: 'CDP_ERROR',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export const ErrorCodeSchema = z.enum([
  ERROR_CODES.CLIENT_OFFLINE,
  ERROR_CODES.CLIENT_BUSY,
  ERROR_CODES.DEBUGGER_DETACHED,
  ERROR_CODES.ELEMENT_NOT_FOUND,
  ERROR_CODES.TIMEOUT,
  ERROR_CODES.CDP_ERROR,
]);

export const RpcErrorSchema = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  details: z.unknown().optional(),
});

export type RpcError = z.infer<typeof RpcErrorSchema>;

export class PlatformError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'PlatformError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }

  toRpcError(): RpcError {
    const error: RpcError = {
      code: this.code,
      message: this.message,
    };
    if (this.details !== undefined) {
      error.details = this.details;
    }
    return error;
  }
}

export function isPlatformError(value: unknown): value is PlatformError {
  return value instanceof PlatformError;
}
