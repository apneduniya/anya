ALTER TABLE "group_participants" DROP CONSTRAINT "group_participants_contact_jid_contacts_jid_fk";
--> statement-breakpoint
ALTER TABLE "group_participants" ADD CONSTRAINT "group_participants_contact_jid_contacts_jid_fk" FOREIGN KEY ("contact_jid") REFERENCES "public"."contacts"("jid") ON DELETE cascade ON UPDATE no action;