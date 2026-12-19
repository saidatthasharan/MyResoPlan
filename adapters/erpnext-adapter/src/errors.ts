// Error normalization: every failure leaves the adapter as {error: {code, message, requestId}}.
// ERPNext tracebacks, SQL fragments and internal hostnames never reach the caller.

export class AdapterError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly retryAfterSec?: number;

  constructor(status: number, code: string, message: string, opts: { details?: unknown; retryAfterSec?: number } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = opts.details;
    this.retryAfterSec = opts.retryAfterSec;
  }
}

/** Strip HTML tags and collapse whitespace; ERPNext messages often contain <b>, <a href> etc. */
function plain(text: string): string {
  return text.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim().slice(0, 500);
}

/** Pull the human-readable business message out of a Frappe error body (`_server_messages`). */
export function frappeMessage(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const raw = (body as Record<string, unknown>)._server_messages;
  if (typeof raw !== "string") return undefined;
  try {
    const list = JSON.parse(raw) as unknown[];
    const msgs = list
      .map((m) => {
        const s = typeof m === "string" ? m : JSON.stringify(m);
        try {
          const obj = JSON.parse(s) as { message?: unknown };
          return typeof obj.message === "string" ? obj.message : s;
        } catch {
          return s;
        }
      })
      .map(plain)
      .filter(Boolean);
    return msgs.length ? msgs.join(" | ") : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Map an ERPNext HTTP failure to a MyMark error.
 * Frappe's own codes (frappe/exceptions.py): 401 AuthenticationError, 403 PermissionError,
 * 404 DoesNotExistError, 409 DuplicateEntryError, 417 ValidationError family, 429 rate limited.
 */
export function fromErp(status: number, body: unknown): AdapterError {
  const excType =
    body && typeof body === "object" && typeof (body as Record<string, unknown>).exc_type === "string"
      ? ((body as Record<string, unknown>).exc_type as string)
      : "";
  const msg = frappeMessage(body);
  if (status === 404 || excType === "DoesNotExistError") return new AdapterError(404, "NOT_FOUND", "Record not found");
  if (status === 409 || excType === "DuplicateEntryError" || excType === "UniqueValidationError")
    return new AdapterError(409, "CONFLICT", msg ?? "A record with the same unique value already exists");
  if (status === 417 || excType.endsWith("ValidationError") || excType === "MandatoryError")
    return new AdapterError(422, "ERP_VALIDATION", msg ?? "ERPNext rejected the request", { details: { erpType: excType || undefined } });
  if (status === 401)
    // The adapter's own ERPNext credential was refused: an operator problem, not the caller's.
    return new AdapterError(502, "UPSTREAM_AUTH", "The adapter could not authenticate to the ERP for this tenant");
  if (status === 403 || excType === "PermissionError")
    return new AdapterError(403, "ERP_PERMISSION_DENIED", "The ERP refused this operation for the adapter's tenant account");
  if (status === 429) return new AdapterError(503, "UPSTREAM_BUSY", "The ERP is rate limiting requests; retry later", { retryAfterSec: 5 });
  return new AdapterError(502, "UPSTREAM_ERROR", "The ERP returned an unexpected error");
}

export function errorBody(err: AdapterError, requestId: string) {
  const error: Record<string, unknown> = { code: err.code, message: err.message, requestId };
  if (err.details !== undefined) error.details = err.details;
  return { error };
}
