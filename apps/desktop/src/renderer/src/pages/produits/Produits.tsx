import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icone, Message } from '../../composants/communs';
import { messageErreur, useSession } from '../../contexte';
import { creerXlsx } from '../../exports/xlsx';
import { formaterNombre } from '../../format';
import { FichePack } from './FichePack';
import { FicheProduit, Produit } from './FicheProduit';

type Statut = 'En stock' | 'Stock bas' | 'Rupture' | 'Archivé';
const PASTILLE: Record<Statut, string> = { 'En stock': 'verte', 'Stock bas': 'orange', Rupture: 'rouge', Archivé: 'grise' };

const prixPiece = (p: Produit) => p.conditionnements.find((c) => c.nbPieces === 1 && c.actif)?.prixVente ?? null;
const marge = (p: Produit) => {
  const v = prixPiece(p);
  return v && p.cmp != null ? Math.round(((v - p.cmp) / v) * 1000) / 10 : null;
};
const statut = (p: Produit): Statut => (!p.actif ? 'Archivé' : p.stock <= 0 ? 'Rupture' : p.seuilAlerte > 0 && p.stock <= p.seuilAlerte ? 'Stock bas' : 'En stock');

interface Colonne {
  cle: string;
  titre: string;
  valeur: (p: Produit) => string | number | null;
  nombre?: boolean;
  /** Colonne triable. */
  tri?: boolean;
  largeur?: number;
  couts?: boolean;
}

const COLONNES: Colonne[] = [
  { cle: 'code', titre: 'Code', valeur: (p) => p.code, tri: true, largeur: 72 },
  { cle: 'codeBarre', titre: 'Code-barres', valeur: (p) => p.codeBarre ?? null, largeur: 112 },
  { cle: 'designation', titre: 'Désignation', valeur: (p) => p.designation, tri: true },
  { cle: 'prixAchat', titre: "Prix d'achat", valeur: (p) => p.cmp ?? null, nombre: true, tri: true, couts: true, largeur: 90 },
  { cle: 'prixVente', titre: 'Prix de vente', valeur: prixPiece, nombre: true, tri: true, largeur: 90 },
  { cle: 'marge', titre: 'Marge %', valeur: marge, nombre: true, tri: true, couts: true, largeur: 76 },
  { cle: 'fournisseur', titre: 'Fournisseur', valeur: (p) => (p.estPack ? null : (p.fournisseur ?? null)), largeur: 104 },
  { cle: 'emplacement', titre: 'Localisation', valeur: (p) => p.emplacement ?? null, largeur: 108 },
  { cle: 'stock', titre: 'Stock', valeur: (p) => p.stock, nombre: true, tri: true, largeur: 70 },
  { cle: 'statut', titre: 'Statut', valeur: statut, tri: true, largeur: 100 },
];

/** Filtre de colonne : texte contenu, ou pour les nombres « <10 », « >=5000 », « 350 ». */
function correspond(v: string | number | null, filtre: string, nombre?: boolean): boolean {
  const f = filtre.trim();
  if (!f) return true;
  if (nombre) {
    const m = /^(<=|>=|<|>|=)?\s*(-?[\d\s.,]+)$/.exec(f);
    if (m) {
      if (v == null) return false;
      const n = Number(m[2].replace(/\s/g, '').replace(',', '.'));
      const x = Number(v);
      return m[1] === '<' ? x < n : m[1] === '<=' ? x <= n : m[1] === '>' ? x > n : m[1] === '>=' ? x >= n : x === n;
    }
  }
  return String(v ?? '').toLowerCase().includes(f.toLowerCase());
}

const affichage = (c: Colonne, p: Produit) => {
  const v = c.valeur(p);
  if (v == null || v === '') return <span className="secondaire">-</span>;
  if (c.cle === 'marge') return <span style={{ color: Number(v) < 0 ? 'var(--danger)' : undefined }}>{Number(v).toLocaleString('fr-FR')} %</span>;
  if (c.cle === 'statut') return <span className={`pastille ${PASTILLE[v as Statut]}`}>{v}</span>;
  if (c.nombre) return formaterNombre(Number(v));
  return v;
};

