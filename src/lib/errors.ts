import type { ApiResult } from '../types';

/**
 * Error thrown by {@link unwrap}. Carries the API error's `code` and HTTP
 * `status` so callers can branch on them — the throwing counterpart to the
 * `{ data, error }` result model (and a match for the Flutter SDK's
 * `NestCoreException`).
 */
export class NestCoreError extends Error {
  readonly code?: string;
  readonly status?: number;
  /** The API's error body, e.g. QUOTA_EXCEEDED's `quota`/`plan`/`limit`/`upgradeUrl`. */
  readonly details?: Record<string, unknown>;
  constructor(message: string, opts: { code?: string; status?: number; details?: Record<string, unknown> } = {}) {
    super(message);
    this.name = 'NestCoreError';
    this.code = opts.code;
    this.status = opts.status;
    this.details = opts.details;
  }

  /** 423: the project is paused (plan limit or owner) or compromised (kill switch). */
  get isProjectPaused(): boolean {
    return this.code === ProjectErrorCodes.PROJECT_PAUSED;
  }

  /** 402 QUOTA_EXCEEDED: where to send the user to upgrade, when the API gave one. */
  get upgradeUrl(): string | undefined {
    const u = this.details?.upgradeUrl;
    return typeof u === 'string' ? u : undefined;
  }

  /**
   * 402: an AI call paid from the workspace's prepaid credit found none left
   * (`reason` `balance`) or hit the monthly cap (`spend_cap`). Don't retry:
   * offer `buyUrl`, or adding the project's own provider key.
   */
  get isCreditsExhausted(): boolean {
    return this.code === ProjectErrorCodes.CREDITS_EXHAUSTED;
  }

  /**
   * Why the call was refused, when the API said: `balance` | `spend_cap` for
   * CREDITS_EXHAUSTED, the quota reason (e.g. `ai_collections`) for QUOTA_EXCEEDED.
   */
  get reason(): string | undefined {
    const r = this.details?.reason;
    return typeof r === 'string' ? r : undefined;
  }

  /** 402 CREDITS_EXHAUSTED: where to buy more AI credit. */
  get buyUrl(): string | undefined {
    const u = this.details?.buyUrl;
    return typeof u === 'string' ? u : undefined;
  }
}

/** @deprecated Renamed to {@link NestCoreError}; kept so existing `instanceof` checks keep working. */
export const OrbitNestError = NestCoreError;
/** @deprecated Renamed to {@link NestCoreError}. */
export type OrbitNestError = NestCoreError;

/**
 * Bridge the `{ data, error }` result model to a throwing style: returns
 * `data` on success, throws {@link NestCoreError} on error. Lets you opt into
 * `try/catch` ergonomics (as the Flutter SDK uses) without changing the default
 * non-throwing behavior of the SDK.
 *
 * ```ts
 * import { unwrap } from '@nestcorehq/js';
 *
 * try {
 *   const { rows } = unwrap(await nestcore.db.from('posts').select());
 * } catch (e) {
 *   if (e instanceof NestCoreError) console.error(e.code, e.status, e.message);
 * }
 * ```
 */
export function unwrap<T>(result: ApiResult<T>): T {
  if (result.error) {
    throw new NestCoreError(result.error.message, {
      code: result.error.code,
      status: result.error.status,
      details: result.error.details as Record<string, unknown> | undefined,
    });
  }
  return result.data as T;
}

/**
 * `error.code` values for the project auth limits (all HTTP 429). The limits
 * are set per project in Console → Settings → Auth Security.
 */
export const AuthLimitCodes = {
  /** Too many wrong codes: codes are invalidated for a while. */
  OTP_RATE_LIMITED: 'OTP_RATE_LIMITED',
  /** Too many codes requested for one email in the last hour. */
  OTP_REQUEST_LIMIT: 'OTP_REQUEST_LIMIT',
  /** Too many wrong passwords: the email is locked for the lockout duration. */
  ACCOUNT_LOCKED: 'ACCOUNT_LOCKED',
} as const;

/**
 * `error.code` values about the project itself (any endpoint can answer them).
 * Project kinds: an App project is a backend for an app; an Agent project is
 * the private backend of one PC running NestCore Agent.
 */
export const ProjectErrorCodes = {
  /**
   * 402: a plan limit was reached. `details` has quota, plan, limit, usage and, for projects, kind/reason/upgradeUrl
   * (`reason: 'ai_collections'` = the plan's collections per project).
   */
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  /**
   * 402: an AI call paid from prepaid credit found none left. `details`: reason (`balance` | `spend_cap`),
   * balanceUsd, monthlyCapUsd, spentThisMonthUsd, buyUrl. See {@link CreditsExhaustedDetails}.
   */
  CREDITS_EXHAUSTED: 'CREDITS_EXHAUSTED',
  /** 423: the project is paused (downgrade or owner) or compromised (kill switch). Nothing was deleted. */
  PROJECT_PAUSED: 'PROJECT_PAUSED',
  /** 403: not allowed on an Agent project (only the agent schema, agent-* buckets and the agent functions). */
  AGENT_PROJECT_RESTRICTED: 'AGENT_PROJECT_RESTRICTED',
  /** 409: agent-only operation (agent template, agent functions) on an App project. */
  NOT_AN_AGENT_PROJECT: 'NOT_AN_AGENT_PROJECT',
} as const;

/** `balance`: no credit left; `spend_cap`: the workspace's monthly AI credit cap is reached. */
export type CreditsExhaustedReason = 'balance' | 'spend_cap';

/** The body of a 402 `CREDITS_EXHAUSTED` (in `error.details` / `NestCoreError.details`). */
export interface CreditsExhaustedDetails {
  code: 'CREDITS_EXHAUSTED';
  reason: CreditsExhaustedReason;
  message: string;
  balanceUsd: number;
  monthlyCapUsd: number | null;
  spentThisMonthUsd: number;
  buyUrl: string;
}
