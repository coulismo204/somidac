import { Inject, Injectable } from '@nestjs/common';
import { PERMISSIONS } from '@somidac/shared';
import { sql, SQL } from 'drizzle-orm';
import { DB, Db } from '../../noyau/base/base';
import type { UtilisateurConnecte } from '../../noyau/commun/requete';

/** Journaux : VE ventes, CA caisse, MM Mobile Money, BQ banque. */
const JOURNAL: Record<string, string> = { caisse: 'CA', mobile_money: 'MM', banque: 'BQ' };

export interface Ecriture {
  date: string;
  journal: string;
  piece: string;
  libelle: string;
  debit: number;
  credit: number;
  solde?: number;
  lettre?: string | null;
  /** Ordre d'enregistrement, pour départager deux écritures du même jour. */
  ordre: string;
  /** Documents liés, pour le lettrage. */
  liens?: string[];
}

export interface CompteGrandLivre {
  code: string;
  nom: string;
  cumul: { debit: number; credit: number; solde: number };
  ecritures: Ecriture[];
  total: { debit: number; credit: number; solde: number };
}

const n = (v: unknown) => Math.round(Number(v ?? 0));
const lettreDe = (i: number) => (i < 26 ? String.fromCharCode(65 + i) : String.fromCharCode(65 + Math.floor(i / 26) - 1) + String.fromCharCode(65 + (i % 26)));

/**
 * Grand livre, présenté comme l'état préparatoire comptable : par compte, le cumul des
 * mouvements antérieurs, les écritures de la période avec leur solde progressif, le total du
 * compte (cumul compris) et le total général.
 */
@Injectable()
export class GrandLivreService {
  constructor(@Inject(DB) private readonly db: Db) {}

  private async lignes<T>(requete: SQL): Promise<T[]> {
    return (await this.db.execute(requete)).rows as T[];
  }

  /** Assemble les comptes : cumul antérieur, écritures de la période, solde progressif, totaux. */
  private assembler(comptes: Map<string, { code: string; nom: string; ecritures: Ecriture[] }>, du: string, au: string) {
    const res: CompteGrandLivre[] = [];
    for (const c of [...comptes.values()].sort((a, b) => a.code.localeCompare(b.code))) {
      const tri = c.ecritures.filter((e) => e.date <= au).sort((a, b) => a.date.localeCompare(b.date) || a.ordre.localeCompare(b.ordre));
      const avant = tri.filter((e) => e.date < du);
      const periode = tri.filter((e) => e.date >= du);
      const cumul = { debit: avant.reduce((t, e) => t + e.debit, 0), credit: avant.reduce((t, e) => t + e.credit, 0), solde: 0 };
      cumul.solde = cumul.debit - cumul.credit;
      if (!periode.length && cumul.solde === 0) continue; // seuls les comptes mouvementés
      let solde = cumul.solde;
      const ecritures = periode.map((e) => {
        solde += e.debit - e.credit;
        const { liens: _l, ...reste } = e;
        return { ...reste, solde };
      });
      const debit = cumul.debit + periode.reduce((t, e) => t + e.debit, 0);
      const credit = cumul.credit + periode.reduce((t, e) => t + e.credit, 0);
      res.push({ code: c.code, nom: c.nom, cumul, ecritures, total: { debit, credit, solde: debit - credit } });
    }
    const total = { debit: res.reduce((t, c) => t + c.total.debit, 0), credit: res.reduce((t, c) => t + c.total.credit, 0), solde: 0 };
    total.solde = total.debit - total.credit;
    return { du, au, comptes: res, total };
  }

