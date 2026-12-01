import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { MOTIFS_SORTIE, PERMISSIONS, SortieStockDto } from '@somidac/shared';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { AuditService } from '../../noyau/audit/audit.service';
import { DB, Db } from '../../noyau/base/base';
import { conditionnements, lots, produits, sortieStockLignes, sortiesStock, utilisateurs } from '../../noyau/base/schema';
import { ErreurMetier } from '../../noyau/commun/erreurs';
import type { UtilisateurConnecte } from '../../noyau/commun/requete';
import { SequencesService } from '../../noyau/sequences/sequences.service';
import { aujourdhui, StockService, TypeMouvement } from './stock.service';

/** Mouvement de stock de chaque motif : casse et péremption gardent leur type, le reste est une sortie diverse. */
const TYPE: Record<keyof typeof MOTIFS_SORTIE, TypeMouvement> = {
  usage_interne: 'sortie',
  casse: 'casse',
  peremption: 'peremption',
  perte: 'sortie',
  don: 'sortie',
  autre: 'sortie',
};

/** Le bon de sortie montre les coûts à qui les voit, et à qui saisit les sorties (il en signe le bon). */
export const voitCoutsSorties = (u: UtilisateurConnecte) => u.permissions.has(PERMISSIONS.COUTS_VOIR) || u.permissions.has(PERMISSIONS.STOCK_AJUSTER);

/**
 * Bon de sortie de stock hors vente (usage interne, casse, périmés, perte, don) : plusieurs articles,
 * un motif, un numéro BS. Chaque article sort lot par lot (celui qui périme en premier d'abord).
 */
