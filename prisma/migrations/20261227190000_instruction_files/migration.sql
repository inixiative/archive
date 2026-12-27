-- AlterTable
ALTER TABLE "archives" ADD COLUMN     "instructionsKey" TEXT;

-- CreateTable
CREATE TABLE "instruction_versions" (
    "hash" TEXT NOT NULL,
    "text" TEXT NOT NULL,

    CONSTRAINT "instruction_versions_pkey" PRIMARY KEY ("hash")
);

-- CreateTable
CREATE TABLE "session_instructions" (
    "archiveId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "givenAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "session_instructions_pkey" PRIMARY KEY ("archiveId","position")
);

-- CreateIndex
CREATE INDEX "session_instructions_hash_idx" ON "session_instructions"("hash");

-- AddForeignKey
ALTER TABLE "session_instructions" ADD CONSTRAINT "session_instructions_archiveId_fkey" FOREIGN KEY ("archiveId") REFERENCES "archives"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "session_instructions" ADD CONSTRAINT "session_instructions_hash_fkey" FOREIGN KEY ("hash") REFERENCES "instruction_versions"("hash") ON DELETE RESTRICT ON UPDATE CASCADE;

