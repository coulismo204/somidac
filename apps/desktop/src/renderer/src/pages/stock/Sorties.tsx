import { MOTIFS_SORTIE, MotifSortie } from '@somidac/shared';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Champ, Icone, Message } from '../../composants/communs';
import { ApercuDocument, BonStockImprimable, DocumentBonStock, useEntreprise } from '../../composants/Documents';
import { ChoixPeriode, periodesUsuelles } from '../../composants/Rapport';
import { messageErreur, useSession } from '../../contexte';
import { aujourdhuiIso, formaterJour, formaterMontant, formaterNombre } from '../../format';
import type { Produit } from '../produits/FicheProduit';

/**
 * Sorties de stock hors vente par bon de sortie (usage interne, casse, périmés, perte, don) :
 * plusieurs articles, un motif, un numéro BS, puis le bon en PDF.
 */

interface LotEtat {
  id: string;
  numero: string;
  datePeremption: string | null;
  quantite: number;
  perime: boolean;
}
interface ProduitEtat {
  id: string;
  code: string;
  designation: string;
  suiviLot: boolean;
  stock: number;
  lots: LotEtat[];
}
interface Ligne {
  produitId: string;
  code: string;
  designation: string;
  stock: number;
  lots: LotEtat[];
  lotId: string;
  quantite: number;
  prixVente: number | null;
  cmp?: number;
}
interface SortieListe {
  id: string;
  numero: string;
  date: string;
  libelleMotif: string;
  notes: string | null;
  auteur: string;
  articles: number;
  pieces: number;
  valeur?: number;
}
interface SortieDetail {
  id: string;
  numero: string;
  date: string;
  libelleMotif: string;
  notes: string | null;
  auteur: string;
  lignes: { id: string; code: string; designation: string; quantite: number; prixAchat?: number; prixVente: number | null; lots: { numero: string; datePeremption: string | null; quantite: number }[] }[];
}

const lotTexte = (l: { numero: string; datePeremption: string | null }) => [l.numero || 'Sans lot', l.datePeremption && `exp. ${formaterJour(l.datePeremption)}`].filter(Boolean).join(' · ');

/** Données du PDF d'un bon de sortie. */
export function bonDeSortie(d: SortieDetail): BonStockImprimable {
  return {
    sens: 'sortie',
    numero: d.numero,
    date: d.date,
    tiers: { libelle: 'Motif de la sortie', nom: d.libelleMotif },
    references: [['Précision', d.notes]],
    auteur: d.auteur,
    lignes: d.lignes.map((l) => ({
      id: l.id,
      code: l.code,
      designation: l.designation,
      detail: l.lots.some((x) => x.numero || x.datePeremption) ? l.lots.map((x) => `${lotTexte(x)} : ${formaterNombre(x.quantite)}`).join(' / ') : undefined,
      quantite: l.quantite,
      prixAchat: l.prixAchat ?? null,
      prixVente: l.prixVente,
    })),
  };
}

/** Aperçu PDF d'un bon de sortie, chargé par son identifiant. */
export function ApercuSortie({ id, onFermer }: { id: string; onFermer: () => void }) {
  const { appeler } = useSession();
  const entreprise = useEntreprise();
  const [d, setD] = useState<SortieDetail>();
  const [erreur, setErreur] = useState<string>();
  useEffect(() => {
    appeler<SortieDetail>('GET', `/stock/sorties/${id}`).then(setD).catch((e) => setErreur(messageErreur(e)));
  }, [appeler, id]);
  if (erreur) return <Message type="erreur">{erreur}</Message>;
  if (!d || !entreprise) return null;
  return (
    <ApercuDocument titre={`Bon de sortie ${d.numero}`} nomFichier={`Bon-de-sortie-${d.numero}`} onFermer={onFermer}>
      <DocumentBonStock b={bonDeSortie(d)} e={entreprise} />
    </ApercuDocument>
  );
}

