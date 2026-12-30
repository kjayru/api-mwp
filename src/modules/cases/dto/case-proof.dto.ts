import { IsOptional, IsString, IsUrl, MaxLength } from 'class-validator';
import { TrimToNull } from '../../../common/validation/transforms.js';
import { PROOF_LIMITS } from '../case-proof.js';

/** `demoUrl`: null (or "") or an https URL. */
export function IsDemoUrl(): PropertyDecorator {
  return (target, key) => {
    IsOptional()(target, key);
    TrimToNull()(target, key);
    IsString({ message: 'demoUrl debe ser una URL https' })(target, key);
    IsUrl(
      { protocols: ['https'], require_protocol: true },
      { message: 'demoUrl debe ser una URL https' },
    )(target, key);
    MaxLength(PROOF_LIMITS.demoUrl, {
      message: `demoUrl admite como máximo ${PROOF_LIMITS.demoUrl} caracteres`,
    })(target, key);
  };
}

/** Text field of a translation: null (or "") or up to its limit. */
function ProofText(field: keyof typeof PROOF_LIMITS): PropertyDecorator {
  return (target, key) => {
    IsOptional()(target, key);
    TrimToNull()(target, key);
    IsString({ message: `${field} debe ser null o un texto` })(target, key);
    MaxLength(PROOF_LIMITS[field], {
      message: `${field} admite como máximo ${PROOF_LIMITS[field]} caracteres`,
    })(target, key);
  };
}

/**
 * Result and testimonial of a translation. The pair rules are checked by the
 * service against the resulting values (case-proof.ts).
 */
export class CaseProofTranslationDto {
  @ProofText('resultValue')
  resultValue?: string | null;

  @ProofText('resultLabel')
  resultLabel?: string | null;

  @ProofText('testimonialQuote')
  testimonialQuote?: string | null;

  @ProofText('testimonialAuthor')
  testimonialAuthor?: string | null;

  @ProofText('testimonialRole')
  testimonialRole?: string | null;
}
