-- AlterTable
ALTER TABLE "refresh_token_family" ADD COLUMN     "session_id" UUID;

-- CreateIndex
CREATE UNIQUE INDEX "refresh_token_family_session_id_key" ON "refresh_token_family"("session_id");
