import { PERMISSIONS } from '@somidac/shared';
import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { Champ, Icone, Message, Modale } from '../../composants/communs';
import { ApercuDocument, BonStockImprimable, DocumentBonStock, useEntreprise } from '../../composants/Documents';
import { ChoixPeriode, periodesUsuelles } from '../../composants/Rapport';
import { messageErreur, useSession } from '../../contexte';
import { lireClasseur, versDateIso } from '../../exports/lecture-xlsx';
import { creerXlsx } from '../../exports/xlsx';
import { aujourdhuiIso, formaterJour, formaterMontant, formaterNombre } from '../../format';
import type { Fournisseur } from '../achats/Fournisseurs';
import type { Categorie, Produit } from '../produits/FicheProduit';
import { ChoixCompte, useComptes } from '../tresorerie/Paiements';

/**
 * Entrées de stock par réception (procédure « Nouvelle réception ») : le BL ou la facture du
 * fournisseur, les articles reçus, leur prix d'achat et de vente. La réception est enregistrée
 * en une fois comme un achat validé.
 */

interface LigneReception {
  cle: number;
  produitId?: string;
  nouveau?: { designation: string; categorieId: string; codeBarre: string; suiviLot: boolean };
  code: string;
  codeBarre: string;
  designation: string;
  suiviLot: boolean;
  conditionnementId?: string;
  nbPieces: number;
  quantite: number;
  prixAchat: number;
  prixVente: number | '';
  numeroLot: string;
  datePeremption: string;
}

interface ReceptionListe {
  id: string;
  numero: string;
  date: string;
  typeDocument: 'bl' | 'facture';
  reference: string | null;
  fournisseur: string;
  total: number;
  resteDu: number;
  articles: number;
  pieces: number;
  beneficeAttendu: number | null;
}

let compteurLignes = 0;
const marge = (achat: number, vente: number | '') => (vente === '' || !vente ? null : Math.round(((vente - achat) * 1000) / vente) / 10);

// ------------------------------------------------------------------ fournisseur et produit créés sur place

function NouveauFournisseur({ onFermer }: { onFermer: (f?: Fournisseur) => void }) {
  const { appeler } = useSession();
  const [f, setF] = useState({ nom: '', telephone: '', adresse: '' });
  const [erreur, setErreur] = useState<string>();
  const creer = async (e: FormEvent) => {
    e.preventDefault();
    try {
      onFermer(await appeler<Fournisseur>('POST', '/fournisseurs', { ...f, telephone: f.telephone || null, adresse: f.adresse || null }));
    } catch (err) {
      setErreur(messageErreur(err));
    }
  };
  return (
    <Modale titre="Nouveau fournisseur" onFermer={() => onFermer()}>
      <form onSubmit={creer} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <Champ libelle="Nom" value={f.nom} onChange={(e) => setF({ ...f, nom: e.target.value })} required autoFocus />
        <Champ libelle="Téléphone" value={f.telephone} onChange={(e) => setF({ ...f, telephone: e.target.value })} />
        <Champ libelle="Adresse" value={f.adresse} onChange={(e) => setF({ ...f, adresse: e.target.value })} />
        <Message type="erreur">{erreur}</Message>
        <div className="actions">
          <button type="button" className="bouton secondaire" onClick={() => onFermer()}>Annuler</button>
          <button className="bouton">Créer et choisir</button>
        </div>
      </form>
    </Modale>
  );
}

