import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { PERMISSIONS, ReceptionStockDto } from '@somidac/shared';
import { and, eq, sql } from 'drizzle-orm';
import { AuditService } from '../../noyau/audit/audit.service';
import { DB, Db } from '../../noyau/base/base';
import { achats, codesBarres, conditionnements, produits, sites } from '../../noyau/base/schema';
import { ErreurMetier } from '../../noyau/commun/erreurs';
import type { UtilisateurConnecte } from '../../noyau/commun/requete';
import { codeProduitSuivant } from '../catalogue/catalogue.service';
import { AchatsService } from './achats.service';

const TYPES = { bl: 'BL', facture: 'facture' } as const;

/**
 * Réception de marchandises en une étape, depuis le stock : le BL ou la facture du fournisseur,
 * les articles reçus (créés au besoin), leur prix d'achat et de vente. La réception est un achat
 * validé : numéro ACH, entrée en stock lot par lot, coût moyen, dette envers le fournisseur.
 */
@Injectable()
export class ReceptionsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly achats: AchatsService,
    private readonly audit: AuditService,
  ) {}

  async enregistrer(dto: ReceptionStockDto, u: UtilisateurConnecte, appareilId: string) {
    if (dto.lignes.some((l) => l.nouveauProduit) && !u.permissions.has(PERMISSIONS.PRODUITS_GERER)) {
      throw new ErreurMetier('PERMISSION_REFUSEE', "Vous n'avez pas le droit de créer des produits", HttpStatus.FORBIDDEN);
    }
    return this.db.transaction(async (tx) => {
      // Un même BL ou une même facture d'un fournisseur ne se reçoit qu'une fois.
      const [deja] = await tx
        .select({ numero: achats.numero })
        .from(achats)
        .where(and(eq(achats.fournisseurId, dto.fournisseurId), eq(achats.statut, 'valide'), sql`lower(${achats.referenceFournisseur}) = lower(${dto.reference})`));
      if (deja) {
        throw new ErreurMetier('REFERENCE_DEJA_RECUE', `Le ${TYPES[dto.typeDocument]} ${dto.reference} de ce fournisseur est déjà reçu (${deja.numero})`, HttpStatus.CONFLICT);
      }

      const [site] = await tx.select().from(sites).limit(1);
      const nouveaux = new Map<string, string>();
      const prixModifies: { produit: string; conditionnement: string; avant: number | null; apres: number }[] = [];
      const lignes = [];
      for (const [i, l] of dto.lignes.entries()) {
        const n = i + 1;
        let produitId: string;
        let cond: typeof conditionnements.$inferSelect | undefined;
        if (l.nouveauProduit) {
          const np = l.nouveauProduit;
          const cle = np.designation.trim().toLowerCase();
          produitId = nouveaux.get(cle) ?? '';
          if (!produitId) {
            const [existe] = await tx.select({ code: produits.code }).from(produits).where(sql`lower(${produits.designation}) = ${cle}`);
            if (existe) throw new ErreurMetier('PRODUIT_EXISTANT', `Ligne ${n} : « ${np.designation} » existe déjà (${existe.code}) : choisissez-le dans la liste`, HttpStatus.CONFLICT);
            if (np.codeBarre) {
              const [pris] = await tx.select({ code: codesBarres.code }).from(codesBarres).where(eq(codesBarres.code, np.codeBarre));
              if (pris) throw new ErreurMetier('CODE_BARRE_PRIS', `Ligne ${n} : le code-barres ${np.codeBarre} est déjà utilisé`, HttpStatus.CONFLICT);
            }
            const code = await codeProduitSuivant(tx);
            const [p] = await tx
              .insert(produits)
              .values({ siteId: site.id, code, designation: np.designation.trim(), categorieId: np.categorieId, suiviLot: np.suiviLot, seuilAlerte: np.seuilAlerte, creePar: u.id })
              .returning();
            // Le prix de vente passe par le même contrôle que pour un produit existant (ci-dessous).
            [cond] = await tx.insert(conditionnements).values({ produitId: p.id, nom: 'Pièce', nbPieces: 1, prixVente: null }).returning();
            if (np.codeBarre) await tx.insert(codesBarres).values({ code: np.codeBarre, produitId: p.id, conditionnementId: cond.id });
            produitId = p.id;
            nouveaux.set(cle, p.id);
          }
        } else {
          produitId = l.produitId!;
        }
        const [p] = await tx.select().from(produits).where(eq(produits.id, produitId));
        if (!p || !p.actif) throw new ErreurMetier('PRODUIT_INCONNU', `Ligne ${n} : produit inconnu ou archivé`);
        if (!cond) {
          [cond] = l.conditionnementId
            ? await tx.select().from(conditionnements).where(and(eq(conditionnements.id, l.conditionnementId), eq(conditionnements.produitId, p.id)))
            : await tx.select().from(conditionnements).where(and(eq(conditionnements.produitId, p.id), eq(conditionnements.nbPieces, 1), eq(conditionnements.actif, true)));
          if (!cond) throw new ErreurMetier('CONDITIONNEMENT_INVALIDE', `Ligne ${n} : conditionnement inconnu pour « ${p.designation} »`);
        }
        // Prix de vente saisi : il met à jour la fiche du produit (droit « modifier les prix »).
        if (l.prixVente != null && cond.prixVente !== l.prixVente) {
          if (!u.permissions.has(PERMISSIONS.PRIX_MODIFIER)) {
            throw new ErreurMetier('PERMISSION_REFUSEE', `Ligne ${n} : vous n'avez pas le droit de modifier le prix de vente de « ${p.designation} »`, HttpStatus.FORBIDDEN);
          }
          await tx.update(conditionnements).set({ prixVente: l.prixVente }).where(eq(conditionnements.id, cond.id));
          prixModifies.push({ produit: p.designation, conditionnement: cond.nom, avant: cond.prixVente, apres: l.prixVente });
          cond = { ...cond, prixVente: l.prixVente };
        }
        lignes.push({ produitId: p.id, conditionnementId: cond.id, quantite: l.quantite, prixUnitaire: l.prixAchat, numeroLot: l.numeroLot ?? null, datePeremption: l.datePeremption ?? null });
      }

      const id = await this.achats.creerDans(
        tx,
        { fournisseurId: dto.fournisseurId, date: dto.date, referenceFournisseur: dto.reference, notes: dto.notes, montantPaye: dto.montantPaye, comptePaiementId: dto.comptePaiementId ?? null, lignes, frais: [] },
        u.id,
      );
      await tx.update(achats).set({ typeDocument: dto.typeDocument }).where(eq(achats.id, id));
      const r = await this.achats.validerDans(tx, id, u.id, appareilId);
      if (prixModifies.length) {
        await this.audit.enregistrer(tx, { action: 'produit.prix_modifies', utilisateurId: u.id, appareilId, entite: 'achat', entiteId: id, details: { reception: r.numero, prix: prixModifies } });
      }
      await this.audit.enregistrer(tx, {
        action: 'reception.enregistree',
        utilisateurId: u.id,
        appareilId,
        entite: 'achat',
        entiteId: id,
        details: { numero: r.numero, reference: dto.reference, typeDocument: dto.typeDocument, lignes: lignes.length, nouveauxProduits: nouveaux.size, total: r.total },
      });
      return { ...r, nouveauxProduits: nouveaux.size, prixModifies: prixModifies.length };
    });
  }

  /** Bon d'entrée en stock : quantités reçues, prix d'achat et prix de vente à la réception. */
  async bon(id: string) {
    const [a] = (
      await this.db.execute(sql`
        SELECT a.id, a.numero, a.date::text AS date, a.type_document AS "typeDocument", a.reference_fournisseur AS reference, a.statut,
               f.nom AS fournisseur, f.telephone AS "telephoneFournisseur", u.nom_complet AS auteur
          FROM achats a JOIN fournisseurs f ON f.id = a.fournisseur_id LEFT JOIN utilisateurs u ON u.id = coalesce(a.valide_par, a.cree_par)
         WHERE a.id = ${id}`)
    ).rows as { id: string; numero: string | null; date: string; typeDocument: string; reference: string | null; statut: string; fournisseur: string; telephoneFournisseur: string | null; auteur: string | null }[];
    if (!a) throw new ErreurMetier('INTROUVABLE', 'Réception introuvable', HttpStatus.NOT_FOUND);
    if (a.statut !== 'valide') throw new ErreurMetier('ACHAT_NON_VALIDE', "Cet achat n'est pas encore validé : rien n'est entré en stock");
    const lignes = (
      await this.db.execute(sql`
        SELECT l.id, p.code, p.designation, c.nom AS conditionnement, c.nb_pieces AS "nbPieces", l.quantite, l.prix_unitaire AS "prixAchat",
               coalesce(l.prix_vente, c.prix_vente) AS "prixVente", l.numero_lot AS "numeroLot", l.date_peremption::text AS "datePeremption"
          FROM achat_lignes l JOIN produits p ON p.id = l.produit_id JOIN conditionnements c ON c.id = l.conditionnement_id
         WHERE l.achat_id = ${id} ORDER BY l.ordre`)
    ).rows as { id: string; code: string; designation: string; conditionnement: string; nbPieces: number; quantite: number; prixAchat: string; prixVente: string | null; numeroLot: string | null; datePeremption: string | null }[];
    return {
      ...a,
      lignes: lignes.map((l) => ({ ...l, prixAchat: Number(l.prixAchat), prixVente: l.prixVente == null ? null : Number(l.prixVente) })),
    };
  }

  /** Réceptions de la période : valeur d'achat et bénéfice attendu aux prix de vente actuels. */
  async lister(du: string, au: string) {
    const lignes = (
      await this.db.execute(sql`
        SELECT a.id, a.numero, a.date::text AS date, a.type_document AS "typeDocument", a.reference_fournisseur AS reference, f.nom AS fournisseur, a.total,
               a.total - a.montant_paye AS "resteDu",
               (SELECT count(*) FROM achat_lignes l WHERE l.achat_id = a.id)::int AS articles,
               (SELECT coalesce(sum(l.quantite_pieces), 0) FROM achat_lignes l WHERE l.achat_id = a.id)::int AS pieces,
               (SELECT bool_and(c.prix_vente IS NOT NULL) FROM achat_lignes l JOIN conditionnements c ON c.id = l.conditionnement_id WHERE l.achat_id = a.id) AS "tousPrix",
               (SELECT coalesce(sum(l.quantite * c.prix_vente), 0) FROM achat_lignes l JOIN conditionnements c ON c.id = l.conditionnement_id WHERE l.achat_id = a.id) AS "valeurVente"
          FROM achats a JOIN fournisseurs f ON f.id = a.fournisseur_id
         WHERE a.statut = 'valide' AND a.date >= ${du} AND a.date <= ${au}
         ORDER BY a.date DESC, a.numero DESC`)
    ).rows as { id: string; numero: string; date: string; typeDocument: string; reference: string | null; fournisseur: string; total: string; resteDu: string; articles: number; pieces: number; tousPrix: boolean; valeurVente: string }[];
    return lignes.map((l) => ({
      ...l,
      total: Number(l.total),
      resteDu: Number(l.resteDu),
      valeurVente: Number(l.valeurVente),
      beneficeAttendu: l.tousPrix ? Number(l.valeurVente) - Number(l.total) : null,
    }));
  }
}
