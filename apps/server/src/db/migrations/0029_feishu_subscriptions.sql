CREATE TABLE "feishu_authorizations" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"open_id" text NOT NULL,
	"encrypted_payload" text NOT NULL,
	"access_expires_at" timestamp with time zone NOT NULL,
	"refresh_expires_at" timestamp with time zone NOT NULL,
	"refresh_lease_until" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "feishu_inbox" (
	"subscription_id" uuid NOT NULL,
	"message_id" text NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	"text" text NOT NULL,
	CONSTRAINT "feishu_inbox_subscription_id_message_id_pk" PRIMARY KEY("subscription_id","message_id")
);
--> statement-breakpoint
CREATE TABLE "feishu_oauth_states" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"session_id" uuid NOT NULL,
	"state_hash" text NOT NULL,
	"verifier" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "feishu_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"group_id" text NOT NULL,
	"group_name" text NOT NULL,
	"mode" text DEFAULT 'confirm' NOT NULL,
	"cursor" timestamp with time zone NOT NULL,
	"last_error" text,
	CONSTRAINT "ck_feishu_subscription_mode" CHECK ("feishu_subscriptions"."mode" in ('confirm','automatic'))
);
--> statement-breakpoint
ALTER TABLE "feishu_authorizations" ADD CONSTRAINT "feishu_authorizations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feishu_inbox" ADD CONSTRAINT "feishu_inbox_subscription_id_feishu_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."feishu_subscriptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feishu_oauth_states" ADD CONSTRAINT "feishu_oauth_states_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feishu_oauth_states" ADD CONSTRAINT "feishu_oauth_states_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feishu_subscriptions" ADD CONSTRAINT "feishu_subscriptions_user_id_feishu_authorizations_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."feishu_authorizations"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_feishu_subscription_group" ON "feishu_subscriptions" USING btree ("user_id","group_id");