function NouveauProduit({ categories, designation, onFermer }: { categories: Categorie[]; designation: string; onFermer: (l?: LigneReception['nouveau']) => void }) {
  const [f, setF] = useState({ designation, categorieId: '', codeBarre: '', suiviLot: false });
  return (
    <Modale titre="Nouveau produit" onFermer={() => onFermer()}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onFermer(f);
        }}
        style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
      >
        <Champ libelle="Désignation" value={f.designation} onChange={(e) => setF({ ...f, designation: e.target.value })} required autoFocus />
        <div className="champ">
          <label htmlFor="cat-nouveau">Catégorie</label>
          <select
            id="cat-nouveau"
            value={f.categorieId}
            required
            onChange={(e) => setF({ ...f, categorieId: e.target.value, suiviLot: categories.find((c) => c.id === e.target.value)?.type === 'cosmetique' })}
          >
            <option value="">- Choisir -</option>
            {categories.filter((c) => c.actif).map((c) => <option key={c.id} value={c.id}>{c.nom}</option>)}
          </select>
        </div>
        <Champ libelle="Code-barres" value={f.codeBarre} onChange={(e) => setF({ ...f, codeBarre: e.target.value })} />
        <label className="case"><input type="checkbox" checked={f.suiviLot} onChange={(e) => setF({ ...f, suiviLot: e.target.checked })} /> Suivi par lot et péremption</label>
        <div className="actions">
          <button type="button" className="bouton secondaire" onClick={() => onFermer()}>Annuler</button>
          <button className="bouton">Ajouter à la réception</button>
        </div>
      </form>
    </Modale>
  );
}

// ------------------------------------------------------------------ import d'un fichier

