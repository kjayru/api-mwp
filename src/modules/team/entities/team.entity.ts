// Response shapes of the team endpoints (docs/API.md 14.3).
import type { PerLocale } from '../../../common/i18n/locale.js';

export interface PublicTeamMember {
  id: string;
  name: string;
  photoUrl: string | null;
  linkedinUrl: string | null;
  role: string;
  /** Plain text with line breaks. */
  bio: string | null;
}

export interface AdminTeamTranslation {
  role: string;
  bio: string | null;
}

export interface AdminTeamMember {
  id: string;
  name: string;
  photoUrl: string | null;
  linkedinUrl: string | null;
  sortOrder: number;
  isPublished: boolean;
  translations: PerLocale<AdminTeamTranslation | null>;
  createdAt: Date;
  updatedAt: Date;
}
