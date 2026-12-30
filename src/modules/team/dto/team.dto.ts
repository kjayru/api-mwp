import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { ReportInvalidFields } from '../../../common/validation/app-validation.pipe.js';
import { IsOptionalNonNull } from '../../../common/validation/is-optional-non-null.js';
import {
  HTTP_URL_OPTIONS,
  Trim,
  TrimToNull,
  URL_MAX_LENGTH,
} from '../../../common/validation/transforms.js';

export const TEAM_LIMITS = {
  nameMin: 2,
  nameMax: 80,
  role: 80,
  bio: 1200,
  linkedinUrl: 300,
} as const;

const NAME_MESSAGE = `name debe tener entre ${TEAM_LIMITS.nameMin} y ${TEAM_LIMITS.nameMax} caracteres`;
const ROLE_TEXT = { message: 'role debe ser un texto' };
const ROLE_LENGTH = {
  message: `role admite como máximo ${TEAM_LIMITS.role} caracteres`,
};
const BIO_TEXT = { message: 'bio debe ser null o un texto' };
const BIO_LENGTH = {
  message: `bio admite como máximo ${TEAM_LIMITS.bio} caracteres`,
};

/** null (or "") or an http(s) URL; the service checks it comes from uploads. */
function IsPhotoUrl(): PropertyDecorator {
  return (target, key) => {
    IsOptional()(target, key);
    TrimToNull()(target, key);
    IsUrl(HTTP_URL_OPTIONS, {
      message: 'photoUrl debe ser null o una URL devuelta por /admin/uploads',
    })(target, key);
    MaxLength(URL_MAX_LENGTH, {
      message: `photoUrl admite como máximo ${URL_MAX_LENGTH} caracteres`,
    })(target, key);
  };
}

function IsLinkedinUrl(): PropertyDecorator {
  return (target, key) => {
    IsOptional()(target, key);
    TrimToNull()(target, key);
    IsString({ message: 'linkedinUrl debe ser null o una URL https' })(
      target,
      key,
    );
    IsUrl(
      { protocols: ['https'], require_protocol: true },
      { message: 'linkedinUrl debe ser null o una URL https' },
    )(target, key);
    MaxLength(TEAM_LIMITS.linkedinUrl, {
      message: `linkedinUrl admite como máximo ${TEAM_LIMITS.linkedinUrl} caracteres`,
    })(target, key);
  };
}

export class CreateTeamTranslationDto {
  @Trim()
  @IsString(ROLE_TEXT)
  @IsNotEmpty({ message: 'role no debe estar vacío' })
  @MaxLength(TEAM_LIMITS.role, ROLE_LENGTH)
  role: string;

  @IsOptional()
  @TrimToNull()
  @IsString(BIO_TEXT)
  @MaxLength(TEAM_LIMITS.bio, BIO_LENGTH)
  bio?: string | null;
}

/** Partial translation; creating a missing locale requires `role`. */
export class UpdateTeamTranslationDto {
  @IsOptionalNonNull()
  @Trim()
  @IsString(ROLE_TEXT)
  @IsNotEmpty({ message: 'role no debe estar vacío' })
  @MaxLength(TEAM_LIMITS.role, ROLE_LENGTH)
  role?: string;

  @IsOptional()
  @TrimToNull()
  @IsString(BIO_TEXT)
  @MaxLength(TEAM_LIMITS.bio, BIO_LENGTH)
  bio?: string | null;
}

export class CreateTeamTranslationsDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => CreateTeamTranslationDto)
  ES?: CreateTeamTranslationDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => CreateTeamTranslationDto)
  EN?: CreateTeamTranslationDto;
}

export class UpdateTeamTranslationsDto {
  /** null removes the locale (not the last one). */
  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateTeamTranslationDto)
  ES?: UpdateTeamTranslationDto | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateTeamTranslationDto)
  EN?: UpdateTeamTranslationDto | null;
}

/** `POST /admin/team` */
@ReportInvalidFields({ depth: 3 })
export class CreateTeamMemberDto {
  @Trim()
  @IsString({ message: 'name debe ser un texto' })
  @MinLength(TEAM_LIMITS.nameMin, { message: NAME_MESSAGE })
  @MaxLength(TEAM_LIMITS.nameMax, { message: NAME_MESSAGE })
  name: string;

  @IsPhotoUrl()
  photoUrl?: string | null;

  @IsLinkedinUrl()
  linkedinUrl?: string | null;

  @IsOptionalNonNull()
  @IsBoolean({ message: 'isPublished debe ser true o false' })
  isPublished?: boolean;

  /** At least one locale (checked by the service). */
  @IsObject({ message: 'translations debe ser un objeto' })
  @ValidateNested()
  @Type(() => CreateTeamTranslationsDto)
  translations: CreateTeamTranslationsDto;
}

/** `PATCH /admin/team/:id` */
@ReportInvalidFields({ depth: 3 })
export class UpdateTeamMemberDto {
  @IsOptionalNonNull()
  @Trim()
  @IsString({ message: 'name debe ser un texto' })
  @MinLength(TEAM_LIMITS.nameMin, { message: NAME_MESSAGE })
  @MaxLength(TEAM_LIMITS.nameMax, { message: NAME_MESSAGE })
  name?: string;

  @IsPhotoUrl()
  photoUrl?: string | null;

  @IsLinkedinUrl()
  linkedinUrl?: string | null;

  @IsOptionalNonNull()
  @IsBoolean({ message: 'isPublished debe ser true o false' })
  isPublished?: boolean;

  @IsOptionalNonNull()
  @IsInt({ message: 'sortOrder debe ser un número entero' })
  @Min(0, { message: 'sortOrder no puede ser negativo' })
  sortOrder?: number;

  @IsOptionalNonNull()
  @IsObject({ message: 'translations debe ser un objeto' })
  @ValidateNested()
  @Type(() => UpdateTeamTranslationsDto)
  translations?: UpdateTeamTranslationsDto;
}
