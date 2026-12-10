/**
 * Sorts a failed send into what the engine should do next. A write is never resent automatically:
 * `unknown` means it may have gone through.
 */
export type SendErrorKind =
  /** LinkedIn, Unipile, Instantly or Corsair said not now. Not sent; pause the sender. */
  | "limit"
  /**
   * Corsair wants a person to approve the call (the link is on a stricter mode than open). Not sent,
   * and LinkedIn never saw it: hold the sender for a short while and tell people, don't pause for a day.
   */
  | "approval"
  /** Timeout, network failure or 5xx. It may have been sent; reconcile, don't resend. */
  | "unknown"
  /** The provider refused it (4xx). Not sent. */
  | "failed";

export interface ClassifiedError {
  readonly kind: SendErrorKind;
  readonly message: string;
  readonly status?: number;
}

/**
 * Thrown when nothing was sent: a pre-send lookup failed, the call never left the engine, or Corsair
 * refused it before running the script. The touch goes back to the queue.
 */
export class NotAttempted extends Error {
  override readonly name = "NotAttempted";
}

/**
 * A Corsair tool call that answered with an error.
 *
 * @remarks
 * `code` is Corsair's own (`script_timeout`, `auth_required`, `rate_limited`, ...). `status` is the
 * provider's HTTP status when the message carries one, as the Unipile and Instantly plugins write
 * it: "Unipile 429 api/too_many_requests: ..." or "Instantly 402: ...".
 */
export class CorsairCallError extends Error {
  override readonly name = "CorsairCallError";
  readonly code?: string;
  readonly status?: number;

  constructor(message: string, code?: string, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const LIMIT_PATTERN =
  /too_many_requests|rate.?limit|limit.?(reached|exceeded)|weekly.?limit|cannot_resend/i;

/**
 * The provider's HTTP status inside a Corsair error. The plugins wrote "Unipile 429 …"; Hub now words
 * it "The app answered 422. …". Without the second form a refused send (4xx, not sent) had no status
 * and was filed as unknown.
 */
const PROVIDER_STATUS =
  /\b(?:Unipile|Instantly) (\d{3})\b|\bapp answered (\d{3})\b/i;

/**
 * Corsair's error codes, sorted by whether the call may have run.
 *
 * @remarks
 * A timeout, memory or size failure happens while or after the script runs, so a write may have gone
 * out. A missing connection is account-wide and nothing went out, so the sender pauses until a person
 * looks. An approval Corsair asks for is not LinkedIn pushing back: the sender is held for an hour and
 * people are told. A refused or malformed script never ran.
 */
const CORSAIR_CODES: Record<string, SendErrorKind> = {
  auth_required: "limit",
  invalid_request: "failed",
  not_found: "failed",
  permission_required: "approval",
  rate_limited: "limit",
  readonly_forbidden: "failed",
  result_too_large: "unknown",
  script_memory: "unknown",
  script_rejected: "failed",
  script_timeout: "unknown",
};

/**
 * The provider status carried in a Corsair error message, if any.
 *
 * @param message - The error text.
 * @returns The HTTP status, or undefined.
 */
export const providerStatus = (message: string): number | undefined => {
  const match = PROVIDER_STATUS.exec(message.slice(0, 2000));
  const status = match?.[1] ?? match?.[2];
  return status ? Number(status) : undefined;
};

/**
 * What a failed send means for the engine.
 *
 * @param error - Anything a channel threw.
 * @returns `limit` (not sent, pause), `unknown` (may have gone out, never resend) or `failed`.
 */
export const classifyError = (error: unknown): ClassifiedError => {
  const e = (error ?? {}) as {
    code?: string;
    detail?: string;
    message?: string;
    status?: number;
    type?: string;
  };
  const text = [e.type, e.code, e.detail, e.message].filter(Boolean).join(" ");
  const message = text || String(error);
  const fromCode =
    error instanceof CorsairCallError && e.code
      ? CORSAIR_CODES[e.code]
      : undefined;
  if (fromCode) {
    return { kind: fromCode, message, status: e.status };
  }
  const status = typeof e.status === "number" ? e.status : undefined;
  if (status === 429) {
    return { kind: "limit", message, status };
  }
  if (status === undefined || status >= 500) {
    return { kind: "unknown", message, status };
  }
  if (LIMIT_PATTERN.test(text)) {
    return { kind: "limit", message, status };
  }
  return { kind: "failed", message, status };
};
