ALTER TABLE "feishu_inbox" ADD COLUMN "file" jsonb;--> statement-breakpoint
ALTER TABLE "feishu_inbox" ADD COLUMN "last_error" text;