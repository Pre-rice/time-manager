ALTER TABLE "feishu_inbox" ADD COLUMN "processed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "feishu_inbox" ADD COLUMN "retry_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "idx_feishu_inbox_pending" ON "feishu_inbox" USING btree ("sent_at") WHERE "feishu_inbox"."processed_at" is null;