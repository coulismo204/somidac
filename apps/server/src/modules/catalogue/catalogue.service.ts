import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { CategorieDto, MarqueDto, PERMISSIONS, ProduitDto } from '@somidac/shared';
import { and, asc, eq, ilike, inArray, or, sql } from 'drizzle-orm';
import { AuditService } from '../../noyau/audit/audit.service';
import { DB, Db, DbOuTx, Tx } from '../../noyau/base/base';
import {
  achatLignes,
  blLignes,
  categories,
  codesBarres,
  conditionnements,
  lots,
  marques,
  packComposants,
  produits,
  sequencesDocuments,
  sites,
} from '../../noyau/base/schema';
import { ErreurMetier } from '../../noyau/commun/erreurs';
import type { UtilisateurConnecte } from '../../noyau/commun/requete';

/** Code interne des produits (P-0001) : série unique, non annuelle. */
export async function codeProduitSuivant(tx: Tx): Promise<string> {
  const [ligne] = await tx
    .insert(sequencesDocuments)
    .values({ type: 'PRD', annee: 0, derniereValeur: 1 })
    .onConflictDoUpdate({
      target: [sequencesDocuments.type, sequencesDocuments.annee],
      set: { derniereValeur: sql`${sequencesDocuments.derniereValeur} + 1` },
    })
    .returning({ valeur: sequencesDocuments.derniereValeur });
  return `P-${String(ligne.valeur).padStart(4, '0')}`;
}

export interface ComposantPack {
  produitId: string;
  code: string;
  designation: string;
  quantite: number;
  stock: number;
  actif: boolean;
  cmpCentimes: number;
}

/**
 * Packs : composition, stock disponible (nombre de packs complets que permettent les composants)
 * et coût d'un pack (somme des coûts moyens de ses composants).
 */
export async function etatPacks(tx: DbOuTx, packIds: string[]) {
  const res = new Map<string, { stock: number; cmpCentimes: number; composants: ComposantPack[] }>();
  if (!packIds.length) return res;
  const lignes = await tx
    .select({
      packId: packComposants.packId,
      produitId: produits.id,
      code: produits.code,
      designation: produits.designation,
      quantite: packComposants.quantite,
      stock: produits.stock,
      actif: produits.actif,
      cmpCentimes: produits.cmpCentimes,
    })
    .from(packComposants)
    .innerJoin(produits, eq(produits.id, packComposants.composantId))
    .where(inArray(packComposants.packId, packIds))
    .orderBy(asc(produits.designation));
  for (const id of packIds) {
    const composants = lignes.filter((l) => l.packId === id).map(({ packId: _p, ...c }) => c);
    const stock = composants.length ? Math.min(...composants.map((c) => (c.actif ? Math.floor(c.stock / c.quantite) : 0))) : 0;
    res.set(id, { stock, cmpCentimes: composants.reduce((t, c) => t + c.cmpCentimes * c.quantite, 0), composants });
  }
  return res;
}

