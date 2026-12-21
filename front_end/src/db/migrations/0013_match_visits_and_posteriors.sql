CREATE TABLE "match_weight_posteriors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trained_at" timestamp with time zone DEFAULT now() NOT NULL,
	"model_version" text NOT NULL,
	"mean" jsonb NOT NULL,
	"covariance" jsonb NOT NULL,
	"weights" jsonb NOT NULL,
	"choice_count" integer NOT NULL,
	"user_count" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "match_impressions" ADD COLUMN "visit_id" uuid;