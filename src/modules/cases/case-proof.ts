// Trust content of a case translation: headline result and testimonial
// (docs/API.md 14.1).
import { BadRequestException } from '@nestjs/common';
import type { Locale } from '../../generated/prisma/enums.js';

export const PROOF_LIMITS = {
  demoUrl: 300,
  resultValue: 24,
  resultLabel: 80,
  testimonialQuote: 600,
  testimonialAuthor: 80,
  testimonialRole: 80,
} as const;

export const PROOF_FIELDS = [
  'resultValue',
  'resultLabel',
  'testimonialQuote',
  'testimonialAuthor',
  'testimonialRole',
] as const;

export type CaseProof = Record<(typeof PROOF_FIELDS)[number], string | null>;

/**
 * The five stored values after applying `patch` (undefined keeps the current
 * one, null or "" clears it).
 */
export function mergeProof(
  current: Partial<CaseProof> | null,
  patch: Partial<CaseProof>,
): CaseProof {
  const result = {} as CaseProof;
  for (const field of PROOF_FIELDS) {
    const value = patch[field] === undefined ? current?.[field] : patch[field];
    result[field] = value || null;
  }
  return result;
}

/**
 * 400 with `details.fields` naming what is missing when the resulting values
 * break a pair rule.
 */
export function assertProofComplete(locale: Locale, proof: CaseProof): void {
  const problems: { field: keyof CaseProof; reason: string }[] = [];
  if (proof.resultValue && !proof.resultLabel) {
    problems.push({ field: 'resultLabel', reason: 'va junto con resultValue' });
  }
  if (proof.resultLabel && !proof.resultValue) {
    problems.push({ field: 'resultValue', reason: 'va junto con resultLabel' });
  }
  if (
    !proof.testimonialQuote &&
    (proof.testimonialAuthor || proof.testimonialRole)
  ) {
    problems.push({
      field: 'testimonialQuote',
      reason: 'es obligatorio si hay autor o cargo del testimonio',
    });
  }
  if (proof.testimonialQuote && !proof.testimonialAuthor) {
    problems.push({
      field: 'testimonialAuthor',
      reason: 'es obligatorio si hay un testimonio',
    });
  }
  if (problems.length === 0) return;

  const path = (field: string) => `translations.${locale}.${field}`;
  throw new BadRequestException({
    message: problems.map((p) => `${path(p.field)} ${p.reason}`),
    error: 'Bad Request',
    details: { fields: problems.map((p) => path(p.field)) },
  });
}

/** Public shape of the headline result, or null. */
export function publicResult(t: {
  resultValue: string | null;
  resultLabel: string | null;
}): { value: string; label: string } | null {
  return t.resultValue && t.resultLabel
    ? { value: t.resultValue, label: t.resultLabel }
    : null;
}

/** Public shape of the testimonial, or null. */
export function publicTestimonial(t: {
  testimonialQuote: string | null;
  testimonialAuthor: string | null;
  testimonialRole: string | null;
}): { quote: string; author: string; role: string | null } | null {
  return t.testimonialQuote && t.testimonialAuthor
    ? {
        quote: t.testimonialQuote,
        author: t.testimonialAuthor,
        role: t.testimonialRole || null,
      }
    : null;
}
