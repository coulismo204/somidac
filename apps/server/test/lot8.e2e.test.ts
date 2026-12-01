import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { demarrerServeur, IdentiteAppareil, initialiserAvecGerant, requete, ServeurTest, viderBase } from './outils';

/** Packs de produits (vendus comme un article, stock de leurs composants) et colonnes de la liste des produits. */
describe('Packs et liste des produits', () => {
  let srv: ServeurTest;
  let gerant: { poste: IdentiteAppareil; jeton: string };
  const g = (m: string, c: string, corps?: unknown) => requete(srv, m, c, { appareil: gerant.poste, jeton: gerant.jeton, corps });
  const jour = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();
  const ids: Record<string, string> = {};
  const produit = async (id: string) => (await g('GET', `/produits/${id}`)).corps;

  before(async () => {
    await viderBase();
    srv = await demarrerServeur();
    gerant = await initialiserAvecGerant(srv);
    const cats = (await g('GET', '/categories')).corps;
    ids.soins = cats.find((c: { nom: string }) => c.nom === 'Soins du corps').id;
    ids.savon = (await g('POST', '/produits', { designation: 'Savon karité', categorieId: ids.soins, suiviLot: false, emplacement: 'Rayon A2', conditionnements: [{ nom: 'Pièce', nbPieces: 1, prixVente: 350 }] })).corps.id;
    ids.lait = (await g('POST', '/produits', { designation: 'Lait corporel', categorieId: ids.soins, suiviLot: true, conditionnements: [{ nom: 'Pièce', nbPieces: 1, prixVente: 1_500 }] })).corps.id;
    ids.fournisseur = (await g('POST', '/fournisseurs', { nom: 'Grossiste du Port' })).corps.id;
    const r = await g('POST', '/receptions', {
      fournisseurId: ids.fournisseur,
      typeDocument: 'bl',
      reference: 'BL-1',
      date: jour,
      lignes: [
        { produitId: ids.savon, quantite: 20, prixAchat: 200 },
        { produitId: ids.lait, quantite: 6, prixAchat: 900, numeroLot: 'L-A', datePeremption: '2027-06-30' },
        { produitId: ids.lait, quantite: 6, prixAchat: 900, numeroLot: 'L-B', datePeremption: '2028-06-30' },
      ],
    });
    assert.equal(r.statut, 201, JSON.stringify(r.corps));
    ids.client = (await g('POST', '/clients', { raisonSociale: 'Bon Prix', type: 'supermarche' })).corps.id;
  });
  after(async () => srv?.arreter());

  it('liste : code-barres, dernier fournisseur, emplacement', async () => {
    await g('PUT', `/produits/${ids.lait}`, { ...(await produit(ids.lait)), emplacement: 'Réserve', codesBarres: [{ code: '6009000000017', conditionnement: 0 }] });
    const liste = (await g('GET', '/produits')).corps as { id: string; codeBarre: string | null; fournisseur: string | null; emplacement: string | null; estPack: boolean }[];
    const lait = liste.find((p) => p.id === ids.lait)!;
    assert.equal(lait.codeBarre, '6009000000017');
    assert.equal(lait.fournisseur, 'Grossiste du Port');
    assert.equal(lait.emplacement, 'Réserve');
    assert.equal(liste.find((p) => p.id === ids.savon)!.emplacement, 'Rayon A2');
    assert.equal(lait.estPack, false);
  });

  it('pack : composition contrôlée, stock et coût tirés des composants', async () => {
    const base = { designation: 'Coffret beauté', categorieId: ids.soins, suiviLot: true, seuilAlerte: 5, conditionnements: [{ nom: 'Pièce', nbPieces: 1, prixVente: 3_000 }] };
    assert.equal((await g('POST', '/produits', { ...base, composants: [{ produitId: ids.savon, quantite: 1 }] })).corps.code, 'PACK_INVALIDE');
    assert.equal((await g('POST', '/produits', { ...base, composants: [{ produitId: ids.savon, quantite: 1 }, { produitId: ids.savon, quantite: 1 }] })).corps.code, 'COMPOSANT_DOUBLON');
    const r = await g('POST', '/produits', { ...base, composants: [{ produitId: ids.savon, quantite: 2 }, { produitId: ids.lait, quantite: 1 }] });
    assert.equal(r.statut, 201, JSON.stringify(r.corps));
    ids.pack = r.corps.id;
    const p = await produit(ids.pack);
    assert.equal(p.estPack, true);
    assert.equal(p.suiviLot, false, 'le pack ne suit pas de lot lui-même');
    assert.equal(p.seuilAlerte, 0);
    assert.equal(p.stock, 10, '20 savons / 2 et 12 laits / 1 : 10 coffrets');
    assert.equal(p.cmp, 2 * 200 + 900);
    assert.deepEqual(p.composants.map((c: { designation: string; quantite: number }) => [c.designation, c.quantite]), [['Lait corporel', 1], ['Savon karité', 2]]);
    ids.packPiece = p.conditionnements[0].id;
    const imbrique = await g('POST', '/produits', { ...base, designation: 'Double coffret', composants: [{ produitId: ids.pack, quantite: 2 }] });
    assert.equal(imbrique.corps.code, 'PACK_INVALIDE');
    // Un produit simple ne devient pas un pack, et inversement.
    assert.equal((await g('PUT', `/produits/${ids.savon}`, { ...(await produit(ids.savon)), composants: [{ produitId: ids.lait, quantite: 2 }] })).corps.code, 'NATURE_PRODUIT');
    assert.equal((await g('PUT', `/produits/${ids.pack}`, { ...p, composants: [] })).corps.code, 'NATURE_PRODUIT');
    // Absent de l'état du stock ; ni achat ni ajustement direct.
    const etat = (await g('GET', '/stock')).corps.produits as { id: string }[];
    assert.ok(!etat.some((x) => x.id === ids.pack));
    const ajust = await g('POST', '/stock/ajustements', { produitId: ids.pack, type: 'ajustement', quantite: 3, motif: 'Essai' });
    assert.equal(ajust.corps.code, 'PRODUIT_PACK');
    const achat = await g('POST', '/receptions', { fournisseurId: ids.fournisseur, typeDocument: 'bl', reference: 'BL-2', date: jour, lignes: [{ produitId: ids.pack, quantite: 1, prixAchat: 1 }] });
    assert.equal(achat.corps.code, 'PRODUIT_PACK');
  });

  it('vente d’un pack : chaque composant sort (lot qui périme en premier), coût = somme des composants', async () => {
    const bl = await g('POST', '/livraisons', { clientId: ids.client, date: jour, lignes: [{ produitId: ids.pack, conditionnementId: ids.packPiece, quantite: 8 }] });
    const v = await g('POST', `/livraisons/${bl.corps.id}/valider`);
    assert.equal(v.statut, 200, JSON.stringify(v.corps));
    assert.equal((await produit(ids.savon)).stock, 4);
    const lait = await produit(ids.lait);
    assert.equal(lait.stock, 4);
    assert.deepEqual(lait.lots.map((l: { numero: string; quantite: number }) => [l.numero, l.quantite]), [['L-B', 4]], 'le lot L-A (péremption la plus proche) sort en premier');
    assert.equal((await produit(ids.pack)).stock, 2);
    const d = (await g('GET', `/livraisons/${bl.corps.id}`)).corps;
    const ligne = d.lignes[0];
    assert.equal(ligne.coutPiece, 1_300);
    assert.equal(ligne.estPack, true);
    assert.deepEqual(
      ligne.lots.map((l: { produit: string; numero: string; quantite: number }) => [l.produit, l.quantite]).sort(),
      [['Lait corporel', 2], ['Lait corporel', 6], ['Savon karité', 16]],
    );
    ids.bl = bl.corps.id;
    ids.ligne = ligne.id;
    // Pas assez de composants : le message nomme le pack.
    const trop = await g('POST', '/livraisons', { clientId: ids.client, date: jour, lignes: [{ produitId: ids.pack, conditionnementId: ids.packPiece, quantite: 3 }] });
    const refus = await g('POST', `/livraisons/${trop.corps.id}/valider`);
    assert.equal(refus.corps.code, 'STOCK_INSUFFISANT');
    assert.match(refus.corps.message, /^Pack « Coffret beauté » : Stock insuffisant pour « Savon karité »/);
  });

  it('refus à la livraison puis avoir : les composants reviennent dans leurs lots', async () => {
    const rec = await g('POST', `/livraisons/${ids.bl}/reception`, { lignes: [{ ligneId: ids.ligne, quantiteAcceptee: 6, motifRefus: 'Coffrets abîmés' }] });
    assert.ok(rec.statut < 300, JSON.stringify(rec.corps));
    assert.equal((await produit(ids.savon)).stock, 8);
    const lait = await produit(ids.lait);
    assert.equal(lait.stock, 6);
    assert.deepEqual(lait.lots.map((l: { numero: string; quantite: number }) => [l.numero, l.quantite]), [['L-A', 2], ['L-B', 4]]);

    const f = await g('POST', `/livraisons/${ids.bl}/facturer`);
    const lignes = (await g('GET', `/factures/${f.corps.id}`)).corps.lignes as { id: string }[];
    const a = await g('POST', `/factures/${f.corps.id}/avoirs`, { motif: 'Retour client', lignes: [{ factureLigneId: lignes[0].id, quantite: 1, destination: 'stock' }] });
    assert.equal(a.statut, 201, JSON.stringify(a.corps));
    assert.equal((await produit(ids.savon)).stock, 10);
    assert.equal((await produit(ids.lait)).stock, 7);
    assert.equal((await produit(ids.pack)).stock, 5);
  });

  it('nouvelle composition : vaut pour les ventes suivantes', async () => {
    const p = await produit(ids.pack);
    const m = await g('PUT', `/produits/${ids.pack}`, { ...p, composants: [{ produitId: ids.savon, quantite: 1 }, { produitId: ids.lait, quantite: 1 }] });
    assert.equal(m.statut, 200, JSON.stringify(m.corps));
    const apres = await produit(ids.pack);
    assert.equal(apres.stock, 7);
    assert.equal(apres.cmp, 200 + 900);
  });
});
