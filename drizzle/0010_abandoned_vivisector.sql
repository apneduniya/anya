CREATE TYPE "public"."attachment_kind" AS ENUM('image', 'video', 'audio', 'document', 'sticker');--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "kind" "attachment_kind" NOT NULL;