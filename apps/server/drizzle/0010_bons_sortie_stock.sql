ALTER TYPE "public"."type_mouvement" ADD VALUE 'sortie';--> statement-breakpoint
CREATE TABLE "sortie_stock_lignes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sortie_id" uuid NOT NULL,
	"ordre" integer NOT NULL,
	"produit_id" uuid NOT NULL,
	"quantite" integer NOT NULL,
	"cout_piece_centimes" bigint NOT NULL,
	"prix_vente" bigint,
	"lots" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "sortie_stock_lignes_quantite" CHECK ("sortie_stock_lignes"."quantite" > 0)
);
--> statement-breakpoint
CREATE TABLE "sorties_stock" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"numero" text NOT NULL,
	"date" date NOT NULL,
	"motif" text NOT NULL,
	"notes" text,
	"cree_par" uuid NOT NULL,
	"cree_le" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "achat_lignes" ADD COLUMN "prix_vente" bigint;--> statement-breakpoint
ALTER TABLE "sortie_stock_lignes" ADD CONSTRAINT "sortie_stock_lignes_sortie_id_sorties_stock_id_fk" FOREIGN KEY ("sortie_id") REFERENCES "public"."sorties_stock"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sortie_stock_lignes" ADD CONSTRAINT "sortie_stock_lignes_produit_id_produits_id_fk" FOREIGN KEY ("produit_id") REFERENCES "public"."produits"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sorties_stock" ADD CONSTRAINT "sorties_stock_cree_par_utilisateurs_id_fk" FOREIGN KEY ("cree_par") REFERENCES "public"."utilisateurs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sortie_stock_lignes_sortie_idx" ON "sortie_stock_lignes" USING btree ("sortie_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sorties_stock_numero_uq" ON "sorties_stock" USING btree ("numero");--> statement-breakpoint
CREATE INDEX "sorties_stock_date_idx" ON "sorties_stock" USING btree ("date");