const COLONNES_IMPORT = ['Désignation', 'Code', 'Code-barres', 'Catégorie', 'Quantité', 'Prix d’achat', 'Prix de vente', 'Lot', 'Péremption'];
const norm = (t: string) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[’']/g, "'").replace(/\*/g, '').trim().toLowerCase();

function modeleImport() {
  return creerXlsx({
    titre: 'Réception',
    sousTitre: 'Une ligne par article reçu. Quantité en pièces. Code ou code-barres pour un produit connu ; sinon la catégorie.',
    colonnes: COLONNES_IMPORT.map((t, i) => ({ titre: t, type: i >= 4 && i <= 6 ? ('nombre' as const) : ('texte' as const), largeur: i === 0 ? 32 : 14 })),
    lignes: [
      ['Savon karité 200 g', 'P-0001', '', '', 48, 210, 350, 'L2611', '31/01/2028'],
      ['Seau 10 L', '', '', 'Ménage et entretien', 10, 1200, 2000, '', ''],
    ],
  });
}

/** Lignes d'un fichier rempli : produit retrouvé par code, code-barres ou désignation, sinon nouveau. */
async function lireImport(fichier: File, produits: Produit[], categories: Categorie[]): Promise<{ lignes: LigneReception[]; erreurs: string[] }> {
  const feuilles = await lireClasseur(await fichier.arrayBuffer());
  const erreurs: string[] = [];
  const lignes: LigneReception[] = [];
  for (const f of feuilles) {
    const ie = f.lignes.slice(0, 10).findIndex((l) => l.cellules.some((c) => typeof c === 'string' && norm(c) === 'designation'));
    if (ie < 0) continue;
    const entete = f.lignes[ie].cellules.map((c) => (typeof c === 'string' ? norm(c) : ''));
    const col = (t: string) => entete.indexOf(norm(t));
    const v = (cells: unknown[], t: string) => (col(t) >= 0 ? cells[col(t)] : null);
    for (const l of f.lignes.slice(ie + 1)) {
      const c = l.cellules;
      const texte = (t: string) => {
        const x = v(c, t);
        return x == null ? '' : typeof x === 'number' && (t === 'Code-barres' || t === 'Lot') ? String(Math.round(x)) : String(x).trim();
      };
      const nombre = (t: string) => {
        const x = v(c, t);
        return x == null || x === '' ? NaN : typeof x === 'number' ? x : Number(String(x).replace(/[\s  ]/g, '').replace(',', '.'));
      };
      const designation = texte('Désignation');
      if (!designation) continue;
      const quantite = nombre('Quantité');
      const prixAchat = nombre('Prix d’achat');
      const prixVente = nombre('Prix de vente');
      if (!Number.isInteger(quantite) || quantite <= 0) erreurs.push(`Ligne ${l.numero} : quantité invalide`);
      if (!Number.isFinite(prixAchat) || prixAchat < 0) erreurs.push(`Ligne ${l.numero} : prix d’achat invalide`);
      const peremption = versDateIso(v(c, 'Péremption') as never);
      if (peremption === undefined) erreurs.push(`Ligne ${l.numero} : date de péremption invalide (JJ/MM/AAAA)`);
      const code = texte('Code');
      const codeBarre = texte('Code-barres');
      const p =
        (code && produits.find((x) => x.code.toLowerCase() === code.toLowerCase())) ||
        (codeBarre && produits.find((x) => x.codesBarres.some((b) => b.code === codeBarre))) ||
        produits.find((x) => norm(x.designation) === norm(designation));
      const base = { cle: ++compteurLignes, quantite: Math.round(quantite) || 0, prixAchat: Math.round(prixAchat) || 0, prixVente: (Number.isFinite(prixVente) ? Math.round(prixVente) : '') as number | '', numeroLot: texte('Lot'), datePeremption: peremption ?? '' };
      if (p) {
        const piece = p.conditionnements.find((x) => x.nbPieces === 1 && x.actif) ?? p.conditionnements[0];
        lignes.push({ ...base, produitId: p.id, code: p.code, codeBarre: p.codesBarres[0]?.code ?? '', designation: p.designation, suiviLot: p.suiviLot, conditionnementId: piece.id, nbPieces: 1 });
      } else {
        const cat = categories.find((x) => norm(x.nom) === norm(texte('Catégorie')));
        if (!cat) {
          erreurs.push(`Ligne ${l.numero} : « ${designation} » est un nouveau produit, indiquez sa catégorie (${texte('Catégorie') || 'vide'} inconnue)`);
          continue;
        }
        lignes.push({ ...base, nouveau: { designation, categorieId: cat.id, codeBarre, suiviLot: cat.type === 'cosmetique' }, code: 'Nouveau', codeBarre, designation, suiviLot: cat.type === 'cosmetique', nbPieces: 1 });
      }
    }
  }
  if (!lignes.length && !erreurs.length) erreurs.push('Aucun article trouvé : utilisez le modèle (colonne « Désignation »).');
  return { lignes, erreurs };
}

// ------------------------------------------------------------------ saisie d'une réception

export function NouvelleReception({ onFermer }: { onFermer: (fait?: string, id?: string) => void }) {
  const { appeler, peut } = useSession();
  const comptes = useComptes();
  const [fournisseurs, setFournisseurs] = useState<Fournisseur[]>([]);
  const [produits, setProduits] = useState<Produit[]>([]);
  const [categories, setCategories] = useState<Categorie[]>([]);
  const [entete, setEntete] = useState({ typeDocument: 'bl' as 'bl' | 'facture', fournisseurId: '', reference: '', date: aujourdhuiIso(), montantPaye: 0, comptePaiementId: '' });
  const [lignes, setLignes] = useState<LigneReception[]>([]);
  const [recherche, setRecherche] = useState('');
  const [modale, setModale] = useState<'fournisseur' | 'produit'>();
  const [erreur, setErreur] = useState<string>();
  const [erreursImport, setErreursImport] = useState<string[]>([]);
  const [envoi, setEnvoi] = useState(false);
  const fichier = useRef<HTMLInputElement>(null);
  const peutPrix = peut(PERMISSIONS.PRIX_MODIFIER);

  useEffect(() => {
    void Promise.all([appeler<Fournisseur[]>('GET', '/fournisseurs'), appeler<Produit[]>('GET', '/produits'), appeler<Categorie[]>('GET', '/categories')])
      .then(([f, p, c]) => (setFournisseurs(f.filter((x) => x.actif)), setProduits(p.filter((x) => !x.estPack)), setCategories(c)))
      .catch((e) => setErreur(messageErreur(e)));
  }, [appeler]);

  const ajouter = (texte: string) => {
    const t = texte.trim();
    if (!t) return;
    const p =
      produits.find((x) => x.codesBarres.some((c) => c.code === t)) ??
      produits.find((x) => x.code.toLowerCase() === t.toLowerCase()) ??
      produits.find((x) => `${x.code} - ${x.designation}`.toLowerCase() === t.toLowerCase()) ??
      produits.find((x) => x.designation.toLowerCase() === t.toLowerCase());
    if (!p) {
      if (peut(PERMISSIONS.PRODUITS_GERER)) setModale('produit');
      return;
    }
    const parCode = p.codesBarres.find((c) => c.code === t)?.conditionnementId;
    const actifs = p.conditionnements.filter((c) => c.actif);
    const cond = actifs.find((c) => c.id === parCode) ?? actifs[0];
    setLignes((l) => [...l, { cle: ++compteurLignes, produitId: p.id, code: p.code, codeBarre: p.codesBarres[0]?.code ?? '', designation: p.designation, suiviLot: p.suiviLot, conditionnementId: cond.id, nbPieces: cond.nbPieces, quantite: 1, prixAchat: p.cmp ? p.cmp * cond.nbPieces : 0, prixVente: cond.prixVente ?? '', numeroLot: '', datePeremption: '' }]);
    setRecherche('');
  };
  const maj = (cle: number, v: Partial<LigneReception>) => setLignes((l) => l.map((x) => (x.cle === cle ? { ...x, ...v } : x)));

  const importer = async (f?: File) => {
    if (!f) return;
    setErreursImport([]);
    try {
      const r = await lireImport(f, produits, categories);
      setErreursImport(r.erreurs);
      if (!r.erreurs.length) setLignes((l) => [...l, ...r.lignes]);
    } catch (e) {
      setErreursImport([messageErreur(e)]);
    }
  };

  const totalAchat = lignes.reduce((t, l) => t + l.quantite * l.prixAchat, 0);
  const valeurVente = lignes.reduce((t, l) => t + l.quantite * (Number(l.prixVente) || 0), 0);
  const tousPrix = lignes.length > 0 && lignes.every((l) => l.prixVente !== '' && Number(l.prixVente) > 0);
  const pieces = lignes.reduce((t, l) => t + l.quantite * l.nbPieces, 0);

  const enregistrer = async () => {
    setErreur(undefined);
    setEnvoi(true);
    try {
      const r = await appeler<{ id: string; numero: string }>('POST', '/receptions', {
        fournisseurId: entete.fournisseurId,
        typeDocument: entete.typeDocument,
        reference: entete.reference,
        date: entete.date,
        montantPaye: Number(entete.montantPaye) || 0,
        comptePaiementId: Number(entete.montantPaye) > 0 ? entete.comptePaiementId || null : null,
        lignes: lignes.map((l) => ({
          produitId: l.produitId ?? null,
          nouveauProduit: l.nouveau ? { ...l.nouveau, codeBarre: l.nouveau.codeBarre || null } : null,
          conditionnementId: l.produitId ? l.conditionnementId : null,
          quantite: Number(l.quantite),
          prixAchat: Number(l.prixAchat),
          prixVente: l.prixVente === '' || !peutPrix ? null : Number(l.prixVente),
          numeroLot: l.numeroLot || null,
          datePeremption: l.datePeremption || null,
        })),
      });
      onFermer(`Réception ${r.numero} enregistrée : ${lignes.length} article(s), ${formaterMontant(totalAchat)}.`, r.id);
    } catch (e) {
      setErreur(messageErreur(e));
    } finally {
      setEnvoi(false);
    }
  };

  const produit = (id?: string) => produits.find((p) => p.id === id);
  return (
    <>
      <div className="entete-page">
        <h1>Nouvelle réception</h1>
        <div style={{ display: 'flex', gap: 10 }}>
          <button className="bouton secondaire" onClick={() => void window.somidac.documents.enregistrerFichier('modele-reception', 'xlsx', modeleImport())}>Modèle Excel</button>
          <button className="bouton secondaire" onClick={() => fichier.current?.click()}>Importer (Excel)</button>
          <input ref={fichier} type="file" accept=".xlsx" hidden onChange={(e) => (void importer(e.target.files?.[0]), (e.target.value = ''))} />
          <button className="bouton secondaire" onClick={() => onFermer()}>Retour</button>
        </div>
      </div>
      {erreursImport.length > 0 && (
        <div style={{ marginBottom: 12 }}>
          <Message type="erreur">
            Fichier non importé :
            {erreursImport.slice(0, 8).map((x) => <div key={x}>{x}</div>)}
            {erreursImport.length > 8 && <div>… et {erreursImport.length - 8} autre(s)</div>}
          </Message>
        </div>
      )}

      <div className="carte">
        <div className="corps grille-champs" style={{ gridTemplateColumns: '130px 2fr 1fr 1fr' }}>
          <div className="champ">
            <label htmlFor="doc">Document *</label>
            <select id="doc" value={entete.typeDocument} onChange={(e) => setEntete({ ...entete, typeDocument: e.target.value as 'bl' | 'facture' })}>
              <option value="bl">BL</option>
              <option value="facture">Facture</option>
            </select>
          </div>
          <div className="champ">
            <label htmlFor="four">
              Fournisseur *{' '}
              <button type="button" className="lien-bouton" onClick={() => setModale('fournisseur')}>+ Nouveau</button>
            </label>
            <select id="four" value={entete.fournisseurId} onChange={(e) => setEntete({ ...entete, fournisseurId: e.target.value })}>
              <option value="">- Choisir -</option>
              {fournisseurs.map((f) => <option key={f.id} value={f.id}>{f.nom}</option>)}
            </select>
          </div>
          <Champ libelle={`N° ${entete.typeDocument === 'bl' ? 'BL' : 'facture'} *`} value={entete.reference} onChange={(e) => setEntete({ ...entete, reference: e.target.value })} />
          <Champ libelle="Date de réception *" type="date" value={entete.date} max={aujourdhuiIso()} onChange={(e) => setEntete({ ...entete, date: e.target.value })} />
        </div>
      </div>

      <div className="carte" style={{ marginTop: 14 }}>
        <div className="entete-carte">
          <div style={{ display: 'flex', gap: 8, flex: 1, maxWidth: 620 }}>
            <input
              list="produits-reception"
              className="recherche"
              style={{ flex: 1, height: 36, padding: '0 10px', borderRadius: 8, border: '1px solid var(--bord)' }}
              placeholder="Chercher ou scanner un produit"
              value={recherche}
              autoFocus
              onChange={(e) => {
                setRecherche(e.target.value);
                if (produits.some((p) => `${p.code} - ${p.designation}` === e.target.value)) ajouter(e.target.value);
              }}
              onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), ajouter(recherche))}
            />
            <datalist id="produits-reception">{produits.filter((p) => p.actif).map((p) => <option key={p.id} value={`${p.code} - ${p.designation}`} />)}</datalist>
            {peut(PERMISSIONS.PRODUITS_GERER) && <button className="bouton secondaire petit" style={{ height: 36 }} onClick={() => setModale('produit')}><Icone nom="plus" taille={14} /> Nouveau produit</button>}
          </div>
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
                <th style={{ width: 112 }}>Unité</th>
                <th className="nombre" style={{ width: 70 }}>Qté</th>
                <th className="nombre" style={{ width: 92 }}>Prix d’achat</th>
                <th className="nombre" style={{ width: 92 }}>Prix de vente</th>
                <th className="nombre" style={{ width: 66 }}>Marge</th>
                <th style={{ width: 92 }}>Lot</th>
                <th style={{ width: 128 }}>Péremption</th>
                <th className="nombre" style={{ width: 92 }}>Total achat</th>
                <th style={{ width: 40 }} />
              </tr>
            </thead>
            <tbody>
              {lignes.map((l, i) => {
                const p = produit(l.produitId);
                const m = marge(l.prixAchat, l.prixVente);
                return (
                  <tr key={l.cle}>
                    <td className="secondaire">{i + 1}</td>
                    <td className="mono">{l.nouveau ? <span className="pastille bleue">Nouveau</span> : l.code}</td>
                    <td>
                      <strong className="designation">{l.designation}</strong>
                      {l.codeBarre && <div className="secondaire">{l.codeBarre}</div>}
                    </td>
                    <td className="serre">
                      {p ? (
                        <select
                          value={l.conditionnementId}
                          onChange={(e) => {
                            const c = p.conditionnements.find((x) => x.id === e.target.value)!;
                            maj(l.cle, { conditionnementId: c.id, nbPieces: c.nbPieces, prixVente: c.prixVente ?? '' });
                          }}
                        >
                          {p.conditionnements.filter((c) => c.actif).map((c) => <option key={c.id} value={c.id}>{c.nom}</option>)}
                        </select>
                      ) : (
                        'Pièce'
                      )}
                    </td>
                    <td className="serre"><input className="nombre" type="number" min={1} value={l.quantite} onChange={(e) => maj(l.cle, { quantite: Math.max(0, Number(e.target.value)) })} /></td>
                    <td className="serre"><input className="nombre" type="number" min={0} value={l.prixAchat} onChange={(e) => maj(l.cle, { prixAchat: Math.max(0, Number(e.target.value)) })} /></td>
                    <td className="serre">
                      <input className="nombre" type="number" min={0} value={l.prixVente} disabled={!peutPrix} title={peutPrix ? undefined : 'Réservé au gérant'} onChange={(e) => maj(l.cle, { prixVente: e.target.value === '' ? '' : Number(e.target.value) })} />
                    </td>
                    <td className="nombre" style={{ color: m != null && m < 0 ? 'var(--danger)' : undefined }}>{m == null ? '-' : `${m.toLocaleString('fr-FR')} %`}</td>
                    <td className="serre">{l.suiviLot ? <input value={l.numeroLot} placeholder="N° lot" onChange={(e) => maj(l.cle, { numeroLot: e.target.value })} /> : <span className="secondaire">-</span>}</td>
                    <td className="serre">{l.suiviLot ? <input type="date" value={l.datePeremption} onChange={(e) => maj(l.cle, { datePeremption: e.target.value })} /> : <span className="secondaire">-</span>}</td>
                    <td className="nombre"><strong>{formaterNombre(l.quantite * l.prixAchat)}</strong></td>
                    <td className="serre"><button className="bouton discret petit" aria-label="Retirer" onClick={() => setLignes((x) => x.filter((y) => y.cle !== l.cle))}><Icone nom="fermer" taille={14} /></button></td>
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
            <span>Total achat <strong>{formaterMontant(totalAchat)}</strong></span>
            <span>Bénéfice attendu <strong>{tousPrix ? formaterMontant(valeurVente - totalAchat) : '-'}</strong></span>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <label className="periode">Payé <input type="number" min={0} style={{ width: 120 }} value={entete.montantPaye} onChange={(e) => setEntete({ ...entete, montantPaye: Math.max(0, Number(e.target.value)) })} /></label>
            {Number(entete.montantPaye) > 0 && (
              <span style={{ minWidth: 190 }}>
                <ChoixCompte id="compte-reception" comptes={comptes} valeur={entete.comptePaiementId || comptes.find((c) => c.type === 'caisse')?.id || ''} onChange={(v) => setEntete({ ...entete, comptePaiementId: v })} />
              </span>
            )}
            <button className="bouton" disabled={envoi || !entete.fournisseurId || !entete.reference.trim() || !lignes.length} onClick={() => void enregistrer()}>
              <Icone nom="plus" taille={14} /> Enregistrer la réception
            </button>
          </div>
        </div>
        {erreur && <div style={{ padding: '0 16px 14px' }}><Message type="erreur">{erreur}</Message></div>}
      </div>

      {modale === 'fournisseur' && (
        <NouveauFournisseur
          onFermer={(f) => {
            setModale(undefined);
            if (f) {
              setFournisseurs((x) => [...x, f].sort((a, b) => a.nom.localeCompare(b.nom)));
              setEntete((e) => ({ ...e, fournisseurId: f.id }));
            }
          }}
        />
      )}
      {modale === 'produit' && (
        <NouveauProduit
          categories={categories}
          designation={produits.some((p) => p.code.toLowerCase() === recherche.trim().toLowerCase()) ? '' : recherche.trim()}
          onFermer={(np) => {
            setModale(undefined);
            if (!np) return;
            setLignes((l) => [...l, { cle: ++compteurLignes, nouveau: np, code: 'Nouveau', codeBarre: np.codeBarre, designation: np.designation, suiviLot: np.suiviLot, nbPieces: 1, quantite: 1, prixAchat: 0, prixVente: '', numeroLot: '', datePeremption: '' }]);
            setRecherche('');
          }}
        />
      )}
    </>
  );
}

// ------------------------------------------------------------------ liste des réceptions

interface DetailAchat {
  numero: string;
  date: string;
  fournisseur: string;
  referenceFournisseur: string | null;
  total: number;
  lignes: { id: string; produit: string; codeProduit: string; conditionnement: string; quantite: number; prixUnitaire: number; numeroLot: string | null; datePeremption: string | null }[];
}

interface BonEntree {
  id: string;
  numero: string;
  date: string;
  typeDocument: string;
  reference: string | null;
  fournisseur: string;
  telephoneFournisseur: string | null;
  auteur: string | null;
  lignes: { id: string; code: string; designation: string; conditionnement: string; nbPieces: number; quantite: number; prixAchat: number; prixVente: number | null; numeroLot: string | null; datePeremption: string | null }[];
}

/** Aperçu PDF du bon d'entrée d'une réception. */
export function ApercuEntree({ id, onFermer }: { id: string; onFermer: () => void }) {
  const { appeler } = useSession();
  const entreprise = useEntreprise();
  const [b, setB] = useState<BonEntree>();
  const [erreur, setErreur] = useState<string>();
  useEffect(() => {
    appeler<BonEntree>('GET', `/receptions/${id}/bon`).then(setB).catch((e) => setErreur(messageErreur(e)));
  }, [appeler, id]);
  if (erreur) return <Message type="erreur">{erreur}</Message>;
  if (!b || !entreprise) return null;
  const bon: BonStockImprimable = {
    sens: 'entree',
    numero: b.numero,
    date: b.date,
    tiers: { libelle: 'Fournisseur', nom: b.fournisseur, telephone: b.telephoneFournisseur },
    references: [[b.typeDocument === 'bl' ? 'BL du fournisseur' : 'Facture du fournisseur', b.reference]],
    auteur: b.auteur,
    lignes: b.lignes.map((l) => ({
      id: l.id,
      code: l.code,
      designation: l.designation,
      detail: [l.nbPieces > 1 ? l.conditionnement : null, l.numeroLot && `Lot ${l.numeroLot}`, l.datePeremption && `exp. ${formaterJour(l.datePeremption)}`].filter(Boolean).join(' · ') || undefined,
      quantite: l.quantite,
      prixAchat: l.prixAchat,
      prixVente: l.prixVente,
    })),
  };
  return (
    <ApercuDocument titre={`Bon d'entrée ${b.numero}`} nomFichier={`Bon-d-entree-${b.numero}`} onFermer={onFermer}>
      <DocumentBonStock b={bon} e={entreprise} />
    </ApercuDocument>
  );
}

export function Receptions({ onNouvelle, message, aImprimer }: { onNouvelle: () => void; message?: string; aImprimer?: string }) {
  const { appeler } = useSession();
  const [, d, a] = periodesUsuelles()[2];
  const [du, setDu] = useState(d);
  const [au, setAu] = useState(a);
  const [liste, setListe] = useState<ReceptionListe[]>();
  const [ouverte, setOuverte] = useState<DetailAchat>();
  const [pdf, setPdf] = useState<string | undefined>(aImprimer);
  const [erreur, setErreur] = useState<string>();
  const charger = useCallback(() => {
    appeler<ReceptionListe[]>('GET', `/receptions?du=${du}&au=${au}`).then(setListe).catch((e) => setErreur(messageErreur(e)));
  }, [appeler, du, au]);
  useEffect(charger, [charger]);
  const voir = async (id: string) => {
    try {
      setOuverte(await appeler<DetailAchat>('GET', `/achats/${id}`));
    } catch (e) {
      setErreur(messageErreur(e));
    }
  };
  return (
    <>
      <div className="barre-outils">
        <ChoixPeriode du={du} au={au} onChange={(x, y) => (setDu(x), setAu(y))} />
        <button className="bouton" style={{ marginLeft: 'auto' }} onClick={onNouvelle}><Icone nom="plus" /> Nouvelle réception</button>
      </div>
      <Message type="succes">{message}</Message>
      <Message type="erreur">{erreur}</Message>
      <div className="carte">
        {!liste ? (
          <div className="vide">Chargement…</div>
        ) : liste.length === 0 ? (
          <div className="vide">Aucune réception sur la période.</div>
        ) : (
          <table className="tableau">
            <thead>
              <tr><th>Réception</th><th>Fournisseur</th><th className="nombre">Articles</th><th className="nombre">Valeur d’achat</th><th className="nombre">Bénéfice attendu</th><th className="nombre">Reste dû</th><th /></tr>
            </thead>
            <tbody>
              {liste.map((r) => (
                <tr key={r.id}>
                  <td>
                    <strong>{formaterJour(r.date)}</strong> <span className="mono">{r.numero}</span>
                    <div className="secondaire">{r.typeDocument === 'bl' ? 'BL' : 'Facture'} {r.reference ?? ''}</div>
                  </td>
                  <td>{r.fournisseur}</td>
                  <td className="nombre">{r.articles}<div className="secondaire">{formaterNombre(r.pieces)} pièces</div></td>
                  <td className="nombre"><strong>{formaterMontant(r.total)}</strong></td>
                  <td className="nombre">{r.beneficeAttendu == null ? '-' : formaterMontant(r.beneficeAttendu)}</td>
                  <td className="nombre">{r.resteDu > 0 ? formaterMontant(r.resteDu) : '-'}</td>
                  <td><div className="actions-ligne"><button className="bouton secondaire petit" onClick={() => void voir(r.id)}>Voir</button><button className="bouton secondaire petit" onClick={() => setPdf(r.id)}>PDF</button></div></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {pdf && <ApercuEntree id={pdf} onFermer={() => setPdf(undefined)} />}
      {ouverte && (
        <Modale titre={`${ouverte.numero} - ${ouverte.fournisseur}`} onFermer={() => setOuverte(undefined)} large>
          <table className="tableau tableau-dense">
            <thead><tr><th>Désignation</th><th>Unité</th><th className="nombre">Qté</th><th className="nombre">Prix d’achat</th><th>Lot</th><th className="nombre">Total</th></tr></thead>
            <tbody>
              {ouverte.lignes.map((l) => (
                <tr key={l.id}>
                  <td><strong>{l.produit}</strong> <span className="secondaire">{l.codeProduit}</span></td>
                  <td>{l.conditionnement}</td>
                  <td className="nombre">{l.quantite}</td>
                  <td className="nombre">{formaterNombre(l.prixUnitaire)}</td>
                  <td>{l.numeroLot ? `${l.numeroLot}${l.datePeremption ? ` · ${formaterJour(l.datePeremption)}` : ''}` : '-'}</td>
                  <td className="nombre">{formaterNombre(l.quantite * l.prixUnitaire)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="totaux"><span className="total">Total</span><span className="nombre total">{formaterMontant(ouverte.total)}</span></div>
        </Modale>
      )}
    </>
  );
}