  /**
   * Comptes clients : factures au débit, avoirs et règlements au crédit (montants TTC).
   * Le commercial ne voit que les clients qu'il a livrés.
   */
  async clients(du: string, au: string, u: UtilisateurConnecte, clientId?: string) {
    const vendeur = u.permissions.has(PERMISSIONS.RAPPORTS_TOUS) ? undefined : u.id;
    const filtre = sql`true
      ${clientId ? sql`AND c.id = ${clientId}` : sql``}
      ${vendeur ? sql`AND EXISTS (SELECT 1 FROM bons_livraison b WHERE b.client_id = c.id AND b.cree_par = ${vendeur} AND b.statut <> 'brouillon')` : sql``}`;
    const factures = await this.lignes<{ id: string; client: string; code: string; nom: string; date: string; numero: string; bl: string; ref: string | null; ttc: string; avoirs: string; paye: string; cree: string }>(sql`
      SELECT f.id, c.id AS client, c.code, c.raison_sociale AS nom, f.date::text AS date, f.numero, b.numero AS bl, f.reference_client AS ref,
             f.total_ttc AS ttc, f.montant_avoirs AS avoirs, f.montant_paye AS paye, f.cree_le::text AS cree
        FROM factures f JOIN clients c ON c.id = f.client_id JOIN bons_livraison b ON b.id = f.bl_id WHERE ${filtre}`);
    const avoirs = await this.lignes<{ id: string; facture: string; client: string; date: string; numero: string; fnum: string; motif: string; ttc: string; cree: string }>(sql`
      SELECT a.id, a.facture_id AS facture, c.id AS client, a.date::text AS date, a.numero, f.numero AS fnum, a.motif, a.total_ttc AS ttc, a.cree_le::text AS cree
        FROM avoirs a JOIN factures f ON f.id = a.facture_id JOIN clients c ON c.id = a.client_id WHERE ${filtre}`);
    const paiements = await this.lignes<{ id: string; client: string; date: string; numero: string; ref: string | null; montant: string; statut: string; motif: string | null; annule: string | null; type: string; compte: string; cree: string; factures: string[] }>(sql`
      SELECT p.id, c.id AS client, p.date::text AS date, p.numero, p.reference AS ref, p.montant, p.statut, p.motif_annulation AS motif,
             (p.annule_le AT TIME ZONE current_setting('TimeZone'))::date::text AS annule, k.type::text AS type, k.nom AS compte, p.cree_le::text AS cree,
             array(SELECT pa.facture_id::text FROM paiement_affectations pa WHERE pa.paiement_id = p.id) AS factures
        FROM paiements p JOIN clients c ON c.id = p.client_id JOIN comptes_tresorerie k ON k.id = p.compte_id
       WHERE p.sens = 'client' AND ${filtre}`);
    const clientsActifs = await this.lignes<{ id: string; code: string; nom: string }>(sql`SELECT c.id, c.code, c.raison_sociale AS nom FROM clients c WHERE ${filtre}`);

    const comptes = new Map<string, { code: string; nom: string; ecritures: Ecriture[] }>(clientsActifs.map((c) => [c.id, { code: c.code, nom: c.nom, ecritures: [] }]));
    for (const f of factures) {
      const libelle = `Facture N° ${f.numero} - BL ${f.bl}${f.ref ? ` - commande ${f.ref}` : ''}`;
      comptes.get(f.client)?.ecritures.push({ date: f.date, journal: 'VE', piece: f.numero, libelle, debit: n(f.ttc), credit: 0, ordre: f.cree, liens: [f.id] });
    }
    for (const a of avoirs) {
      comptes.get(a.client)?.ecritures.push({ date: a.date, journal: 'VE', piece: a.numero, libelle: `Avoir N° ${a.numero} sur ${a.fnum} : ${a.motif}`, debit: 0, credit: n(a.ttc), ordre: a.cree, liens: [a.facture] });
    }
    for (const p of paiements) {
      const journal = JOURNAL[p.type] ?? 'CA';
      const libelle = `Règlement ${p.numero}${p.ref ? ` ${p.ref}` : ''} - ${p.compte}`;
      comptes.get(p.client)?.ecritures.push({ date: p.date, journal, piece: p.numero, libelle, debit: 0, credit: n(p.montant), ordre: p.cree, liens: p.statut === 'annule' ? [] : p.factures });
      if (p.statut === 'annule' && p.annule) {
        comptes.get(p.client)?.ecritures.push({ date: p.annule, journal, piece: p.numero, libelle: `Annulation du règlement ${p.numero} : ${p.motif ?? ''}`, debit: n(p.montant), credit: 0, ordre: `${p.cree}~` });
      }
    }

    // Lettrage : une facture soldée et les pièces qui la soldent portent la même lettre.
    const soldees = new Set(factures.filter((f) => n(f.ttc) - n(f.avoirs) - n(f.paye) <= 0).map((f) => f.id));
    for (const c of comptes.values()) {
      const groupes = new Map<string, string>();
      const trouver = (x: string): string => {
        while (groupes.get(x) && groupes.get(x) !== x) x = groupes.get(x)!;
        return x;
      };
      for (const e of c.ecritures) for (const l of e.liens ?? []) groupes.set(l, groupes.get(l) ?? l);
      for (const e of c.ecritures) {
        const ls = e.liens ?? [];
        for (let i = 1; i < ls.length; i++) groupes.set(trouver(ls[i]), trouver(ls[0]));
      }
      const membres = new Map<string, string[]>();
      for (const id of groupes.keys()) membres.set(trouver(id), [...(membres.get(trouver(id)) ?? []), id]);
      const lettres = new Map<string, string>();
      let compteur = 0;
      for (const e of [...c.ecritures].sort((a, b) => a.date.localeCompare(b.date) || a.ordre.localeCompare(b.ordre))) {
        const ls = e.liens ?? [];
        if (!ls.length) continue;
        const racine = trouver(ls[0]);
        if (!(membres.get(racine) ?? []).every((id) => soldees.has(id))) continue;
        if (!lettres.has(racine)) lettres.set(racine, lettreDe(compteur++));
        e.lettre = lettres.get(racine);
      }
    }
    return { type: 'clients' as const, montants: 'TTC', ...this.assembler(comptes, du, au) };
  }

