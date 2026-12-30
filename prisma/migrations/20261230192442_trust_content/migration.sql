-- AlterTable
ALTER TABLE "case_translations" ADD COLUMN     "result_label" TEXT,
ADD COLUMN     "result_value" TEXT,
ADD COLUMN     "testimonial_author" TEXT,
ADD COLUMN     "testimonial_quote" TEXT,
ADD COLUMN     "testimonial_role" TEXT;

-- AlterTable
ALTER TABLE "cases" ADD COLUMN     "demo_url" TEXT;

-- AlterTable
ALTER TABLE "site_settings" ADD COLUMN     "legal_name" TEXT,
ADD COLUMN     "tax_id" TEXT;

-- CreateTable
CREATE TABLE "team_members" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "photo_url" TEXT,
    "linkedin_url" TEXT,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_published" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "team_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "team_member_translations" (
    "id" TEXT NOT NULL,
    "team_member_id" TEXT NOT NULL,
    "locale" "locale" NOT NULL,
    "role" TEXT NOT NULL,
    "bio" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "team_member_translations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "team_members_sort_order_idx" ON "team_members"("sort_order");

-- CreateIndex
CREATE UNIQUE INDEX "team_member_translations_team_member_id_locale_key" ON "team_member_translations"("team_member_id", "locale");

-- AddForeignKey
ALTER TABLE "team_member_translations" ADD CONSTRAINT "team_member_translations_team_member_id_fkey" FOREIGN KEY ("team_member_id") REFERENCES "team_members"("id") ON DELETE CASCADE ON UPDATE CASCADE;
