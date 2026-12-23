import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { AppConfig, AppEnv } from './config.js';
import type { BillingConfirmation, BillingDecision, BudgetRepository } from './types.js';

const BillingConfirmationSchema = z.object({
  projectId: z.string().min(1),
  keyFingerprintSha256: z.string().regex(/^[a-f0-9]{64}$/i),
  availableCreditUsdCents: z.number().int().min(0),
  observedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  confirmedBy: z.string().min(1),
  note: z.string().optional()
});

export function hashKeyFingerprint(apiKey: string): string {
  return createHash('sha256').update(apiKey, 'utf8').digest('hex');
}

export function utcDayKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export function utcMonthKey(now: Date): string {
  return now.toISOString().slice(0, 7);
}

export interface BillingGuardInspection {
  hasGeminiKey: boolean;
  projectBinding: 'matched' | 'mismatched' | 'unknown';
  confirmationStatus: 'valid' | 'missing' | 'expired' | 'invalid';
  confirmation: BillingConfirmation | null;
}

export class BillingGuard {
  private readonly config: AppConfig;
  private readonly env: AppEnv;
  private readonly budgetRepo: BudgetRepository;
  private readonly clock: () => Date;
  private readonly confirmationLoader: () => BillingConfirmation | null | 'invalid';

  constructor(options: {
    config: AppConfig;
    env: AppEnv;
    budgetRepo: BudgetRepository;
    clock?: () => Date;
    confirmationLoader?: () => BillingConfirmation | null | 'invalid';
  }) {
    this.config = options.config;
    this.env = options.env;
    this.budgetRepo = options.budgetRepo;
    this.clock = options.clock ?? (() => new Date());
    this.confirmationLoader =
      options.confirmationLoader ?? (() => loadConfirmationFromFile(this.config.billing.confirmationFile));
  }

  inspect(): BillingGuardInspection {
    const hasGeminiKey = Boolean(this.env.geminiApiKey);
    const loaded = this.confirmationLoader();

    if (loaded === null) {
      return {
        hasGeminiKey,
        projectBinding: 'unknown',
        confirmationStatus: 'missing',
        confirmation: null
      };
    }

    if (loaded === 'invalid') {
      return {
        hasGeminiKey,
        projectBinding: 'unknown',
        confirmationStatus: 'invalid',
        confirmation: null
      };
    }

    const nowMs = this.clock().getTime();
    const observedMs = Date.parse(loaded.observedAt);
    const expiresMs = Date.parse(loaded.expiresAt);
    const maxAgeMs = this.config.billing.confirmationTtlHours * 3600 * 1000;

    const expired =
      Number.isNaN(observedMs) ||
      Number.isNaN(expiresMs) ||
      nowMs > expiresMs ||
      nowMs - observedMs > maxAgeMs;

    let projectBinding: 'matched' | 'mismatched' | 'unknown' = 'unknown';
    if (this.env.geminiProjectId) {
      projectBinding =
        this.env.geminiProjectId === loaded.projectId ? 'matched' : 'mismatched';
    }

    return {
      hasGeminiKey,
      projectBinding,
      confirmationStatus: expired ? 'expired' : 'valid',
      confirmation: loaded
    };
  }

