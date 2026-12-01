import { PERMISSIONS } from '@somidac/shared';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { Message } from '../../composants/communs';
import { ApercuDocument, Entreprise, useEntreprise } from '../../composants/Documents';
import { ChoixPeriode, periodesUsuelles } from '../../composants/Rapport';
import { messageErreur, useSession } from '../../contexte';
import { creerXlsx } from '../../exports/xlsx';
import { formaterJour, formaterNombre } from '../../format';

/**
 * Grand livre présenté comme l'état préparatoire comptable : par compte, le cumul des
 * mouvements antérieurs, les écritures (date, journal, pièce, libellé, débit, crédit, solde
 * progressif, lettrage), le total du compte puis le total général.
 */

interface Ecriture {
  date: string;
  journal: string;
  piece: string;
  libelle: string;
  debit: number;
  credit: number;
  solde: number;
  lettre?: string | null;
}
interface Compte {
  code: string;
  nom: string;
  cumul: { debit: number; credit: number; solde: number };
  ecritures: Ecriture[];
  total: { debit: number; credit: number; solde: number };
}
interface GrandLivreDonnees {
  type: 'clients' | 'ventes';
  montants: 'TTC' | 'HT';
  du: string;
  au: string;
  comptes: Compte[];
  total: { debit: number; credit: number; solde: number };
}

