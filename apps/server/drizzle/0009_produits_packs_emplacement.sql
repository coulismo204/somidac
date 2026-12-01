CREATE TABLE "pack_composants" (
	"pack_id" uuid NOT NULL,
	"composant_id" uuid NOT NULL,
	"quantite" integer NOT NULL,
	CONSTRAINT "pack_composants_pack_id_composant_id_pk" PRIMARY KEY("pack_id","composant_id"),
	CONSTRAINT "pack_composants_quantite_positive" CHECK ("pack_composants"."quantite" > 0)
);
--> statement-breakpoint
ALTER TABLE "produits" ADD COLUMN "est_pack" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "produits" ADD COLUMN "emplacement" text;--> statement-breakpoint
ALTER TABLE "pack_composants" ADD CONSTRAINT "pack_composants_pack_id_produits_id_fk" FOREIGN KEY ("pack_id") REFERENCES "public"."produits"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pack_composants" ADD CONSTRAINT "pack_composants_composant_id_produits_id_fk" FOREIGN KEY ("composant_id") REFERENCES "public"."produits"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pack_composants_composant_idx" ON "pack_composants" USING btree ("composant_id");