export function NouvelleSortie({ onFermer }: { onFermer: (id?: string) => void }) {
  const { appeler, peut } = useSession();
  const voirCouts = peut('couts.voir');
  const [etat, setEtat] = useState<ProduitEtat[]>([]);
  const [prix, setPrix] = useState<Map<string, { prixVente: number | null; cmp?: number }>>(new Map());
  const [entete, setEntete] = useState({ motif: '' as MotifSortie | '', date: aujourdhuiIso(), notes: '' });
  const [lignes, setLignes] = useState<Ligne[]>([]);
  const [recherche, setRecherche] = useState('');
  const [erreur, setErreur] = useState<string>();
  const [envoi, setEnvoi] = useState(false);

  useEffect(() => {
    void Promise.all([appeler<{ produits: ProduitEtat[] }>('GET', '/stock'), appeler<Produit[]>('GET', '/produits')])
      .then(([e, p]) => {
        setEtat(e.produits.filter((x) => x.stock > 0));
        setPrix(new Map(p.map((x) => [x.id, { prixVente: x.conditionnements.find((c) => c.nbPieces === 1 && c.actif)?.prixVente ?? null, cmp: x.cmp }])));
      })
      .catch((e) => setErreur(messageErreur(e)));
  }, [appeler]);

  const ajouter = (valeur: string) => {
    const v = valeur.trim().toLowerCase();
    const p = etat.find((x) => `${x.code} - ${x.designation}`.toLowerCase() === v || x.code.toLowerCase() === v);
    if (!p) return;
    setRecherche('');
    setLignes((l) =>
      l.some((x) => x.produitId === p.id)
        ? l.map((x) => (x.produitId === p.id ? { ...x, quantite: x.quantite + 1 } : x))
        : [...l, { produitId: p.id, code: p.code, designation: p.designation, stock: p.stock, lots: p.lots, lotId: '', quantite: 1, prixVente: prix.get(p.id)?.prixVente ?? null, cmp: prix.get(p.id)?.cmp }],
    );
  };
  const maj = (id: string, champ: Partial<Ligne>) => setLignes((l) => l.map((x) => (x.produitId === id ? { ...x, ...champ } : x)));

  const pieces = lignes.reduce((t, l) => t + l.quantite, 0);
  const valeur = lignes.reduce((t, l) => t + (l.cmp ?? 0) * l.quantite, 0);
  const depasse = lignes.some((l) => l.quantite > (l.lotId ? (l.lots.find((x) => x.id === l.lotId)?.quantite ?? 0) : l.stock));

  const enregistrer = async () => {
    setErreur(undefined);
    setEnvoi(true);
    try {
      const r = await appeler<{ id: string }>('POST', '/stock/sorties', {
        date: entete.date,
        motif: entete.motif,
        notes: entete.notes.trim() || null,
        lignes: lignes.map((l) => ({ produitId: l.produitId, lotId: l.lotId || null, quantite: Number(l.quantite) })),
      });
      onFermer(r.id);
    } catch (e) {
      setErreur(messageErreur(e));
    } finally {
      setEnvoi(false);
    }
  };

  return (
    <>
      <div className="entete-page">
        <h1>Nouvelle sortie de stock</h1>
        <button className="bouton secondaire" onClick={() => onFermer()}>Retour</button>
      </div>
      <div className="carte">
        <div className="corps grille-champs" style={{ gridTemplateColumns: '1fr 180px 2fr' }}>
          <div className="champ">
            <label htmlFor="motif">Motif *</label>
            <select id="motif" value={entete.motif} onChange={(e) => setEntete({ ...entete, motif: e.target.value as MotifSortie })}>
              <option value="">- Choisir -</option>
              {(Object.entries(MOTIFS_SORTIE) as [MotifSortie, string][]).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
          <Champ libelle="Date de sortie *" type="date" value={entete.date} max={aujourdhuiIso()} onChange={(e) => setEntete({ ...entete, date: e.target.value })} />
          <Champ libelle={entete.motif === 'autre' ? 'Précision *' : 'Précision'} placeholder="ex. bénéficiaire, service, circonstance" maxLength={300} value={entete.notes} onChange={(e) => setEntete({ ...entete, notes: e.target.value })} />
        </div>
      </div>

      <div className="carte" style={{ marginTop: 14 }}>
        <div className="entete-carte">
          <input
            list="produits-sortie"
            className="recherche"
            style={{ flex: 1, maxWidth: 620, height: 36, padding: '0 10px', borderRadius: 8, border: '1px solid var(--bord)' }}
            placeholder="Chercher ou scanner un produit en stock"
            value={recherche}
            autoFocus
            onChange={(e) => {
              setRecherche(e.target.value);
              if (etat.some((p) => `${p.code} - ${p.designation}` === e.target.value)) ajouter(e.target.value);
            }}
            onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), ajouter(recherche))}
          />
          <datalist id="produits-sortie">{etat.map((p) => <option key={p.id} value={`${p.code} - ${p.designation}`} />)}</datalist>
        </div>
        {lignes.length === 0 ? (
          <div className="vide">Aucun article.</div>
        ) : (
          <table className="tableau tableau-dense tableau-reception">
            <thead>
              <tr>
                <th style={{ width: 34 }}>N°</th>
                <th style={{ width: 84 }}>Code</th>
                <th>Désignation</th>
                <th className="nombre" style={{ width: 90 }}>En stock</th>
                <th style={{ width: 230 }}>Lot</th>
                <th className="nombre" style={{ width: 90 }}>Qté sortie</th>
                {voirCouts && <th className="nombre" style={{ width: 100 }}>Prix d’achat</th>}
                <th className="nombre" style={{ width: 100 }}>Prix de vente</th>
                <th style={{ width: 40 }} />
              </tr>
            </thead>
            <tbody>
              {lignes.map((l, i) => {
                const dispo = l.lotId ? (l.lots.find((x) => x.id === l.lotId)?.quantite ?? 0) : l.stock;
                return (
                  <tr key={l.produitId}>
                    <td className="secondaire">{i + 1}</td>
                    <td className="mono">{l.code}</td>
                    <td><strong className="designation">{l.designation}</strong></td>
                    <td className="nombre">{formaterNombre(l.stock)}</td>
                    <td className="serre">
                      {l.lots.length > 1 || l.lots.some((x) => x.numero || x.datePeremption) ? (
                        <select value={l.lotId} onChange={(e) => maj(l.produitId, { lotId: e.target.value })}>
                          <option value="">Automatique</option>
                          {l.lots.map((x) => <option key={x.id} value={x.id}>{lotTexte(x)} ({formaterNombre(x.quantite)}){x.perime ? ' - périmé' : ''}</option>)}
                        </select>
                      ) : (
                        <span className="secondaire">-</span>
                      )}
                    </td>
                    <td className="serre">
                      <input className="nombre" type="number" min={1} max={dispo} value={l.quantite} style={l.quantite > dispo ? { borderColor: 'var(--danger)', color: 'var(--danger)' } : undefined} onChange={(e) => maj(l.produitId, { quantite: Math.max(0, Number(e.target.value)) })} />
                    </td>
                    {voirCouts && <td className="nombre">{l.cmp == null ? '-' : formaterNombre(l.cmp)}</td>}
                    <td className="nombre">{l.prixVente == null ? '-' : formaterNombre(l.prixVente)}</td>
                    <td className="serre"><button className="bouton discret petit" aria-label="Retirer" onClick={() => setLignes((x) => x.filter((y) => y.produitId !== l.produitId))}><Icone nom="fermer" taille={14} /></button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="carte" style={{ marginTop: 14 }}>
        <div className="pied-reception">
          <div className="totaux-reception">
            <span>Articles <strong>{lignes.length}</strong></span>
            <span>Pièces <strong>{formaterNombre(pieces)}</strong></span>
            {voirCouts && <span>Valeur au coût <strong>{formaterMontant(valeur)}</strong></span>}
          </div>
          <button className="bouton" disabled={envoi || !entete.motif || !lignes.length || depasse || (entete.motif === 'autre' && !entete.notes.trim())} onClick={() => void enregistrer()}>
            <Icone nom="plus" taille={16} /> {envoi ? 'Enregistrement…' : 'Enregistrer la sortie'}
          </button>
        </div>
        <Message type="erreur">{erreur}</Message>
        {depasse && <div style={{ padding: '0 16px 12px' }}><Message type="attention">Une quantité dépasse le stock disponible.</Message></div>}
      </div>
    </>
  );
}

export function Sorties({ onNouvelle, aImprimer, onImprime }: { onNouvelle: () => void; aImprimer?: string; onImprime: () => void }) {
  const { appeler } = useSession();
  const [, d, a] = periodesUsuelles()[2];
  const [du, setDu] = useState(d);
  const [au, setAu] = useState(a);
  const [liste, setListe] = useState<SortieListe[]>();
  const [pdf, setPdf] = useState<string | undefined>(aImprimer);
  const [erreur, setErreur] = useState<string>();
  const charger = useCallback(() => {
    appeler<SortieListe[]>('GET', `/stock/sorties?du=${du}&au=${au}`).then(setListe).catch((e) => setErreur(messageErreur(e)));
  }, [appeler, du, au]);
  useEffect(charger, [charger]);
  const avecValeur = useMemo(() => liste?.some((x) => x.valeur !== undefined) ?? false, [liste]);
  const nouvelle = liste?.find((x) => x.id === aImprimer);

  return (
    <>
      <div className="barre-outils">
        <ChoixPeriode du={du} au={au} onChange={(x, y) => (setDu(x), setAu(y))} />
        <button className="bouton" style={{ marginLeft: 'auto' }} onClick={onNouvelle}><Icone nom="plus" /> Nouvelle sortie</button>
      </div>
      {nouvelle && <Message type="succes">{`Bon de sortie ${nouvelle.numero} enregistré : ${nouvelle.articles} article(s), ${formaterNombre(nouvelle.pieces)} pièce(s).`}</Message>}
      <Message type="erreur">{erreur}</Message>
      <div className="carte" style={{ marginTop: 12 }}>
        {!liste ? (
          <div className="vide">Chargement…</div>
        ) : liste.length === 0 ? (
          <div className="vide">Aucune sortie sur la période.</div>
        ) : (
          <table className="tableau">
            <thead>
              <tr><th>Bon de sortie</th><th>Motif</th><th className="nombre">Articles</th>{avecValeur && <th className="nombre">Valeur au coût</th>}<th>Saisi par</th><th /></tr>
            </thead>
            <tbody>
              {liste.map((s) => (
                <tr key={s.id}>
                  <td><strong>{formaterJour(s.date)}</strong> <span className="mono">{s.numero}</span></td>
                  <td>{s.libelleMotif}{s.notes && <div className="secondaire">{s.notes}</div>}</td>
                  <td className="nombre">{s.articles}<div className="secondaire">{formaterNombre(s.pieces)} pièces</div></td>
                  {avecValeur && <td className="nombre"><strong>{formaterMontant(s.valeur)}</strong></td>}
                  <td>{s.auteur}</td>
                  <td><div className="actions-ligne"><button className="bouton secondaire petit" onClick={() => setPdf(s.id)}>PDF</button></div></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {pdf && <ApercuSortie id={pdf} onFermer={() => (setPdf(undefined), onImprime())} />}
    </>
  );
}
