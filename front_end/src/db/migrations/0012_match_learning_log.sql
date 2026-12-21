CREATE TABLE "match_impressions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"rfp_id" text NOT NULL,
	"rfp_source" text NOT NULL,
	"rfp_deadline" timestamp with time zone,
	"shown_at" timestamp with time zone DEFAULT now() NOT NULL,
	"surface" text NOT NULL,
	"position" integer,
	"score_total" real NOT NULL,
	"tier" text NOT NULL,
	"score_capability" real,
	"score_specialty" real,
	"score_scope" real,
	"score_complexity" real,
	"score_agency" real,
	"score_location" real,
	"score_duration" real,
	"soft_bonus" real NOT NULL,
	"gates_passed" boolean NOT NULL,
	"sub_score" real NOT NULL,
	"weights_version" text NOT NULL,
	"model_version" text NOT NULL,
	"is_exploration" boolean DEFAULT false NOT NULL,
	"data_quality" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "match_outcomes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"impression_id" uuid,
	"user_id" uuid NOT NULL,
	"rfp_id" text NOT NULL,
	"outcome" text NOT NULL,
	"outcome_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reason" text
);
--> statement-breakpoint
ALTER TABLE "match_impressions" ADD CONSTRAINT "match_impressions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "match_outcomes" ADD CONSTRAINT "match_outcomes_impression_id_match_impressions_id_fk" FOREIGN KEY ("impression_id") REFERENCES "public"."match_impressions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "match_outcomes" ADD CONSTRAINT "match_outcomes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_match_impressions_user_rfp" ON "match_impressions" USING btree ("user_id","rfp_id","shown_at");--> statement-breakpoint
CREATE INDEX "idx_match_impressions_shown_at" ON "match_impressions" USING btree ("shown_at");--> statement-breakpoint
CREATE INDEX "idx_match_outcomes_impression" ON "match_outcomes" USING btree ("impression_id");--> statement-breakpoint
CREATE INDEX "idx_match_outcomes_user_rfp" ON "match_outcomes" USING btree ("user_id","rfp_id");