export function Produits() {
  const { appeler, peut } = useSession();
  const voirCouts = peut('couts.voir');
  const gerer = peut('produits.gerer');
  const colonnes = useMemo(() => COLONNES.filter((c) => !c.couts || voirCouts), [voirCouts]);
  const [produits, setProduits] = useState<Produit[]>();
  const [recherche, setRecherche] = useState('');
  const [filtres, setFiltres] = useState<Record<string, string>>({ statut: 'actifs' });
  const [voirFiltres, setVoirFiltres] = useState(false);
  const [tri, setTri] = useState<{ cle: string; sens: 1 | -1 }>({ cle: 'code', sens: 1 });
  const [page, setPage] = useState(0);
  const [parPage, setParPage] = useState(25);
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [edition, setEdition] = useState<Produit | 'nouveau' | 'pack'>();
  const [erreur, setErreur] = useState<string>();
  const [info, setInfo] = useState<string>();
  const champsFiltres = useRef<Record<string, HTMLInputElement | HTMLSelectElement | null>>({});

  const charger = useCallback(async () => {
    try {
      setProduits(await appeler<Produit[]>('GET', '/produits?inactifs=1'));
    } catch (e) {
      setErreur(messageErreur(e));
    }
  }, [appeler]);
  useEffect(() => void charger(), [charger]);

  const vue = useMemo(() => {
    if (!produits) return [];
    const r = recherche.trim().toLowerCase();
    const liste = produits.filter((p) => {
      if (r && !`${p.code} ${p.designation} ${p.codeBarre ?? ''} ${p.codesBarres.map((c) => c.code).join(' ')}`.toLowerCase().includes(r)) return false;
      const s = statut(p);
      if (filtres.statut === 'actifs' ? s === 'Archivé' : filtres.statut && s !== filtres.statut) return false;
      if (filtres.type && (filtres.type === 'pack') !== p.estPack) return false;
      return colonnes.every((c) => c.cle === 'statut' || correspond(c.valeur(p), filtres[c.cle] ?? '', c.nombre));
    });
    const col = COLONNES.find((c) => c.cle === tri.cle)!;
    return liste.sort((a, b) => {
      const x = col.valeur(a);
      const y = col.valeur(b);
      if (x == null || y == null) return x == null && y == null ? 0 : x == null ? 1 : -1;
      return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'fr', { numeric: true })) * tri.sens;
    });
  }, [produits, recherche, filtres, tri, colonnes]);

  useEffect(() => setPage(0), [recherche, filtres, parPage]);
  const pages = Math.max(1, Math.ceil(vue.length / parPage));
  const debut = Math.min(page, pages - 1) * parPage;
  const visibles = vue.slice(debut, debut + parPage);
  const filtresActifs = Object.entries(filtres).filter(([k, v]) => v && !(k === 'statut' && v === 'actifs')).length + (recherche.trim() ? 1 : 0);
  const tousCoches = vue.length > 0 && vue.every((p) => selection.has(p.id));

  const ouvrir = async (id: string) => {
    try {
      setEdition(await appeler<Produit>('GET', `/produits/${id}`));
    } catch (e) {
      setErreur(messageErreur(e));
    }
  };
  const ouvrirFiltre = (cle: string) => {
    setVoirFiltres(true);
    window.setTimeout(() => champsFiltres.current[cle]?.focus(), 30);
  };
  const trier = (cle: string) => setTri((t) => ({ cle, sens: t.cle === cle ? (-t.sens as 1 | -1) : 1 }));

  const exporter = async () => {
    const liste = selection.size ? vue.filter((p) => selection.has(p.id)) : vue;
    const r = await window.somidac.documents.enregistrerFichier(
      'Produits',
      'xlsx',
      creerXlsx({
        titre: 'Produits',
        sousTitre: `${liste.length} produit(s)${selection.size ? ' sélectionné(s)' : ''}`,
        colonnes: [
          { titre: 'Code', type: 'texte', largeur: 10 },
          { titre: 'Code-barres', type: 'texte', largeur: 16 },
          { titre: 'Désignation', type: 'texte', largeur: 40 },
          { titre: 'Catégorie', type: 'texte', largeur: 18 },
          ...(voirCouts ? ([{ titre: "Prix d'achat", type: 'montant' }] as const) : []),
          { titre: 'Prix de vente', type: 'montant' },
          ...(voirCouts ? ([{ titre: 'Marge %', type: 'pct', largeur: 10 }] as const) : []),
          { titre: 'Fournisseur', type: 'texte', largeur: 22 },
          { titre: 'Localisation', type: 'texte', largeur: 16 },
          { titre: 'Stock', type: 'nombre' },
          { titre: 'Statut', type: 'texte', largeur: 12 },
        ],
        lignes: liste.map((p) => [
          p.code,
          p.codeBarre ?? null,
          p.estPack ? `${p.designation} (pack)` : p.designation,
          p.categorie,
          ...(voirCouts ? [p.cmp ?? null] : []),
          prixPiece(p),
          ...(voirCouts ? [marge(p)] : []),
          p.estPack ? null : (p.fournisseur ?? null),
          p.emplacement,
          p.stock,
          statut(p),
        ]),
      }),
    );
    if (!r.ok) setErreur(r.message);
    else if (r.valeur) setInfo(`Fichier Excel enregistré : ${r.valeur}`);
  };

  return (
    <>
      <div className="entete-page">
        <h1>Produits</h1>
      </div>
      <div className="recherche-produits">
        <button
          className="bouton-icone"
          title="Effacer les filtres"
          aria-label="Effacer les filtres"
          disabled={!filtresActifs}
          onClick={() => {
            setFiltres({ statut: 'actifs' });
            setRecherche('');
          }}
        >
          <Icone nom="filtre-off" taille={16} />
        </button>
        <label className="champ-recherche">
          <Icone nom="recherche" taille={16} />
          <input placeholder="Rechercher un produit : nom, code ou code-barres" value={recherche} onChange={(e) => setRecherche(e.target.value)} autoFocus />
        </label>
        <button className={`bouton-icone ${voirFiltres ? 'actif' : ''}`} title="Filtres par colonne" aria-label="Filtres par colonne" aria-pressed={voirFiltres} onClick={() => setVoirFiltres((v) => !v)}>
          <Icone nom="filtre" taille={16} />
        </button>
      </div>
      {gerer && (
        <div className="actions-produits">
          <button className="bouton secondaire" onClick={() => setEdition('pack')}><Icone nom="lier" taille={16} /> Créer un lot</button>
          <button className="bouton secondaire" onClick={() => setEdition('nouveau')}><Icone nom="plus" taille={16} /> Créer un produit</button>
        </div>
      )}
      <Message type="erreur">{erreur}</Message>
      <Message type="succes">{info}</Message>
      <div className="compte-produits">
        <strong>{formaterNombre(vue.length)} produit{vue.length > 1 ? 's' : ''}</strong>
        {selection.size > 0 && (
          <span>
            {selection.size} sélectionné{selection.size > 1 ? 's' : ''} ·{' '}
            <button className="lien-bouton" onClick={() => setSelection(new Set())}>désélectionner</button>
          </span>
        )}
      </div>
      <div className="carte table-produits">
        <div className="defilement-produits">
          <table className="tableau tableau-dense">
            <thead>
              <tr>
                <th style={{ width: 34 }}>
                  <input
                    type="checkbox"
                    aria-label="Tout sélectionner"
                    checked={tousCoches}
                    onChange={() => setSelection(tousCoches ? new Set() : new Set(vue.map((p) => p.id)))}
                  />
                </th>
                {colonnes.map((c) => (
                  <th key={c.cle} className={c.nombre ? 'nombre' : undefined} style={{ width: c.largeur }}>
                    <span className="th-produit">
                      {c.tri ? (
                        <button className="th-tri" onClick={() => trier(c.cle)}>
                          {c.titre}
                          <span className={tri.cle === c.cle ? 'fleche active' : 'fleche'}>{tri.cle === c.cle ? (tri.sens === 1 ? '↑' : '↓') : '↕'}</span>
                        </button>
                      ) : (
                        <span>{c.titre}</span>
                      )}
                      <button className={`th-filtre ${filtres[c.cle] && !(c.cle === 'statut' && filtres.statut === 'actifs') ? 'actif' : ''}`} aria-label={`Filtrer ${c.titre}`} onClick={() => ouvrirFiltre(c.cle)}>
                        <Icone nom="filtre" taille={12} />
                      </button>
                    </span>
                  </th>
                ))}
                <th style={{ width: 52 }}>Action</th>
              </tr>
              {voirFiltres && (
                <tr className="ligne-filtres">
                  <th />
                  {colonnes.map((c) => (
                    <th key={c.cle}>
                      {c.cle === 'statut' ? (
                        <select ref={(el) => void (champsFiltres.current[c.cle] = el)} value={filtres.statut ?? ''} onChange={(e) => setFiltres({ ...filtres, statut: e.target.value })}>
                          <option value="actifs">Actifs</option>
                          <option value="">Tous</option>
                          {(Object.keys(PASTILLE) as Statut[]).map((s) => <option key={s} value={s}>{s}</option>)}
                        </select>
                      ) : c.cle === 'designation' ? (
                        <span className="filtre-double">
                          <input ref={(el) => void (champsFiltres.current[c.cle] = el)} value={filtres[c.cle] ?? ''} placeholder="Contient…" onChange={(e) => setFiltres({ ...filtres, [c.cle]: e.target.value })} />
                          <select value={filtres.type ?? ''} onChange={(e) => setFiltres({ ...filtres, type: e.target.value })} aria-label="Type">
                            <option value="">Tous</option>
                            <option value="simple">Produits</option>
                            <option value="pack">Packs</option>
                          </select>
                        </span>
                      ) : (
                        <input
                          ref={(el) => void (champsFiltres.current[c.cle] = el)}
                          value={filtres[c.cle] ?? ''}
                          placeholder={c.nombre ? 'ex. <10' : 'Contient…'}
                          className={c.nombre ? 'nombre' : undefined}
                          onChange={(e) => setFiltres({ ...filtres, [c.cle]: e.target.value })}
                        />
                      )}
                    </th>
                  ))}
                  <th />
                </tr>
              )}
            </thead>
            <tbody>
              {!produits ? (
                <tr><td colSpan={colonnes.length + 2} className="vide">Chargement…</td></tr>
              ) : visibles.length === 0 ? (
                <tr><td colSpan={colonnes.length + 2} className="vide">Aucun produit trouvé.</td></tr>
              ) : (
                visibles.map((p) => (
                  <tr key={p.id} className={selection.has(p.id) ? 'selectionnee' : undefined} onDoubleClick={() => void ouvrir(p.id)}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Sélectionner ${p.designation}`}
                        checked={selection.has(p.id)}
                        onChange={() => setSelection((s) => {
                          const n = new Set(s);
                          if (n.has(p.id)) n.delete(p.id);
                          else n.add(p.id);
                          return n;
                        })}
                      />
                    </td>
                    {colonnes.map((c) => (
                      <td key={c.cle} className={c.nombre ? 'nombre' : c.cle === 'code' || c.cle === 'codeBarre' ? 'mono' : c.cle === 'designation' ? 'cellule-designation' : undefined} title={c.cle === 'fournisseur' || c.cle === 'emplacement' ? String(c.valeur(p) ?? '') : undefined}>
                        {c.cle === 'designation' ? (
                          <>
                            <strong className="designation">{p.designation}</strong>
                            {p.estPack && <span className="pastille bleue" style={{ marginLeft: 6 }}>Pack</span>}
                            <div className="secondaire">{p.categorie}</div>
                          </>
                        ) : (
                          affichage(c, p)
                        )}
                      </td>
                    ))}
                    <td>
                      <button className="bouton discret petit" title={gerer ? 'Modifier' : 'Voir'} aria-label={`Modifier ${p.designation}`} onClick={() => void ouvrir(p.id)}>
                        <Icone nom="crayon" taille={15} />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <div className="pied-table-produits">
          <div className="pagination">
            <button aria-label="Première page" disabled={debut === 0} onClick={() => setPage(0)}>«</button>
            <button aria-label="Page précédente" disabled={debut === 0} onClick={() => setPage(Math.max(0, page - 1))}>‹</button>
            <button aria-label="Page suivante" disabled={debut + parPage >= vue.length} onClick={() => setPage(Math.min(pages - 1, page + 1))}>›</button>
            <button aria-label="Dernière page" disabled={debut + parPage >= vue.length} onClick={() => setPage(pages - 1)}>»</button>
            <span>
              {vue.length ? `${formaterNombre(debut + 1)} à ${formaterNombre(Math.min(debut + parPage, vue.length))} sur ${formaterNombre(vue.length)}` : '0 produit'}
            </span>
            <select value={parPage} onChange={(e) => setParPage(Number(e.target.value))} aria-label="Produits par page">
              {[25, 50, 100, 500].map((n) => <option key={n} value={n}>{n} par page</option>)}
            </select>
          </div>
          <button className="bouton-icone" title={selection.size ? 'Exporter la sélection (Excel)' : 'Exporter la liste (Excel)'} aria-label="Exporter en Excel" disabled={!vue.length} onClick={() => void exporter()}>
            <Icone nom="telecharger" taille={16} />
          </button>
        </div>
      </div>
      {edition === 'pack' || (edition && edition !== 'nouveau' && edition.estPack) ? (
        <FichePack
          pack={edition === 'pack' ? undefined : (edition as Produit)}
          produits={produits ?? []}
          onFermer={() => setEdition(undefined)}
          onEnregistre={() => {
            setEdition(undefined);
            void charger();
          }}
        />
      ) : (
        edition && (
          <FicheProduit
            produit={edition === 'nouveau' ? undefined : edition}
            onFermer={() => setEdition(undefined)}
            onEnregistre={() => {
              setEdition(undefined);
              void charger();
            }}
          />
        )
      )}
    </>
  );
}