const TITRES = { clients: 'Grand livre des comptes clients', ventes: 'Grand livre des ventes par commercial' };
const m = (v: number) => (v ? formaterNombre(v) : '');
const jj = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(2, 4)}`;

function Tableau({ g, imprime }: { g: GrandLivreDonnees; imprime?: boolean }) {
  return (
    <table className={imprime ? 'gl-table gl-imprime' : 'gl-table'}>
      <thead>
        <tr>
          <th style={{ width: imprime ? 52 : 82 }}>Date</th>
          <th style={{ width: 44 }}>Journal</th>
          <th style={{ width: imprime ? 92 : 128 }}>N° de pièce</th>
          <th>Libellé</th>
          <th className="nombre" style={{ width: imprime ? 78 : 112 }}>Débit</th>
          <th className="nombre" style={{ width: imprime ? 78 : 112 }}>Crédit</th>
          <th className="nombre" style={{ width: imprime ? 84 : 120 }}>Solde progressif</th>
          <th style={{ width: 26 }}>L</th>
        </tr>
      </thead>
      <tbody>
        {g.comptes.map((c) => (
          <Fragment key={c.code}>
            <tr className="gl-compte"><td colSpan={8}>{c.code}&nbsp;&nbsp;{c.nom}</td></tr>
            <tr className="gl-cumul">
              <td /><td /><td />
              <td>Cumul des mouvements antérieurs</td>
              <td className="nombre">{m(c.cumul.debit)}</td>
              <td className="nombre">{m(c.cumul.credit)}</td>
              <td className="nombre">{formaterNombre(c.cumul.solde)}</td>
              <td />
            </tr>
            {c.ecritures.map((e, i) => (
              <tr key={i}>
                <td>{imprime ? jj(e.date) : formaterJour(e.date)}</td>
                <td>{e.journal}</td>
                <td className="mono">{e.piece}</td>
                <td>{e.libelle}</td>
                <td className="nombre">{m(e.debit)}</td>
                <td className="nombre">{m(e.credit)}</td>
                <td className="nombre">{formaterNombre(e.solde)}</td>
                <td className="gl-lettre">{e.lettre ?? ''}</td>
              </tr>
            ))}
            <tr className="gl-total-compte">
              <td colSpan={4}>Total du compte {c.code}</td>
              <td className="nombre">{formaterNombre(c.total.debit)}</td>
              <td className="nombre">{formaterNombre(c.total.credit)}</td>
              <td className="nombre">{formaterNombre(c.total.solde)}</td>
              <td />
            </tr>
          </Fragment>
        ))}
        <tr className="gl-total-general">
          <td colSpan={4}>Total Grand Livre</td>
          <td className="nombre">{formaterNombre(g.total.debit)}</td>
          <td className="nombre">{formaterNombre(g.total.credit)}</td>
          <td className="nombre">{formaterNombre(g.total.solde)}</td>
          <td />
        </tr>
      </tbody>
    </table>
  );
}

function DocumentGrandLivre({ g, e, compte }: { g: GrandLivreDonnees; e: Entreprise; compte: string }) {
  const edition = new Date().toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'medium' });
  const journaux = [...new Set(g.comptes.flatMap((c) => c.ecritures.map((x) => x.journal)))].sort();
  return (
    <div className="doc doc-grand-livre">
      <div className="gl-haut">
        <strong>{e.raisonSociale.toUpperCase()}</strong>
        <span>{edition}</span>
      </div>
      <div className="gl-titre">{TITRES[g.type]}</div>
      <div className="gl-parametres">
        <div>Journaux&nbsp;: {journaux.length ? journaux.join(', ') : 'VE'}</div>
        <div>Comptes&nbsp;: {compte}</div>
        <div>Du {formaterJour(g.du)} Au {formaterJour(g.au)}</div>
        <div>Montants&nbsp;: {g.montants === 'TTC' ? 'toutes taxes comprises' : 'hors taxe'}, en {e.devise}</div>
      </div>
      <Tableau g={g} imprime />
    </div>
  );
}

export function GrandLivre() {
  const { appeler, peut } = useSession();
  const entreprise = useEntreprise();
  const tous = peut(PERMISSIONS.RAPPORTS_TOUS);
  const [, d, a] = periodesUsuelles()[2];
  const [du, setDu] = useState(d);
  const [au, setAu] = useState(a);
  const [type, setType] = useState<'clients' | 'ventes'>('clients');
  const [compte, setCompte] = useState('');
  const [g, setG] = useState<GrandLivreDonnees>();
  const [erreur, setErreur] = useState<string>();
  const [info, setInfo] = useState<string>();
  const [apercu, setApercu] = useState(false);

  useEffect(() => {
    setErreur(undefined);
    appeler<GrandLivreDonnees>('GET', `/rapports/grand-livre?type=${type}&du=${du}&au=${au}`).then(setG).catch((e) => setErreur(messageErreur(e)));
  }, [appeler, type, du, au]);
  useEffect(() => setCompte(''), [type]);

  // Le choix d'un compte filtre l'affichage ; les totaux suivent.
  const vue = useMemo<GrandLivreDonnees | undefined>(() => {
    if (!g) return undefined;
    const comptes = compte ? g.comptes.filter((c) => c.code === compte) : g.comptes;
    const debit = comptes.reduce((t, c) => t + c.total.debit, 0);
    const credit = comptes.reduce((t, c) => t + c.total.credit, 0);
    return { ...g, comptes, total: { debit, credit, solde: debit - credit } };
  }, [g, compte]);
  const libelleCompte = compte ? `${compte} ${g?.comptes.find((c) => c.code === compte)?.nom ?? ''}` : 'Comptes mouvementés';

  const exporter = async () => {
    if (!vue) return;
    const lignes: (string | number | null)[][] = [];
    for (const c of vue.comptes) {
      lignes.push([`${c.code} ${c.nom}`, null, null, null, null, null, null, null]);
      lignes.push([null, null, null, 'Cumul des mouvements antérieurs', c.cumul.debit || null, c.cumul.credit || null, c.cumul.solde, null]);
      for (const x of c.ecritures) lignes.push([formaterJour(x.date), x.journal, x.piece, x.libelle, x.debit || null, x.credit || null, x.solde, x.lettre ?? null]);
      lignes.push([`Total du compte ${c.code}`, null, null, null, c.total.debit, c.total.credit, c.total.solde, null]);
    }
    const r = await window.somidac.documents.enregistrerFichier(
      `Grand-livre-${vue.type}-${vue.du}-${vue.au}`,
      'xlsx',
      creerXlsx({
        titre: TITRES[vue.type],
        sousTitre: `Du ${formaterJour(vue.du)} au ${formaterJour(vue.au)} · ${libelleCompte} · montants ${vue.montants}`,
        colonnes: [
          { titre: 'Date', type: 'texte', largeur: 12 },
          { titre: 'Journal', type: 'texte', largeur: 8 },
          { titre: 'N° de pièce', type: 'texte', largeur: 16 },
          { titre: 'Libellé', type: 'texte', largeur: 48 },
          { titre: 'Débit', type: 'montant' },
          { titre: 'Crédit', type: 'montant' },
          { titre: 'Solde progressif', type: 'montant' },
          { titre: 'L', type: 'texte', largeur: 5 },
        ],
        lignes,
        totaux: ['Total Grand Livre', null, null, null, vue.total.debit, vue.total.credit, vue.total.solde, null],
      }),
    );
    if (!r.ok) setErreur(r.message);
    else if (r.valeur) setInfo(`Fichier Excel enregistré : ${r.valeur}`);
  };

  return (
    <>
      <div className="barre-outils">
        <div className="segments" role="group" aria-label="Grand livre">
          <button className={type === 'clients' ? 'actif' : ''} onClick={() => setType('clients')}>Comptes clients</button>
          <button className={type === 'ventes' ? 'actif' : ''} onClick={() => setType('ventes')}>{tous ? 'Ventes des commerciaux' : 'Mes ventes'}</button>
        </div>
        <ChoixPeriode du={du} au={au} onChange={(x, y) => (setDu(x), setAu(y))} />
      </div>
      <Message type="erreur">{erreur}</Message>
      <Message type="succes">{info}</Message>
      <div className="carte">
        <div className="entete-carte">
          <div>
            <h3>{TITRES[type]}</h3>
            <div className="secondaire" style={{ color: 'var(--texte-3)', fontSize: 12, marginTop: 2 }}>Montants {g?.montants ?? ''} en FCFA</div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <select value={compte} onChange={(e) => setCompte(e.target.value)} style={{ height: 30, borderRadius: 6, border: '1px solid var(--bord)', maxWidth: 240 }} aria-label="Compte">
              <option value="">Tous les comptes</option>
              {g?.comptes.map((c) => <option key={c.code} value={c.code}>{c.code} {c.nom}</option>)}
            </select>
            <button className="bouton secondaire petit" disabled={!vue?.comptes.length} onClick={() => void exporter()}>Excel</button>
            <button className="bouton secondaire petit" disabled={!vue?.comptes.length || !entreprise} onClick={() => setApercu(true)}>PDF</button>
          </div>
        </div>
        {!vue ? <div className="vide">Chargement…</div> : vue.comptes.length === 0 ? <div className="vide">Aucun compte mouvementé sur la période.</div> : <div className="gl-ecran"><Tableau g={vue} /></div>}
      </div>
      {apercu && vue && entreprise && (
        <ApercuDocument titre={TITRES[vue.type]} nomFichier={`Grand-livre-${vue.type}-${vue.du}-${vue.au}`} onFermer={() => setApercu(false)}>
          <DocumentGrandLivre g={vue} e={entreprise} compte={libelleCompte} />
        </ApercuDocument>
      )}
    </>
  );
}
