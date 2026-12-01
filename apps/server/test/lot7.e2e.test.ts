import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { demarrerServeur, IdentiteAppareil, initialiserAvecGerant, requete, ServeurTest, sql, viderBase } from './outils';

/** Réceptions en une étape (Stock › Entrées de stock) et grand livre (comptes clients, ventes des commerciaux). */
describe('Réceptions et grand livre', () => {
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
  const demain = (() => {
    const d = new Date(Date.now() + 86_400_000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();
  const ids: Record<string, string> = {};

  async function creerUtilisateur(identifiant: string, roles: string[]) {
    await g('POST', '/utilisateurs', { identifiant, nomComplet: identifiant, motDePasseInitial: 'Initial#2026', roles, plafondRemisePct: 10 });
    const c = await requete(srv, 'POST', '/auth/connexion', { appareil: gerant.poste, corps: { identifiant, motDePasse: 'Initial#2026' } });
    jetons[identifiant] = c.corps.jeton;
    await en(identifiant)('POST', '/auth/mot-de-passe', { ancienMotDePasse: 'Initial#2026', nouveauMotDePasse: 'Nouveau#2026' });
  }
  async function livrerEtFacturer(qui: (m: string, c: string, corps?: unknown) => ReturnType<typeof g>, clientId: string, produitId: string, conditionnementId: string, quantite: number) {
    const bl = await qui('POST', '/livraisons', { clientId, date: jour, lignes: [{ produitId, conditionnementId, quantite }] });
    await qui('POST', `/livraisons/${bl.corps.id}/valider`);
    const l = (await qui('GET', `/livraisons/${bl.corps.id}`)).corps.lignes[0];
    await qui('POST', `/livraisons/${bl.corps.id}/reception`, { lignes: [{ ligneId: l.id, quantiteAcceptee: quantite }] });
    return (await qui('POST', `/livraisons/${bl.corps.id}/facturer`)).corps.id as string;
  }

  before(async () => {
    await viderBase();
    srv = await demarrerServeur();
    gerant = await initialiserAvecGerant(srv);
    await creerUtilisateur('awa', ['commercial']);
    await creerUtilisateur('moussa', ['magasinier']);
    const cats = (await g('GET', '/categories')).corps;
    ids.soins = cats.find((c: { nom: string }) => c.nom === 'Soins du corps').id;
    ids.savon = (await g('POST', '/produits', {
      designation: 'Savon karité',
      categorieId: ids.soins,
      suiviLot: false,
      conditionnements: [{ nom: 'Pièce', nbPieces: 1, prixVente: 350 }, { nom: 'Carton de 24', nbPieces: 24, prixVente: 7_800 }],
    })).corps.id;
    const conds = (await g('GET', `/produits/${ids.savon}`)).corps.conditionnements;
    ids.carton = conds.find((c: { nbPieces: number }) => c.nbPieces === 24).id;
    ids.fournisseur = (await g('POST', '/fournisseurs', { nom: 'Grossiste du Port' })).corps.id;
  });
  after(async () => srv?.arreter());

  it('réception en une étape : produit existant, nouveau produit, prix de vente mis à jour', async () => {
    const r = await g('POST', '/receptions', {
      fournisseurId: ids.fournisseur,
      typeDocument: 'bl',
      reference: 'BL-889',
      date: jour,
      lignes: [
        { produitId: ids.savon, conditionnementId: ids.carton, quantite: 2, prixAchat: 4_800, prixVente: 8_000 },
        { nouveauProduit: { designation: 'Lait corporel 400 ml', categorieId: ids.soins, codeBarre: '6009000000001', suiviLot: true }, quantite: 12, prixAchat: 900, prixVente: 1_500, numeroLot: 'L1', datePeremption: '2028-01-31' },
      ],
    });
    assert.equal(r.statut, 201, JSON.stringify(r.corps));
    assert.equal(r.corps.numero, `ACH-${annee}-00001`);
    assert.equal(r.corps.nouveauxProduits, 1);
    const savon = (await g('GET', `/produits/${ids.savon}`)).corps;
    assert.equal(savon.stock, 48);
    assert.equal(savon.conditionnements.find((c: { id: string }) => c.id === ids.carton).prixVente, 8_000);
    const lait = (await g('GET', '/produits/code-barres/6009000000001')).corps.produit;
    assert.equal(lait.code, 'P-0002');
    assert.equal(lait.stock, 12);
    assert.equal(lait.conditionnements[0].prixVente, 1_500);
    assert.equal(lait.lots[0].numero, 'L1');
    ids.lait = lait.id;
    ids.laitPiece = lait.conditionnements[0].id;
    const [a] = await sql<{ type_document: string; reference_fournisseur: string }>('SELECT type_document, reference_fournisseur FROM achats');
    assert.deepEqual([a.type_document, a.reference_fournisseur], ['bl', 'BL-889']);
  });

  it('un même BL ne se reçoit pas deux fois ; une erreur n’enregistre rien', async () => {
    const doublon = await g('POST', '/receptions', { fournisseurId: ids.fournisseur, typeDocument: 'bl', reference: 'bl-889', date: jour, lignes: [{ produitId: ids.savon, quantite: 1, prixAchat: 200 }] });
    assert.equal(doublon.statut, 409);
    assert.equal(doublon.corps.code, 'REFERENCE_DEJA_RECUE');
    const sansLot = await g('POST', '/receptions', {
      fournisseurId: ids.fournisseur,
      typeDocument: 'facture',
      reference: 'FA-12',
      date: jour,
      lignes: [{ nouveauProduit: { designation: 'Crème visage', categorieId: ids.soins, suiviLot: true }, quantite: 5, prixAchat: 1_000 }],
    });
    assert.equal(sansLot.corps.code, 'LOT_REQUIS');
    assert.equal((await sql("SELECT 1 FROM produits WHERE designation = 'Crème visage'")).length, 0, 'le produit n’est pas créé');
  });

  it('le magasinier reçoit et crée des produits, mais ne fixe pas les prix de vente', async () => {
    const prix = await en('moussa')('POST', '/receptions', {
      fournisseurId: ids.fournisseur, typeDocument: 'bl', reference: 'BL-890', date: jour,
      lignes: [{ nouveauProduit: { designation: 'Seau 10 L', categorieId: ids.soins, suiviLot: false }, quantite: 10, prixAchat: 1_200, prixVente: 2_000 }],
    });
    assert.equal(prix.statut, 403);
    const ok = await en('moussa')('POST', '/receptions', {
      fournisseurId: ids.fournisseur, typeDocument: 'bl', reference: 'BL-890', date: jour,
      lignes: [{ nouveauProduit: { designation: 'Seau 10 L', categorieId: ids.soins, suiviLot: false }, quantite: 10, prixAchat: 1_200 }],
    });
    assert.equal(ok.statut, 201, JSON.stringify(ok.corps));
    assert.equal((await en('awa')('POST', '/receptions', { fournisseurId: ids.fournisseur, typeDocument: 'bl', reference: 'X', date: jour, lignes: [{ produitId: ids.savon, quantite: 1, prixAchat: 1 }] })).statut, 403);
  });

  it('liste des réceptions : valeur d’achat et bénéfice attendu', async () => {
    const l = (await g('GET', '/receptions')).corps;
    const r1 = l.find((x: { reference: string }) => x.reference === 'BL-889');
    assert.equal(r1.total, 2 * 4_800 + 12 * 900);
    assert.equal(r1.beneficeAttendu, 2 * 8_000 + 12 * 1_500 - (2 * 4_800 + 12 * 900));
    assert.equal(r1.pieces, 60);
    assert.equal(l.find((x: { reference: string }) => x.reference === 'BL-890').beneficeAttendu, null, 'sans prix de vente, pas de bénéfice annoncé');
  });

  it('grand livre clients : débit, crédit, solde progressif, lettrage, cumul antérieur', async () => {
    ids.bonPrix = (await g('POST', '/clients', { raisonSociale: 'Bon Prix', type: 'supermarche' })).corps.id;
    ids.boutique = (await g('POST', '/clients', { raisonSociale: 'Boutique Fatou', type: 'boutique' })).corps.id;
    const fac1 = await livrerEtFacturer(en('awa'), ids.bonPrix, ids.lait, ids.laitPiece, 2);
    const fac2 = await livrerEtFacturer(g, ids.bonPrix, ids.savon, ids.carton, 1);
    await livrerEtFacturer(g, ids.boutique, ids.savon, ids.carton, 1);
    const caisse = (await g('GET', '/tresorerie/comptes')).corps[0].id;
    await g('POST', '/paiements/encaissements', { clientId: ids.bonPrix, compteId: caisse, affectations: [{ factureId: fac1, montant: 3_000 }] });
    const p2 = await g('POST', '/paiements/encaissements', { clientId: ids.bonPrix, compteId: caisse, affectations: [{ factureId: fac2, montant: 5_000 }] });

    const gl = (await g('GET', `/rapports/grand-livre?du=${jour}&au=${jour}`)).corps;
    assert.equal(gl.comptes.length, 2);
    const bp = gl.comptes.find((c: { nom: string }) => c.nom === 'Bon Prix');
    assert.deepEqual(bp.cumul, { debit: 0, credit: 0, solde: 0 });
    assert.deepEqual(bp.ecritures.map((e: { journal: string; debit: number; credit: number; solde: number }) => [e.journal, e.debit, e.credit, e.solde]), [
      ['VE', 3_000, 0, 3_000],
      ['VE', 8_000, 0, 11_000],
      ['CA', 0, 3_000, 8_000],
      ['CA', 0, 5_000, 3_000],
    ]);
    assert.deepEqual(bp.ecritures.map((e: { lettre?: string | null }) => e.lettre ?? null), ['A', null, 'A', null], 'facture soldée et son règlement lettrés');
    assert.deepEqual(bp.total, { debit: 11_000, credit: 8_000, solde: 3_000 });
    assert.equal(gl.total.debit, 11_000 + 8_000);

    // Le lendemain : tout passe en cumul des mouvements antérieurs.
    const apres = (await g('GET', `/rapports/grand-livre?du=${demain}&au=${demain}`)).corps;
    const bp2 = apres.comptes.find((c: { nom: string }) => c.nom === 'Bon Prix');
    assert.deepEqual(bp2.cumul, { debit: 11_000, credit: 8_000, solde: 3_000 });
    assert.equal(bp2.ecritures.length, 0);
    assert.deepEqual(bp2.total, { debit: 11_000, credit: 8_000, solde: 3_000 });

    // Annulation d'un règlement : écriture inverse au débit.
    await g('POST', `/paiements/${p2.corps.id}/annuler`, { motif: 'Chèque rejeté' });
    const annule = (await g('GET', `/rapports/grand-livre?du=${jour}&au=${jour}&compte=${ids.bonPrix}`)).corps;
    assert.equal(annule.comptes.length, 1);
    assert.equal(annule.comptes[0].total.solde, 8_000);
    assert.match(annule.comptes[0].ecritures.at(-1).libelle, /Annulation du règlement/);
  });

  it('le commercial voit les comptes des clients qu’il a livrés, et ses seules ventes', async () => {
    const gl = (await en('awa')('GET', `/rapports/grand-livre?du=${jour}&au=${jour}`)).corps;
    assert.deepEqual(gl.comptes.map((c: { nom: string }) => c.nom), ['Bon Prix']);
    const ventes = (await en('awa')('GET', `/rapports/grand-livre?type=ventes&du=${jour}&au=${jour}`)).corps;
    assert.equal(ventes.montants, 'HT');
    assert.equal(ventes.comptes.length, 1);
    assert.equal(ventes.comptes[0].code, 'awa');
    assert.deepEqual(ventes.comptes[0].total, { debit: 3_000, credit: 0, solde: 3_000 });
    const tous = (await g('GET', `/rapports/grand-livre?type=ventes&du=${jour}&au=${jour}`)).corps;
    assert.deepEqual(tous.comptes.map((c: { code: string }) => c.code).sort(), ['awa', 'gerant']);
    assert.equal((await en('moussa')('GET', '/rapports/grand-livre')).statut, 403);
  });
});
