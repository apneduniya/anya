/** Base error for all rocky-proxy failures, carrying a stable `code`. */
export class RockyError extends Error {
  readonly code: string;

  constructor(message: string, code: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RockyError';
    this.code = code;
  }
}

/** The provider's CLI/backend is not installed or not on PATH. */
export class ProviderUnavailableError extends RockyError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, 'provider_unavailable', options);
    this.name = 'ProviderUnavailableError';
  }
}

/** The user is not logged in and no credential is available. */
export class NotAuthenticatedError extends RockyError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, 'not_authenticated', options);
    this.name = 'NotAuthenticatedError';
  }
}

/** A transport-level failure talking to the backend (spawn, JSON-RPC, protocol). */
export class TransportError extends RockyError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, 'transport_error', options);
    this.name = 'TransportError';
  }
}