@Injectable()
export class CatalogueService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  // ------------------------------------------------------------------ catégories et marques

  listerCategories() {
    return this.db.select().from(categories).orderBy(asc(categories.type), asc(categories.nom));
  }

  async enregistrerCategorie(id: string | null, dto: CategorieDto, u: UtilisateurConnecte, appareilId: string) {
    return this.db.transaction(async (tx) => {
      try {
        const [c] = id
          ? await tx.update(categories).set(dto).where(eq(categories.id, id)).returning()
          : await tx.insert(categories).values(dto).returning();
        if (!c) throw new ErreurMetier('INTROUVABLE', 'Catégorie introuvable', HttpStatus.NOT_FOUND);
        await this.audit.enregistrer(tx, { action: id ? 'categorie.modifiee' : 'categorie.creee', utilisateurId: u.id, appareilId, entite: 'categorie', entiteId: c.id, apres: c });
        return c;
      } catch (e) {
        throw this.doublon(e, 'Une catégorie porte déjà ce nom');
      }
    });
  }

  listerMarques() {
    return this.db.select().from(marques).orderBy(asc(marques.nom));
  }

  async creerMarque(dto: MarqueDto, u: UtilisateurConnecte, appareilId: string) {
    const [existante] = await this.db.select().from(marques).where(sql`lower(${marques.nom}) = lower(${dto.nom})`);
    if (existante) return existante;
    return this.db.transaction(async (tx) => {
      const [m] = await tx.insert(marques).values(dto).returning();
      await this.audit.enregistrer(tx, { action: 'marque.creee', utilisateurId: u.id, appareilId, entite: 'marque', entiteId: m.id, apres: m });
      return m;
    });
  }

  // ------------------------------------------------------------------ produits

  async lister(options: { recherche?: string; categorieId?: string; inclureInactifs?: boolean; voirCouts: boolean }) {
    const conditions = [];
    if (!options.inclureInactifs) conditions.push(eq(produits.actif, true));
    if (options.categorieId) conditions.push(eq(produits.categorieId, options.categorieId));
    if (options.recherche) {
      const motif = `%${options.recherche.trim()}%`;
      const parCode = this.db.select({ id: codesBarres.produitId }).from(codesBarres).where(eq(codesBarres.code, options.recherche.trim()));
      conditions.push(or(ilike(produits.designation, motif), ilike(produits.code, motif), inArray(produits.id, parCode)));
    }
    const liste = await this.db
      .select({
        p: produits,
        categorie: categories.nom,
        typeCategorie: categories.type,
        marque: marques.nom,
        codeBarre: sql<string | null>`(SELECT cb.code FROM codes_barres cb WHERE cb.produit_id = ${produits.id} ORDER BY cb.code LIMIT 1)`,
        fournisseur: sql<string | null>`(SELECT f.nom FROM achat_lignes al JOIN achats a ON a.id = al.achat_id JOIN fournisseurs f ON f.id = a.fournisseur_id
                                          WHERE al.produit_id = ${produits.id} AND a.statut = 'valide' ORDER BY a.date DESC, a.numero DESC LIMIT 1)`,
      })
      .from(produits)
      .innerJoin(categories, eq(categories.id, produits.categorieId))
      .leftJoin(marques, eq(marques.id, produits.marqueId))
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(asc(produits.designation))
      .limit(2000);
    const ids = liste.map((l) => l.p.id);
    const conds = ids.length ? await this.db.select().from(conditionnements).where(inArray(conditionnements.produitId, ids)).orderBy(asc(conditionnements.nbPieces)) : [];
    const packs = await etatPacks(this.db, liste.filter((l) => l.p.estPack).map((l) => l.p.id));
    return liste.map((l) => ({
      ...this.vue(l.p, { categorie: l.categorie, typeCategorie: l.typeCategorie, marque: l.marque }, conds.filter((c) => c.produitId === l.p.id), [], options.voirCouts, packs.get(l.p.id)),
      codeBarre: l.codeBarre,
      fournisseur: l.fournisseur,
    }));
  }

  async detail(id: string, voirCouts: boolean) {
    const [l] = await this.db
      .select({ p: produits, categorie: categories.nom, typeCategorie: categories.type, marque: marques.nom })
      .from(produits)
      .innerJoin(categories, eq(categories.id, produits.categorieId))
      .leftJoin(marques, eq(marques.id, produits.marqueId))
      .where(eq(produits.id, id));
    if (!l) throw new ErreurMetier('INTROUVABLE', 'Produit introuvable', HttpStatus.NOT_FOUND);
    const conds = await this.db.select().from(conditionnements).where(eq(conditionnements.produitId, id)).orderBy(asc(conditionnements.nbPieces));
    const codes = await this.db.select().from(codesBarres).where(eq(codesBarres.produitId, id));
    const lotsProduit = await this.db
      .select()
      .from(lots)
      .where(and(eq(lots.produitId, id), sql`${lots.quantite} > 0`))
      .orderBy(sql`${lots.datePeremption} ASC NULLS LAST`);
    const pack = l.p.estPack ? (await etatPacks(this.db, [id])).get(id) : undefined;
    return {
      ...this.vue(l.p, { categorie: l.categorie, typeCategorie: l.typeCategorie, marque: l.marque }, conds, codes, voirCouts, pack),
      lots: lotsProduit.map((x) => ({ id: x.id, numero: x.numero, datePeremption: x.datePeremption, quantite: x.quantite })),
    };
  }

  /** Recherche par code-barres (scan) : renvoie le produit et le conditionnement scanné. */
  async parCodeBarres(code: string, voirCouts: boolean) {
    const [c] = await this.db.select().from(codesBarres).where(eq(codesBarres.code, code.trim()));
    if (!c) throw new ErreurMetier('CODE_INCONNU', `Aucun produit pour le code-barres ${code}`, HttpStatus.NOT_FOUND);
    return { produit: await this.detail(c.produitId, voirCouts), conditionnementId: c.conditionnementId };
  }

  async creer(dto: ProduitDto, u: UtilisateurConnecte, appareilId: string) {
    this.verifierConditionnements(dto);
    const estPack = dto.composants.length > 0;
    if (dto.conditionnements.some((c) => c.prixVente != null) && !u.permissions.has(PERMISSIONS.PRIX_MODIFIER)) {
      throw new ErreurMetier('PERMISSION_REFUSEE', "Vous n'avez pas le droit de fixer les prix de vente : laissez-les vides", HttpStatus.FORBIDDEN);
    }
    return this.db.transaction(async (tx) => {
      const [site] = await tx.select().from(sites).limit(1);
      const code = await codeProduitSuivant(tx);
      const [p] = await tx
        .insert(produits)
        .values({
          siteId: site.id,
          code,
          designation: dto.designation,
          categorieId: dto.categorieId,
          marqueId: dto.marqueId ?? null,
          // Un pack n'a ni lot ni seuil propres : ce sont ceux de ses composants.
          suiviLot: estPack ? false : dto.suiviLot,
          seuilAlerte: estPack ? 0 : dto.seuilAlerte,
          actif: dto.actif,
          estPack,
          emplacement: dto.emplacement ?? null,
          creePar: u.id,
        })
        .returning();
      await this.ecrireComposants(tx, p.id, dto);
      const conds = await tx
        .insert(conditionnements)
        .values(dto.conditionnements.map((c) => ({ produitId: p.id, nom: c.nom, nbPieces: c.nbPieces, prixVente: c.prixVente ?? null, actif: c.actif })))
        .returning();
      await this.enregistrerCodes(tx, p.id, dto, conds);
      await this.audit.enregistrer(tx, { action: estPack ? 'pack.cree' : 'produit.cree', utilisateurId: u.id, appareilId, entite: 'produit', entiteId: p.id, apres: { ...dto, code } });
      return { id: p.id, code };
    });
  }

  async modifier(id: string, dto: ProduitDto, u: UtilisateurConnecte, appareilId: string) {
    this.verifierConditionnements(dto);
    return this.db.transaction(async (tx) => {
      const [avant] = await tx.select().from(produits).where(eq(produits.id, id)).for('update');
      if (!avant) throw new ErreurMetier('INTROUVABLE', 'Produit introuvable', HttpStatus.NOT_FOUND);
      const estPack = dto.composants.length > 0;
      if (avant.estPack !== estPack) {
        throw new ErreurMetier(
          'NATURE_PRODUIT',
          avant.estPack ? 'Un pack doit garder au moins un composant' : 'Un produit simple ne peut pas devenir un pack : créez le pack à part',
        );
      }
      const composantsAvant = estPack ? await tx.select().from(packComposants).where(eq(packComposants.packId, id)) : [];
      const condsAvant = await tx.select().from(conditionnements).where(eq(conditionnements.produitId, id));

      // Changer un prix de vente demande la permission « Modifier les prix de vente ».
      const prixChange = dto.conditionnements.some((c) => {
        const ancien = c.id ? condsAvant.find((x) => x.id === c.id) : undefined;
        return (ancien?.prixVente ?? null) !== (c.prixVente ?? null) && !(ancien === undefined && c.prixVente == null);
      });
      if (prixChange && !u.permissions.has(PERMISSIONS.PRIX_MODIFIER)) {
        throw new ErreurMetier('PERMISSION_REFUSEE', "Vous n'avez pas le droit de modifier les prix de vente", HttpStatus.FORBIDDEN);
      }

      await tx
        .update(produits)
        .set({
          designation: dto.designation,
          categorieId: dto.categorieId,
          marqueId: dto.marqueId ?? null,
          suiviLot: estPack ? false : dto.suiviLot,
          seuilAlerte: estPack ? 0 : dto.seuilAlerte,
          actif: dto.actif,
          emplacement: dto.emplacement ?? null,
          modifieLe: new Date(),
        })
        .where(eq(produits.id, id));
      if (estPack) {
        // La nouvelle composition vaut pour les ventes à venir ; les bons déjà validés gardent leurs sorties.
        await tx.delete(packComposants).where(eq(packComposants.packId, id));
        await this.ecrireComposants(tx, id, dto);
      }

      const utilises = new Set([
        ...(await tx.selectDistinct({ id: achatLignes.conditionnementId }).from(achatLignes).where(eq(achatLignes.produitId, id))).map((x) => x.id),
        ...(await tx.selectDistinct({ id: blLignes.conditionnementId }).from(blLignes).where(eq(blLignes.produitId, id))).map((x) => x.id),
      ]);
      const conds: (typeof conditionnements.$inferSelect)[] = [];
      for (const c of dto.conditionnements) {
        const ancien = c.id ? condsAvant.find((x) => x.id === c.id) : undefined;
        if (c.id && !ancien) throw new ErreurMetier('CONDITIONNEMENT_INCONNU', 'Conditionnement inconnu');
        if (ancien && ancien.nbPieces !== c.nbPieces && utilises.has(ancien.id)) {
          throw new ErreurMetier(
            'CONDITIONNEMENT_UTILISE',
            `« ${ancien.nom} » a déjà servi à des achats ou des ventes : son nombre de pièces ne peut plus changer. Créez un nouveau conditionnement.`,
          );
        }
        const [r] = ancien
          ? await tx.update(conditionnements).set({ nom: c.nom, nbPieces: c.nbPieces, prixVente: c.prixVente ?? null, actif: c.actif }).where(eq(conditionnements.id, ancien.id)).returning()
          : await tx.insert(conditionnements).values({ produitId: id, nom: c.nom, nbPieces: c.nbPieces, prixVente: c.prixVente ?? null, actif: c.actif }).returning();
        conds.push(r);
      }
      // Un conditionnement retiré de la liste est désactivé (jamais supprimé : il peut figurer sur des documents).
      const gardes = new Set(conds.map((c) => c.id));
      for (const c of condsAvant.filter((x) => !gardes.has(x.id))) {
        await tx.update(conditionnements).set({ actif: false }).where(eq(conditionnements.id, c.id));
      }
      await tx.delete(codesBarres).where(eq(codesBarres.produitId, id));
      await this.enregistrerCodes(tx, id, dto, conds);

      await this.audit.enregistrer(tx, {
        action: prixChange ? 'produit.prix_modifies' : 'produit.modifie',
        utilisateurId: u.id,
        appareilId,
        entite: 'produit',
        entiteId: id,
        avant: {
          ...avant,
          conditionnements: condsAvant.map((c) => ({ nom: c.nom, nbPieces: c.nbPieces, prixVente: c.prixVente })),
          ...(estPack ? { composants: composantsAvant.map((c) => ({ produitId: c.composantId, quantite: c.quantite })) } : {}),
        },
        apres: dto,
      });
      return { id };
    });
  }

  // ------------------------------------------------------------------ outils

  private verifierConditionnements(dto: ProduitDto) {
    if (dto.conditionnements[0].nbPieces !== 1) {
      throw new ErreurMetier('CONDITIONNEMENT_PIECE', 'Le premier conditionnement doit être la pièce (1 pièce)');
    }
    const noms = dto.conditionnements.map((c) => c.nom.toLowerCase());
    if (new Set(noms).size !== noms.length) throw new ErreurMetier('CONDITIONNEMENT_DOUBLON', 'Deux conditionnements portent le même nom');
    const codes = dto.codesBarres.map((c) => c.code);
    if (new Set(codes).size !== codes.length) throw new ErreurMetier('CODE_BARRE_DOUBLON', 'Le même code-barres est saisi deux fois');
    for (const c of dto.codesBarres) {
      if (c.conditionnement >= dto.conditionnements.length) throw new ErreurMetier('CODE_BARRE_INVALIDE', 'Code-barres rattaché à un conditionnement inexistant');
    }
  }

  /** Composition d'un pack : produits simples, actifs, chacun une fois, au moins deux pièces en tout. */
  private async ecrireComposants(tx: Tx, packId: string, dto: ProduitDto) {
    if (!dto.composants.length) return;
    const ids = dto.composants.map((c) => c.produitId);
    if (new Set(ids).size !== ids.length) throw new ErreurMetier('COMPOSANT_DOUBLON', 'Un même produit figure deux fois dans le pack : augmentez plutôt sa quantité');
    if (ids.includes(packId)) throw new ErreurMetier('PACK_INVALIDE', 'Un pack ne peut pas se contenir lui-même');
    if (dto.composants.reduce((t, c) => t + c.quantite, 0) < 2) throw new ErreurMetier('PACK_INVALIDE', 'Un pack réunit au moins deux pièces');
    const trouves = await tx.select({ id: produits.id, designation: produits.designation, actif: produits.actif, estPack: produits.estPack }).from(produits).where(inArray(produits.id, ids));
    for (const id of ids) {
      const p = trouves.find((x) => x.id === id);
      if (!p || !p.actif) throw new ErreurMetier('PRODUIT_INCONNU', 'Un produit du pack est inconnu ou archivé');
      if (p.estPack) throw new ErreurMetier('PACK_INVALIDE', `« ${p.designation} » est déjà un pack : un pack ne peut pas en contenir un autre`);
    }
    await tx.insert(packComposants).values(dto.composants.map((c) => ({ packId, composantId: c.produitId, quantite: c.quantite })));
  }

  private async enregistrerCodes(tx: Tx, produitId: string, dto: ProduitDto, conds: { id: string }[]) {
    if (!dto.codesBarres.length) return;
    const pris = await tx
      .select({ code: codesBarres.code, produit: produits.designation })
      .from(codesBarres)
      .innerJoin(produits, eq(produits.id, codesBarres.produitId))
      .where(inArray(codesBarres.code, dto.codesBarres.map((c) => c.code)));
    if (pris.length) {
      throw new ErreurMetier('CODE_BARRE_PRIS', `Le code-barres ${pris[0].code} est déjà utilisé par « ${pris[0].produit} »`, HttpStatus.CONFLICT);
    }
    await tx.insert(codesBarres).values(dto.codesBarres.map((c) => ({ code: c.code, produitId, conditionnementId: conds[c.conditionnement]?.id ?? null })));
  }

  private vue(
    p: typeof produits.$inferSelect,
    noms: { categorie: string; typeCategorie: string; marque: string | null },
    conds: (typeof conditionnements.$inferSelect)[],
    codes: (typeof codesBarres.$inferSelect)[],
    voirCouts: boolean,
    pack?: { stock: number; cmpCentimes: number; composants: ComposantPack[] },
  ) {
    const cmpCentimes = pack ? pack.cmpCentimes : p.cmpCentimes;
    return {
      id: p.id,
      code: p.code,
      designation: p.designation,
      categorieId: p.categorieId,
      categorie: noms.categorie,
      typeCategorie: noms.typeCategorie,
      marqueId: p.marqueId,
      marque: noms.marque,
      suiviLot: p.suiviLot,
      seuilAlerte: p.seuilAlerte,
      stock: pack ? pack.stock : p.stock,
      actif: p.actif,
      estPack: p.estPack,
      emplacement: p.emplacement,
      ...(pack
        ? {
            composants: pack.composants.map((c) => ({
              produitId: c.produitId,
              code: c.code,
              designation: c.designation,
              quantite: c.quantite,
              stock: c.stock,
              actif: c.actif,
              ...(voirCouts ? { cmp: Math.round(c.cmpCentimes / 100) } : {}),
            })),
          }
        : {}),
      conditionnements: conds.map((c) => ({ id: c.id, nom: c.nom, nbPieces: c.nbPieces, prixVente: c.prixVente, actif: c.actif })),
      codesBarres: codes.map((c) => ({ code: c.code, conditionnementId: c.conditionnementId })),
      ...(voirCouts ? { cmp: Math.round(cmpCentimes / 100) } : {}),
    };
  }

  private doublon(e: unknown, message: string) {
    const code = (e as { code?: string; cause?: { code?: string } })?.code ?? (e as { cause?: { code?: string } })?.cause?.code;
    if (code === '23505') return new ErreurMetier('DOUBLON', message, HttpStatus.CONFLICT);
    return e;
  }
}