@Injectable()
export class SortiesStockService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly stock: StockService,
    private readonly sequences: SequencesService,
    private readonly audit: AuditService,
  ) {}

  async enregistrer(dto: SortieStockDto, u: UtilisateurConnecte, appareilId: string) {
    if (dto.date > aujourdhui()) throw new ErreurMetier('DATE_FUTURE', 'La date de sortie ne peut pas être dans le futur');
    const ids = dto.lignes.map((l) => l.produitId);
    if (new Set(ids).size !== ids.length) throw new ErreurMetier('LIGNE_DOUBLON', 'Un même produit figure deux fois : regroupez les quantités');
    return this.db.transaction(async (tx) => {
      const numero = await this.sequences.suivant(tx, 'BS', new Date(`${dto.date}T12:00:00`));
      const [s] = await tx.insert(sortiesStock).values({ numero, date: dto.date, motif: dto.motif, notes: dto.notes ?? null, creePar: u.id }).returning();
      const libelle = `${MOTIFS_SORTIE[dto.motif]} - ${numero}${dto.notes ? ` : ${dto.notes}` : ''}`;
      const prix = await tx
        .select({ produitId: conditionnements.produitId, prixVente: conditionnements.prixVente })
        .from(conditionnements)
        .where(and(inArray(conditionnements.produitId, ids), eq(conditionnements.nbPieces, 1), eq(conditionnements.actif, true)));
      let total = 0;
      // Produits traités dans un ordre fixe : deux sorties simultanées s'attendent au lieu de se bloquer.
      const ordre = [...dto.lignes.entries()].sort(([, a], [, b]) => a.produitId.localeCompare(b.produitId));
      for (const [i, l] of ordre) {
        const [p] = await tx.select({ designation: produits.designation, suiviLot: produits.suiviLot, actif: produits.actif }).from(produits).where(eq(produits.id, l.produitId));
        if (!p) throw new ErreurMetier('PRODUIT_INTROUVABLE', `Ligne ${i + 1} : produit introuvable`, HttpStatus.NOT_FOUND);
        if (l.lotId) {
          const [lot] = await tx.select({ id: lots.id }).from(lots).where(and(eq(lots.id, l.lotId), eq(lots.produitId, l.produitId)));
          if (!lot) throw new ErreurMetier('LOT_INTROUVABLE', `Ligne ${i + 1} : ce lot n'appartient pas à « ${p.designation} »`);
        }
        const sorties = await this.stock.sortie(tx, {
          produitId: l.produitId,
          quantite: l.quantite,
          lotId: l.lotId ?? null,
          type: TYPE[dto.motif],
          document: { type: 'sortie_stock', id: s.id },
          motif: libelle,
          utilisateurId: u.id,
        });
        const detail = await tx.select({ id: lots.id, numero: lots.numero, datePeremption: lots.datePeremption }).from(lots).where(inArray(lots.id, sorties.map((x) => x.lotId)));
        const cout = Math.round(sorties.reduce((t, x) => t + x.quantite * x.coutCentimes, 0) / l.quantite);
        total += cout * l.quantite;
        await tx.insert(sortieStockLignes).values({
          sortieId: s.id,
          ordre: i,
          produitId: l.produitId,
          quantite: l.quantite,
          coutPieceCentimes: cout,
          prixVente: prix.find((x) => x.produitId === l.produitId)?.prixVente ?? null,
          lots: sorties.map((x) => {
            const d = detail.find((y) => y.id === x.lotId);
            return { numero: d?.numero ?? '', datePeremption: d?.datePeremption ?? null, quantite: x.quantite };
          }),
        });
      }
      await this.audit.enregistrer(tx, {
        action: 'stock.bon_sortie',
        utilisateurId: u.id,
        appareilId,
        entite: 'sortie_stock',
        entiteId: s.id,
        details: { numero, motif: dto.motif, notes: dto.notes ?? null, lignes: dto.lignes.length, valeur: Math.round(total / 100) },
      });
      return { id: s.id, numero, lignes: dto.lignes.length, ...(voitCoutsSorties(u) ? { valeur: Math.round(total / 100) } : {}) };
    });
  }

  async lister(du: string, au: string, u: UtilisateurConnecte) {
    const couts = voitCoutsSorties(u);
    const lignes = (
      await this.db.execute(sql`
        SELECT s.id, s.numero, s.date::text AS date, s.motif, s.notes, x.nom_complet AS auteur,
               count(l.id)::int AS articles, coalesce(sum(l.quantite), 0)::int AS pieces,
               round(coalesce(sum(l.quantite * l.cout_piece_centimes), 0) / 100.0) AS valeur
          FROM sorties_stock s JOIN utilisateurs x ON x.id = s.cree_par LEFT JOIN sortie_stock_lignes l ON l.sortie_id = s.id
         WHERE s.date >= ${du} AND s.date <= ${au}
         GROUP BY s.id, x.nom_complet
         ORDER BY s.date DESC, s.numero DESC`)
    ).rows as { id: string; numero: string; date: string; motif: string; notes: string | null; auteur: string; articles: number; pieces: number; valeur: string }[];
    return lignes.map(({ valeur, ...l }) => ({ ...l, libelleMotif: MOTIFS_SORTIE[l.motif as keyof typeof MOTIFS_SORTIE] ?? l.motif, ...(couts ? { valeur: Number(valeur) } : {}) }));
  }

  async detail(id: string, u: UtilisateurConnecte) {
    const couts = voitCoutsSorties(u);
    const [s] = await this.db
      .select({ s: sortiesStock, auteur: utilisateurs.nomComplet })
      .from(sortiesStock)
      .innerJoin(utilisateurs, eq(utilisateurs.id, sortiesStock.creePar))
      .where(eq(sortiesStock.id, id));
    if (!s) throw new ErreurMetier('INTROUVABLE', 'Bon de sortie introuvable', HttpStatus.NOT_FOUND);
    const lignes = await this.db
      .select({ l: sortieStockLignes, code: produits.code, designation: produits.designation })
      .from(sortieStockLignes)
      .innerJoin(produits, eq(produits.id, sortieStockLignes.produitId))
      .where(eq(sortieStockLignes.sortieId, id))
      .orderBy(asc(sortieStockLignes.ordre));
    return {
      id: s.s.id,
      numero: s.s.numero,
      date: s.s.date,
      motif: s.s.motif,
      libelleMotif: MOTIFS_SORTIE[s.s.motif as keyof typeof MOTIFS_SORTIE] ?? s.s.motif,
      notes: s.s.notes,
      auteur: s.auteur,
      lignes: lignes.map(({ l, code, designation }) => ({
        id: l.id,
        code,
        designation,
        quantite: l.quantite,
        prixVente: l.prixVente,
        lots: l.lots as { numero: string; datePeremption: string | null; quantite: number }[],
        ...(couts ? { prixAchat: Math.round(l.coutPieceCentimes / 100) } : {}),
      })),
    };
  }
}
