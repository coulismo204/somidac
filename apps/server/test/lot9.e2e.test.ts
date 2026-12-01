import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { demarrerServeur, IdentiteAppareil, initialiserAvecGerant, requete, ServeurTest, sql, viderBase } from './outils';

/** Bons de sortie de stock (hors vente) et bon d'entrée, saisis par le magasinier. */
describe('Bons de sortie et bons d’entrée', () => {
  let srv: ServeurTest;
  let gerant: { poste: IdentiteAppareil; jeton: string };
  const jetons: Record<string, string> = {};
  const g = (m: string, c: string, corps?: unknown) => requete(srv, m, c, { appareil: gerant.poste, jeton: gerant.jeton, corps });
  const en = (qui: string) => (m: string, c: string, corps?: unknown) => requete(srv, m, c, { appareil: gerant.poste, jeton: jetons[qui], corps });
  const annee = new Date().getFullYear();
  const jour = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();
  const ids: Record<string, string> = {};

  async function creerUtilisateur(identifiant: string, roles: string[]) {
    await g('POST', '/utilisateurs', { identifiant, nomComplet: identifiant, motDePasseInitial: 'Initial#2026', roles, plafondRemisePct: 10 });
    const c = await requete(srv, 'POST', '/auth/connexion', { appareil: gerant.poste, corps: { identifiant, motDePasse: 'Initial#2026' } });
    jetons[identifiant] = c.corps.jeton;
    await en(identifiant)('POST', '/auth/mot-de-passe', { ancienMotDePasse: 'Initial#2026', nouveauMotDePasse: 'Nouveau#2026' });
  }

  before(async () => {
    await viderBase();
    srv = await demarrerServeur();
    gerant = await initialiserAvecGerant(srv);
    await creerUtilisateur('moussa', ['magasinier']);
    await creerUtilisateur('awa', ['commercial']);
    const cats = (await g('GET', '/categories')).corps;
    ids.soins = cats.find((c: { nom: string }) => c.nom === 'Soins du corps').id;
    ids.savon = (await g('POST', '/produits', { designation: 'Savon karité', categorieId: ids.soins, suiviLot: false, conditionnements: [{ nom: 'Pièce', nbPieces: 1, prixVente: 350 }] })).corps.id;
    ids.lait = (await g('POST', '/produits', { designation: 'Lait corporel', categorieId: ids.soins, suiviLot: true, conditionnements: [{ nom: 'Pièce', nbPieces: 1, prixVente: 1_500 }] })).corps.id;
    ids.fournisseur = (await g('POST', '/fournisseurs', { nom: 'Grossiste du Port' })).corps.id;
  });
  after(async () => srv?.arreter());

  it('le magasinier reçoit la marchandise et tire le bon d’entrée avec prix d’achat et de vente', async () => {
    const r = await en('moussa')('POST', '/receptions', {
      fournisseurId: ids.fournisseur,
      typeDocument: 'bl',
      reference: 'BL-77',
      date: jour,
      lignes: [
        { produitId: ids.savon, quantite: 50, prixAchat: 200 },
        { produitId: ids.lait, quantite: 10, prixAchat: 900, numeroLot: 'L-A', datePeremption: '2027-06-30' },
        { produitId: ids.lait, quantite: 10, prixAchat: 950, numeroLot: 'L-B', datePeremption: '2028-06-30' },
      ],
    });
    assert.equal(r.statut, 201, JSON.stringify(r.corps));
    ids.achat = r.corps.id;
    const bon = await en('moussa')('GET', `/receptions/${ids.achat}/bon`);
    assert.equal(bon.statut, 200, JSON.stringify(bon.corps));
    assert.equal(bon.corps.numero, `ACH-${annee}-00001`);
    assert.equal(bon.corps.reference, 'BL-77');
    assert.equal(bon.corps.auteur, 'moussa');
    assert.deepEqual(bon.corps.lignes.map((l: { designation: string; quantite: number; prixAchat: number; prixVente: number }) => [l.designation, l.quantite, l.prixAchat, l.prixVente]), [
      ['Savon karité', 50, 200, 350],
      ['Lait corporel', 10, 900, 1_500],
      ['Lait corporel', 10, 950, 1_500],
    ]);
    // Le prix de vente du bon reste celui de la réception, même si la fiche change ensuite.
    const savon = (await g('GET', `/produits/${ids.savon}`)).corps;
    await g('PUT', `/produits/${ids.savon}`, { ...savon, conditionnements: [{ ...savon.conditionnements[0], prixVente: 400 }], codesBarres: [] });
    assert.equal((await g('GET', `/receptions/${ids.achat}/bon`)).corps.lignes[0].prixVente, 350);
    assert.equal((await en('awa')('GET', `/receptions/${ids.achat}/bon`)).statut, 403);
  });

  it('bon de sortie : plusieurs articles, lot qui périme en premier, numéro BS, coûts et prix figés', async () => {
    const corps = { date: jour, motif: 'usage_interne', notes: 'Toilettes du magasin', lignes: [{ produitId: ids.savon, quantite: 4 }, { produitId: ids.lait, quantite: 12 }] };
    assert.equal((await en('awa')('POST', '/stock/sorties', corps)).statut, 403);
    const r = await en('moussa')('POST', '/stock/sorties', corps);
    assert.equal(r.statut, 201, JSON.stringify(r.corps));
    assert.equal(r.corps.numero, `BS-${annee}-00001`);
    assert.equal(r.corps.valeur, 4 * 200 + 12 * 925, 'au coût moyen pondéré (R1)');
    ids.sortie = r.corps.id;
    assert.equal((await g('GET', `/produits/${ids.savon}`)).corps.stock, 46);
    const lait = (await g('GET', `/produits/${ids.lait}`)).corps;
    assert.deepEqual(lait.lots.map((l: { numero: string; quantite: number }) => [l.numero, l.quantite]), [['L-B', 8]]);

    const d = (await en('moussa')('GET', `/stock/sorties/${ids.sortie}`)).corps;
    assert.equal(d.libelleMotif, 'Usage interne');
    assert.equal(d.auteur, 'moussa');
    const l = d.lignes.find((x: { designation: string }) => x.designation === 'Lait corporel');
    assert.equal(l.quantite, 12);
    assert.equal(l.prixAchat, Math.round((10 * 925 + 2 * 925) / 12), 'coût moyen pondéré du produit');
    assert.equal(l.prixVente, 1_500);
    assert.deepEqual(l.lots.map((x: { numero: string; quantite: number }) => [x.numero, x.quantite]), [['L-A', 10], ['L-B', 2]]);
    const mouv = await sql("SELECT type::text, count(*)::int AS n FROM mouvements_stock WHERE document_id = $1 GROUP BY 1", [ids.sortie]);
    assert.deepEqual(mouv, [{ type: 'sortie', n: 3 }]);

    const liste = (await en('moussa')('GET', `/stock/sorties?du=${jour}&au=${jour}`)).corps;
    assert.equal(liste.length, 1);
    assert.equal(liste[0].pieces, 16);
  });

  it('contrôles : stock insuffisant (rien n’est enregistré), motif « Autre » à préciser, casse au bon type', async () => {
    const trop = await en('moussa')('POST', '/stock/sorties', { date: jour, motif: 'perte', lignes: [{ produitId: ids.savon, quantite: 1 }, { produitId: ids.lait, quantite: 99 }] });
    assert.equal(trop.corps.code, 'STOCK_INSUFFISANT');
    assert.equal((await g('GET', `/produits/${ids.savon}`)).corps.stock, 46, 'tout ou rien');
    const autre = await en('moussa')('POST', '/stock/sorties', { date: jour, motif: 'autre', lignes: [{ produitId: ids.savon, quantite: 1 }] });
    assert.equal(autre.statut, 400);
    const casse = await en('moussa')('POST', '/stock/sorties', { date: jour, motif: 'casse', lignes: [{ produitId: ids.savon, quantite: 2 }] });
    assert.equal(casse.corps.numero, `BS-${annee}-00002`, 'pas de trou dans la numérotation');
    const m = await sql("SELECT type::text FROM mouvements_stock WHERE document_id = $1", [casse.corps.id]);
    assert.deepEqual(m, [{ type: 'casse' }]);
  });
});