  /** Ventes de chaque commercial : factures au débit, avoirs au crédit (montants HT). */
  async ventes(du: string, au: string, u: UtilisateurConnecte, vendeurId?: string) {
    const vendeur = u.permissions.has(PERMISSIONS.RAPPORTS_TOUS) ? vendeurId : u.id;
    const filtre = vendeur ? sql`b.cree_par = ${vendeur}` : sql`true`;
    const pieces = await this.lignes<{ vendeur: string; identifiant: string; nom: string; date: string; numero: string; client: string; bl: string; ht: string; sens: string; motif: string | null; fnum: string | null; cree: string }>(sql`
      SELECT u.id AS vendeur, u.identifiant, u.nom_complet AS nom, f.date::text AS date, f.numero, c.raison_sociale AS client, b.numero AS bl, f.total_ht AS ht,
             'facture' AS sens, NULL AS motif, NULL AS fnum, f.cree_le::text AS cree
        FROM factures f JOIN bons_livraison b ON b.id = f.bl_id JOIN utilisateurs u ON u.id = b.cree_par JOIN clients c ON c.id = f.client_id WHERE ${filtre}
      UNION ALL
      SELECT u.id, u.identifiant, u.nom_complet, a.date::text, a.numero, c.raison_sociale, b.numero, a.total_ht, 'avoir', a.motif, f.numero, a.cree_le::text
        FROM avoirs a JOIN factures f ON f.id = a.facture_id JOIN bons_livraison b ON b.id = f.bl_id JOIN utilisateurs u ON u.id = b.cree_par JOIN clients c ON c.id = a.client_id WHERE ${filtre}`);
    const comptes = new Map<string, { code: string; nom: string; ecritures: Ecriture[] }>();
    for (const p of pieces) {
      if (!comptes.has(p.vendeur)) comptes.set(p.vendeur, { code: p.identifiant, nom: p.nom, ecritures: [] });
      comptes.get(p.vendeur)!.ecritures.push(
        p.sens === 'facture'
          ? { date: p.date, journal: 'VE', piece: p.numero, libelle: `Facture N° ${p.numero} - ${p.client} - BL ${p.bl}`, debit: n(p.ht), credit: 0, ordre: p.cree }
          : { date: p.date, journal: 'VE', piece: p.numero, libelle: `Avoir N° ${p.numero} sur ${p.fnum} - ${p.client} : ${p.motif ?? ''}`, debit: 0, credit: n(p.ht), ordre: p.cree },
      );
    }
    return { type: 'ventes' as const, montants: 'HT', ...this.assembler(comptes, du, au) };
  }
}
