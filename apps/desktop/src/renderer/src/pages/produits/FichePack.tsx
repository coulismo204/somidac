import { FormEvent, useEffect, useMemo, useState } from 'react';
import { Champ, Icone, Message, Modale } from '../../composants/communs';
import { messageErreur, useSession } from '../../contexte';
import { formaterMontant, formaterNombre } from '../../format';
import { Categorie, Produit } from './FicheProduit';

interface Ligne {
  produitId: string;
  code: string;
  designation: string;
  quantite: number;
  stock: number;
  cmp?: number;
}

/**
 * Pack (« Créer un lot ») : plusieurs produits vendus ensemble comme un seul article.
 * Le pack n'a pas de stock propre : sa vente sort chacun de ses composants.
 */
export function FichePack({ pack, produits, onFermer, onEnregistre }: { pack?: Produit; produits: Produit[]; onFermer: () => void; onEnregistre: () => void }) {
  const { appeler, peut } = useSession();
  const peutPrix = peut('prix.modifier');
  const peutModifier = peut('produits.gerer');
  const voirCouts = peut('couts.voir');
  const piece = pack?.conditionnements.find((c) => c.nbPieces === 1);
  const [categories, setCategories] = useState<Categorie[]>([]);
  const [erreur, setErreur] = useState<string>();
  const [envoi, setEnvoi] = useState(false);
  const [recherche, setRecherche] = useState('');
  const [f, setF] = useState({
    designation: pack?.designation ?? '',
    categorieId: pack?.categorieId ?? '',
    codeBarre: pack?.codesBarres.find((c) => c.conditionnementId === piece?.id)?.code ?? '',
    emplacement: pack?.emplacement ?? '',
    prixVente: piece?.prixVente ?? ('' as number | ''),
    actif: pack?.actif ?? true,
  });
  const [lignes, setLignes] = useState<Ligne[]>(
    pack?.composants?.map((c) => ({ produitId: c.produitId, code: c.code, designation: c.designation, quantite: c.quantite, stock: c.stock, cmp: c.cmp })) ?? [],
  );

  useEffect(() => {
    appeler<Categorie[]>('GET', '/categories').then((c) => setCategories(c.filter((x) => x.actif))).catch(() => undefined);
  }, [appeler]);

  const choix = useMemo(() => produits.filter((p) => p.actif && !p.estPack && p.id !== pack?.id), [produits, pack]);
  const ajouter = (valeur: string) => {
    const p = choix.find((x) => `${x.code} - ${x.designation}` === valeur || x.code.toLowerCase() === valeur.trim().toLowerCase() || x.codeBarre === valeur.trim());
    if (!p) return;
    setRecherche('');
    setLignes((l) => (l.some((x) => x.produitId === p.id) ? l.map((x) => (x.produitId === p.id ? { ...x, quantite: x.quantite + 1 } : x)) : [...l, { produitId: p.id, code: p.code, designation: p.designation, quantite: 1, stock: p.stock, cmp: p.cmp }]));
  };

  const disponibles = lignes.length ? Math.min(...lignes.map((l) => (l.quantite > 0 ? Math.floor(l.stock / l.quantite) : 0))) : 0;
  const cout = lignes.reduce((t, l) => t + (l.cmp ?? 0) * l.quantite, 0);
  const prix = f.prixVente === '' ? null : Number(f.prixVente);
  const marge = prix && voirCouts ? Math.round(((prix - cout) / prix) * 1000) / 10 : null;

  const enregistrer = async (e: FormEvent) => {
    e.preventDefault();
    setErreur(undefined);
    setEnvoi(true);
    try {
      const autres = pack?.conditionnements.filter((c) => c.actif && c.nbPieces !== 1) ?? [];
      const autresCodes = pack?.codesBarres.filter((c) => c.conditionnementId !== piece?.id) ?? [];
      const conditionnements = [
        { ...(piece ? { id: piece.id } : {}), nom: piece?.nom ?? 'Pièce', nbPieces: 1, prixVente: prix, actif: true },
        ...autres.map((c) => ({ id: c.id, nom: c.nom, nbPieces: c.nbPieces, prixVente: c.prixVente, actif: true })),
      ];
      const corps = {
        designation: f.designation,
        categorieId: f.categorieId,
        marqueId: pack?.marqueId ?? null,
        suiviLot: false,
        seuilAlerte: 0,
        actif: f.actif,
        emplacement: f.emplacement.trim() || null,
        conditionnements,
        codesBarres: [
          ...(f.codeBarre.trim() ? [{ code: f.codeBarre.trim(), conditionnement: 0 }] : []),
          ...autresCodes.map((c) => ({ code: c.code, conditionnement: Math.max(0, conditionnements.findIndex((k) => 'id' in k && k.id === c.conditionnementId)) })),
        ],
        composants: lignes.map((l) => ({ produitId: l.produitId, quantite: Number(l.quantite) })),
      };
      if (pack) await appeler('PUT', `/produits/${pack.id}`, corps);
      else await appeler('POST', '/produits', corps);
      onEnregistre();
    } catch (err) {
      setErreur(messageErreur(err));
    } finally {
      setEnvoi(false);
    }
  };

  return (
    <Modale titre={pack ? `${pack.code} - ${pack.designation}` : 'Nouveau pack'} onFermer={onFermer} large>
      <form onSubmit={enregistrer} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div className="grille-champs">
          <Champ className="pleine" libelle="Nom du pack" placeholder="ex. Coffret beauté karité" value={f.designation} onChange={(e) => setF({ ...f, designation: e.target.value })} required autoFocus />
          <div className="champ">
            <label htmlFor="cat-pack">Catégorie</label>
            <select id="cat-pack" value={f.categorieId} onChange={(e) => setF({ ...f, categorieId: e.target.value })} required>
              <option value="">- Choisir -</option>
              {categories.map((c) => <option key={c.id} value={c.id}>{c.nom}</option>)}
            </select>
          </div>
          <Champ libelle="Code-barres (facultatif)" value={f.codeBarre} onChange={(e) => setF({ ...f, codeBarre: e.target.value })} />
          <Champ libelle="Localisation" value={f.emplacement} maxLength={60} onChange={(e) => setF({ ...f, emplacement: e.target.value })} />
          <Champ
            libelle="Prix de vente du pack (FCFA)"
            type="number"
            min={0}
            value={f.prixVente}
            disabled={!peutPrix}
            title={peutPrix ? undefined : 'Réservé au gérant'}
            onChange={(e) => setF({ ...f, prixVente: e.target.value === '' ? '' : Number(e.target.value) })}
          />
        </div>

        <div>
          <h3 style={{ marginBottom: 8 }}>Contenu du pack</h3>
          <input
            list="produits-pack"
            className="recherche"
            style={{ width: '100%', height: 36, padding: '0 10px', borderRadius: 8, border: '1px solid var(--bord)', marginBottom: 8 }}
            placeholder="Ajouter un produit : nom, code ou code-barres"
            value={recherche}
            onChange={(e) => {
              setRecherche(e.target.value);
              if (choix.some((p) => `${p.code} - ${p.designation}` === e.target.value)) ajouter(e.target.value);
            }}
            onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), ajouter(recherche))}
          />
          <datalist id="produits-pack">{choix.map((p) => <option key={p.id} value={`${p.code} - ${p.designation}`} />)}</datalist>
          {lignes.length === 0 ? (
            <div className="vide" style={{ padding: 18 }}>Ajoutez les produits qui composent le pack.</div>
          ) : (
            <table className="tableau tableau-dense">
              <thead>
                <tr>
                  <th style={{ width: 84 }}>Code</th>
                  <th>Produit</th>
                  <th className="nombre" style={{ width: 90 }}>En stock</th>
                  <th className="nombre" style={{ width: 110 }}>Qté par pack</th>
                  {voirCouts && <th className="nombre" style={{ width: 110 }}>Coût</th>}
                  <th style={{ width: 40 }} />
                </tr>
              </thead>
              <tbody>
                {lignes.map((l) => (
                  <tr key={l.produitId}>
                    <td className="mono">{l.code}</td>
                    <td><strong>{l.designation}</strong></td>
                    <td className="nombre">{formaterNombre(l.stock)}</td>
                    <td className="serre">
                      <input className="nombre" type="number" min={1} value={l.quantite} onChange={(e) => setLignes(lignes.map((x) => (x.produitId === l.produitId ? { ...x, quantite: Math.max(0, Number(e.target.value)) } : x)))} />
                    </td>
                    {voirCouts && <td className="nombre">{formaterMontant((l.cmp ?? 0) * l.quantite)}</td>}
                    <td className="serre">
                      <button type="button" className="bouton discret petit" aria-label="Retirer" onClick={() => setLignes(lignes.filter((x) => x.produitId !== l.produitId))}>
                        <Icone nom="fermer" taille={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="totaux-reception" style={{ marginTop: 10 }}>
            <span>Packs disponibles <strong>{formaterNombre(disponibles)}</strong></span>
            {voirCouts && <span>Coût du pack <strong>{formaterMontant(cout)}</strong></span>}
            {marge != null && <span>Marge <strong style={{ color: marge < 0 ? 'var(--danger)' : undefined }}>{marge.toLocaleString('fr-FR')} %</strong></span>}
          </div>
        </div>

        {pack && (
          <label className="case">
            <input type="checkbox" checked={f.actif} onChange={(e) => setF({ ...f, actif: e.target.checked })} />
            Pack actif (décocher pour l'archiver)
          </label>
        )}
        <Message type="erreur">{erreur}</Message>
        <div className="actions">
          <button type="button" className="bouton secondaire" onClick={onFermer}>{peutModifier ? 'Annuler' : 'Fermer'}</button>
          {peutModifier && <button className="bouton" disabled={envoi || !lignes.length}>{envoi ? 'Enregistrement…' : 'Enregistrer le pack'}</button>}
        </div>
      </form>
    </Modale>
  );
}
