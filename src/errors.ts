export type ErrorCode =
  | 'VALIDATION'          // 400
  | 'UNAUTHENTICATED'     // 401
  | 'FORBIDDEN'           // 403
  | 'NOT_FOUND'           // 404
  | 'METHOD_NOT_ALLOWED'  // 405
  | 'CONFLICT'            // 409
  | 'PRECONDITION_FAILED' // 412
  | 'PAYLOAD_TOO_LARGE'   // 413
  | 'INTERNAL';           // 500

export class HttpError extends Error {
  readonly status: number;
  readonly code: ErrorCode;

  constructor(status: number, code: ErrorCode, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}
