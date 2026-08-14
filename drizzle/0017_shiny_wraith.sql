CREATE TABLE "pipedream_connection_scopes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"connection_id" uuid NOT NULL,
	"classification" text,
	"tool_name" text,
	"scope" text NOT NULL,
	"set_by_jid" text NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pipedream_connection_scopes_exactly_one" CHECK ((
        ("pipedream_connection_scopes"."classification" IS NOT NULL AND "pipedream_connection_scopes"."tool_name" IS NULL)
        OR ("pipedream_connection_scopes"."classification" IS NULL AND "pipedream_connection_scopes"."tool_name" IS NOT NULL)
      )),
	CONSTRAINT "pipedream_connection_scopes_classification_valid" CHECK ("pipedream_connection_scopes"."classification" IS NULL OR "pipedream_connection_scopes"."classification" IN ('read', 'write', 'immediate'))
);
--> statement-breakpoint
CREATE TABLE "pipedream_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"app_slug" text NOT NULL,
	"connector_jid" text NOT NULL,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pipedream_tool_cache" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app_slug" text NOT NULL,
	"tool_name" text NOT NULL,
	"description" text,
	"read_only_hint" boolean,
	"destructive_hint" boolean,
	"idempotent_hint" boolean,
	"refreshed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pipedream_connection_scopes" ADD CONSTRAINT "pipedream_connection_scopes_connection_id_pipedream_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."pipedream_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pipedream_connection_scopes" ADD CONSTRAINT "pipedream_connection_scopes_set_by_jid_contacts_jid_fk" FOREIGN KEY ("set_by_jid") REFERENCES "public"."contacts"("jid") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pipedream_connections" ADD CONSTRAINT "pipedream_connections_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pipedream_connections" ADD CONSTRAINT "pipedream_connections_connector_jid_contacts_jid_fk" FOREIGN KEY ("connector_jid") REFERENCES "public"."contacts"("jid") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pipedream_connection_scopes_connection_idx" ON "pipedream_connection_scopes" USING btree ("connection_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pipedream_connection_scopes_classification_key" ON "pipedream_connection_scopes" USING btree ("connection_id","classification") WHERE "pipedream_connection_scopes"."tool_name" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "pipedream_connection_scopes_tool_key" ON "pipedream_connection_scopes" USING btree ("connection_id","tool_name") WHERE "pipedream_connection_scopes"."classification" IS NULL;--> statement-breakpoint
CREATE INDEX "pipedream_connections_org_app_idx" ON "pipedream_connections" USING btree ("organization_id","app_slug","revoked_at");--> statement-breakpoint
CREATE INDEX "pipedream_connections_connector_idx" ON "pipedream_connections" USING btree ("connector_jid");--> statement-breakpoint
CREATE UNIQUE INDEX "pipedream_tool_cache_app_tool_key" ON "pipedream_tool_cache" USING btree ("app_slug","tool_name");