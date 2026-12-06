CREATE TABLE "player_salary" (
	"id" serial PRIMARY KEY NOT NULL,
	"player_id" text NOT NULL,
	"year_month" integer NOT NULL,
	"payslip" "bytea" NOT NULL,
	"paid_at" bigint DEFAULT 0 NOT NULL,
	"closed_at" bigint DEFAULT 0 NOT NULL,
	"activity_millis" bigint DEFAULT 0 NOT NULL,
	"initial_character_fans" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "master_CompanySalarySetting" (
	"Id" text NOT NULL,
	"CalcActivateYear" integer NOT NULL,
	"CalcActivateMonth" integer NOT NULL,
	"FunctionUnlockConditionId" text NOT NULL,
	"PointCoefficientPermil" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "master_Salary" (
	"Type" integer NOT NULL,
	"Threshold" bigint NOT NULL,
	"Amount" integer
);
--> statement-breakpoint
ALTER TABLE "player_salary" ADD CONSTRAINT "player_salary_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "player_salary_player_year_month_idx" ON "player_salary" USING btree ("player_id","year_month");--> statement-breakpoint
CREATE UNIQUE INDEX "master_company_salary_setting_id_idx" ON "master_CompanySalarySetting" USING btree ("Id");--> statement-breakpoint
CREATE UNIQUE INDEX "master_salary_type_threshold_idx" ON "master_Salary" USING btree ("Type","Threshold");