  evaluate(options: { requestedLive: boolean; estimatedCostUsdCents?: number }): BillingDecision {
    const now = this.clock();
    const dayUtc = utcDayKey(now);
    const monthUtc = utcMonthKey(now);
    const summary = this.budgetRepo.getSummary(dayUtc, monthUtc);
    const costCents = options.estimatedCostUsdCents ?? this.config.google.costPerRequestUsdCents;

    const dailyReserved =
      summary.dailyReservedUsdCents + summary.dailySpentUsdCents + summary.dailyUncertainUsdCents;
    const monthlyReserved =
      summary.monthlyReservedUsdCents + summary.monthlySpentUsdCents + summary.monthlyUncertainUsdCents;

    if (!options.requestedLive || this.config.mode === 'mock') {
      return {
        allowed: true,
        mode: 'mock',
        reasonCode: 'MOCK_MODE',
        message: 'Tryb mock — brak płatnych wywołań.',
        estimatedCostUsdCents: 0,
        dailyReservedUsdCents: dailyReserved,
        monthlyReservedUsdCents: monthlyReserved,
        dailyRequests: summary.dailyRequests
      };
    }

    if (!this.config.allowPaidGeneration) {
      return deny(
        'PAID_OPT_IN_REQUIRED',
        'Generacja live jest zablokowana: ustaw jawnie allowPaidGeneration=true po zatwierdzeniu preflight #13.',
        costCents,
        dailyReserved,
        monthlyReserved,
        summary.dailyRequests
      );
    }

    if (!this.env.geminiApiKey) {
      return deny(
        'BILLING_BLOCKED',
        'Brak GEMINI_API_KEY w środowisku lokalnym (.env). Nie podawaj klucza na czacie ani w repo.',
        costCents,
        dailyReserved,
        monthlyReserved,
        summary.dailyRequests
      );
    }

    const inspection = this.inspect();

    if (inspection.confirmationStatus === 'missing') {
      return deny(
        'BILLING_CONFIRMATION_MISSING',
        'Brak lokalnego potwierdzenia salda kredytów Gen AI & Cloud (preflight #13, fail-closed).',
        costCents,
        dailyReserved,
        monthlyReserved,
        summary.dailyRequests
      );
    }

    if (inspection.confirmationStatus === 'invalid') {
      return deny(
        'BILLING_BLOCKED',
        'Plik potwierdzenia kredytów ma nieprawidłowy format (fail-closed).',
        costCents,
        dailyReserved,
        monthlyReserved,
        summary.dailyRequests
      );
    }

    if (inspection.confirmationStatus === 'expired' || !inspection.confirmation) {
      return deny(
        'BILLING_CONFIRMATION_EXPIRED',
        'Potwierdzenie salda kredytów wygasło — odśwież weryfikację w Cloud Billing przed testem live.',
        costCents,
        dailyReserved,
        monthlyReserved,
        summary.dailyRequests
      );
    }

    if (this.config.billing.requireProjectBinding && inspection.projectBinding !== 'matched') {
      return deny(
        'BILLING_PROJECT_MISMATCH',
        'Brak zgodnego powiązania GEMINI_PROJECT_ID z projektem z potwierdzenia Cloud Billing.',
        costCents,
        dailyReserved,
        monthlyReserved,
        summary.dailyRequests
      );
    }

    const expectedFingerprint = hashKeyFingerprint(this.env.geminiApiKey);
    if (expectedFingerprint.toLowerCase() !== inspection.confirmation.keyFingerprintSha256.toLowerCase()) {
      return deny(
        'BILLING_KEY_CHANGED',
        'Wykryto zmianę GEMINI_API_KEY względem ostatniego potwierdzenia kredytów (fail-closed).',
        costCents,
        dailyReserved,
        monthlyReserved,
        summary.dailyRequests
      );
    }

    const maxDailyRequests = Math.min(
      this.config.billing.maxRequestsPerDay,
      this.config.queue.maxRequestsPerDay
    );
    if (summary.dailyRequests + 1 > maxDailyRequests) {
      return deny(
        'DAILY_LIMIT_EXCEEDED',
        `Przekroczono dzienny limit zapytań (${summary.dailyRequests}/${maxDailyRequests}).`,
        costCents,
        dailyReserved,
        monthlyReserved,
        summary.dailyRequests
      );
    }

    const maxDailyCents = Math.min(
      this.config.billing.maxDailyUsdCents,
      this.config.queue.maxDailyUsdCents
    );
    if (dailyReserved + costCents > maxDailyCents) {
      return deny(
        'DAILY_LIMIT_EXCEEDED',
        `Przekroczono dzienny budżet (${dailyReserved + costCents}/${maxDailyCents} centów USD).`,
        costCents,
        dailyReserved,
        monthlyReserved,
        summary.dailyRequests
      );
    }

    if (monthlyReserved + costCents > this.config.billing.maxMonthlyUsdCents) {
      return deny(
        'MONTHLY_LIMIT_EXCEEDED',
        `Przekroczono miesięczny budżet (${monthlyReserved + costCents}/${this.config.billing.maxMonthlyUsdCents} centów USD).`,
        costCents,
        dailyReserved,
        monthlyReserved,
        summary.dailyRequests
      );
    }

    const remainingCredit = inspection.confirmation.availableCreditUsdCents - monthlyReserved;
    if (remainingCredit < costCents) {
      return deny(
        'BILLING_INSUFFICIENT_FUNDS',
        `Niewystarczające potwierdzone środki kredytowe (${remainingCredit} centów USD < ${costCents} centów USD).`,
        costCents,
        dailyReserved,
        monthlyReserved,
        summary.dailyRequests,
        remainingCredit
      );
    }

    return {
      allowed: true,
      mode: 'live',
      reasonCode: 'CREDIT_CONFIRMED',
      message: 'Preflight kredytów pozytywny (credit-only, z lokalną rezerwacją).',
      estimatedCostUsdCents: costCents,
      remainingCreditUsdCents: remainingCredit - costCents,
      dailyReservedUsdCents: dailyReserved,
      monthlyReservedUsdCents: monthlyReserved,
      dailyRequests: summary.dailyRequests
    };
  }
}

export function loadConfirmationFromFile(filePath: string): BillingConfirmation | null | 'invalid' {
  const resolved = resolve(filePath);
  if (!existsSync(resolved)) {
    return null;
  }
  try {
    const raw = JSON.parse(readFileSync(resolved, 'utf8'));
    const parsed = BillingConfirmationSchema.safeParse(raw);
    return parsed.success ? parsed.data : 'invalid';
  } catch {
    return 'invalid';
  }
}

function deny(
  reasonCode: string,
  message: string,
  estimatedCostUsdCents: number,
  dailyReservedUsdCents: number,
  monthlyReservedUsdCents: number,
  dailyRequests: number,
  remainingCreditUsdCents?: number
): BillingDecision {
  return {
    allowed: false,
    mode: 'live',
    reasonCode,
    message,
    estimatedCostUsdCents,
    remainingCreditUsdCents,
    dailyReservedUsdCents,
    monthlyReservedUsdCents,
    dailyRequests
  };
}
