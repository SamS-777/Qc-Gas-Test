// Scénarios de l'appli, dont les reproductions des trois revues de code (2026-11-07). Réseau entièrement simulé.
import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import { APP_VERSION, mockNet, open, searchNear, searchRoute, detoursDone, text, makeFeed, isoAgo, H } from "./helpers.mjs";

const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", headers: H, body: JSON.stringify(body) });
const sleep = ms => new Promise(r => setTimeout(r, ms));

test.beforeEach(async ({ page }) => {
  page.__errors = [];
  page.on("pageerror", e => page.__errors.push(e.message));
});
test.afterEach(async ({ page }) => { expect(page.__errors, "erreurs JavaScript").toEqual([]); });

/* ---------- Fonctions pures ---------- */
test.describe("logique pure", () => {
  test.beforeEach(async ({ page }) => { await mockNet(page); await open(page); });

  test("classement : prix réel puis distance, médiane et plein", async ({ page }) => {
    const r = await page.evaluate(() => {
      const o = { fuel: 0, fillL: 40, radiusKm: 5, off: new Set(), rebates: { Shell: 3 } };
      const st = [[45.5, -73.6, "a", "Shell", "x", 170, null, null], [45.5, -73.61, "b", "Esso", "y", 168, null, null], [45.5, -73.65, "c", "Esso", "z", 167, null, null], [45.5, -73.62, "d", "Ultramar", "w", 180, null, null]];
      const res = rankNearby(st, { lat: 45.5, lon: -73.6 }, o);
      return { order: res.ranked.map(x => x.name), eff: res.ranked.map(x => x.eff), median: res.median, fill: +res.ranked[0].fill.toFixed(2) };
    });
    expect(r.order).toEqual(["a", "c", "b", "d"]); // a : 170 − 3 = 167, ex æquo avec c mais plus proche
    expect(r.eff).toEqual([167, 167, 168, 180]);
    expect(r.median).toBe(167.5);
    expect(r.fill).toBe(66.8);
  });

  test("point dans un polygone et centre", async ({ page }) => {
    const r = await page.evaluate(() => {
      const sq = [[45, -74], [45, -73], [46, -73], [46, -74]];
      return { inside: inPoly(45.5, -73.5, sq), outside: inPoly(46.5, -73.5, sq), c: polyCenter(sq) };
    });
    expect(r.inside).toBe(true);
    expect(r.outside).toBe(false);
    expect(r.c.lat).toBeCloseTo(45.5, 6);
    expect(r.c.lon).toBeCloseTo(-73.5, 6);
  });

  test("parseGen : ISO strict et calendrier réel", async ({ page }) => {
    const r = await page.evaluate(() => Object.fromEntries([
      "2026-11-07T23:50:00.4402082Z", "2026-11-07T18:50:00-05:00", "2024-02-29T00:00:00Z",
      "2026-02-31T12:34:56Z", "2026-02-29T00:00:00Z", "2026-04-31T00:00:00Z", "2026-11-07T24:00:00Z", "2026-11-07T12:00:00+25:00", "2026-11-07T12:00:00", "n'importe quoi",
    ].map(v => { const t = parseGen(v); return [v, Number.isNaN(t) ? null : new Date(t).toISOString()]; })));
    expect(r["2026-11-07T23:50:00.4402082Z"]).toBe("2026-11-07T23:50:00.440Z");
    expect(r["2026-11-07T18:50:00-05:00"]).toBe("2026-11-07T23:50:00.000Z");
    expect(r["2024-02-29T00:00:00Z"]).toBe("2024-02-29T00:00:00.000Z");
    for (const bad of ["2026-02-31T12:34:56Z", "2026-02-29T00:00:00Z", "2026-04-31T00:00:00Z", "2026-11-07T24:00:00Z", "2026-11-07T12:00:00+25:00", "2026-11-07T12:00:00", "n'importe quoi"]) expect(r[bad], bad).toBeNull();
  });

  test("identifiant de station identique à celui du collecteur Python", async ({ page }) => {
    // Même vecteur que tests/test_collect.py : sha1("station test énergie|1234 rue saint-denis, montréal")[:10]
    const r = await page.evaluate(() => [sha1hex("abc"), stationKey({ name: "Station Test Énergie", address: "1234 Rue Saint-Denis, Montréal" })]);
    expect(r[0]).toBe("a9993e364706816aba3e25717850c26c9cd0d89d");
    expect(r[1]).toBe("48a09cc44d");
  });
});

/* ---------- Parcours principaux ---------- */
test("près de moi : top 10, médiane, autres stations et temps en voiture", async ({ page }) => {
  await mockNet(page); await open(page);
  await searchNear(page); await detoursDone(page);
  expect(await page.locator("#results > li").count()).toBe(10);
  await expect(page.locator("#sumMeta")).toContainText("médiane");
  await expect(page.locator("#restToggle")).toContainText("autres stations");
  expect(await page.locator(".det").count()).toBe(5);
});

test("trajet : alternatives, détours et liens de navigation", async ({ page }) => {
  await mockNet(page); await open(page);
  await searchRoute(page); await detoursDone(page);
  expect(await page.locator(".rt").count()).toBeGreaterThanOrEqual(2);
  await expect(page.locator("#results .gm").first()).toHaveAttribute("href", /waypoints=/);
  await expect(page.locator("#results .wz").first()).toHaveAttribute("href", /waze\.com\/ul\?ll=/);
});

/* ---------- Courses asynchrones (revues 1 et 3) ---------- */
test("changer de mode pendant un calcul de trajet n'affiche pas de trajet fantôme", async ({ page }) => {
  await mockNet(page, { osrmRoute: async (route, n, next) => { await sleep(1500); return next(); } }); await open(page);
  await page.click("label[for=modeRoute]"); await page.fill("#from", "10074 j-j gagnier"); await page.fill("#to", "2175 maisonneuve est");
  await page.click("#go"); await sleep(300); await page.click("label[for=modeNear]"); await sleep(2000);
  const s = await page.evaluate(() => ({ lastMode, summary: !document.getElementById("summary").hidden, busy: document.getElementById("go").disabled }));
  expect(s).toEqual({ lastMode: null, summary: false, busy: false });
});

test("modifier la destination pendant le calcul annule la recherche", async ({ page }) => {
  await mockNet(page, { osrmRoute: async (route, n, next) => { await sleep(700); return next(); } }); await open(page);
  await page.click("label[for=modeRoute]"); await page.fill("#from", "45.5000, -73.5000"); await page.fill("#to", "45.6000, -73.6000");
  await page.click("#go"); await sleep(150); await page.fill("#to", "46.0000, -74.0000"); await sleep(1500);
  expect(await page.evaluate(() => [lastMode, lastB])).toEqual([null, null]);
  await page.click("#go"); await page.waitForSelector("#results li");
  expect(await page.evaluate(() => [lastB.lat, lastB.lon])).toEqual([46, -74]);
});

test("une réponse d'adresse en retard n'écrase pas le champ modifié", async ({ page }) => {
  await mockNet(page, { photon: async (route, u, next) => { await sleep(1200); return next(); } }); await open(page);
  await page.click("label[for=modeNear]"); await page.fill("#from", "10074 j-j gagnier"); await page.click("#go"); await sleep(200);
  await page.evaluate(() => { document.getElementById("from").value = "autre adresse"; }); await sleep(2000);
  expect(await page.evaluate(() => [document.getElementById("fromHint").textContent, picked.from])).toEqual(["", null]);
});

/* ---------- Flux de la Régie (revues 1, 2 et 3) ---------- */
test("flux partiel refusé au démarrage", async ({ page }) => {
  await mockNet(page, { feed: route => json(route, makeFeed({ n: 10 })) }); await open(page, { wait: false });
  await page.click("label[for=modeNear]"); await page.fill("#from", "10074 j-j gagnier"); await page.click("#go");
  await expect(page.locator("#status")).toContainText("incomplet");
  expect(await page.locator("#results li").count()).toBe(0);
});

test("un fichier plus ancien ne remplace pas des prix plus récents", async ({ page }) => {
  let gen = isoAgo(3);
  await mockNet(page, { feed: route => json(route, makeFeed({ gen, shift: gen.startsWith("2026-11-06") ? 50 : 0 })) }); await open(page);
  const before = await page.evaluate(() => generatedMs);
  gen = "2026-11-06T23:00:00Z";
  await page.evaluate(() => { nextFeedTry = 0; });
  await searchNear(page);
  expect(await page.evaluate(() => generatedMs)).toBe(before);
  await expect(page.locator("#status")).toContainText("non rafraîchis");
});

test("échec de rafraîchissement : anciens prix gardés, avertissement, un seul essai par minute", async ({ page }) => {
  let fail = false;
  const calls = await mockNet(page, { feed: (route, n, next) => fail ? route.fulfill({ status: 503, headers: H, body: "x" }) : next() }); await open(page);
  fail = true; await page.evaluate(() => { nextFeedTry = 0; });
  const n0 = calls.feed;
  await searchNear(page);
  for (let i = 0; i < 3; i++) { await page.click("#go"); await sleep(300); }
  expect(calls.feed - n0).toBe(1);
  await expect(page.locator("#status")).toContainText("non rafraîchis");
  expect(await page.locator("#results > li").count()).toBe(10);
});

test("premier chargement en échec : pas de nouveau téléchargement pendant la pause", async ({ page }) => {
  const calls = await mockNet(page, { feed: route => route.fulfill({ status: 503, headers: H, body: "x" }) }); await open(page, { wait: false });
  await sleep(800);
  await page.click("label[for=modeNear]"); await page.fill("#from", "10074 j-j gagnier");
  for (let i = 0; i < 3; i++) { await page.click("#go"); await sleep(300); }
  expect(calls.feed).toBe(1);
  await expect(page.locator("#fresh")).toHaveText("Prix indisponibles");
});

test("un seul téléchargement si on cherche pendant le chargement initial", async ({ page }) => {
  const calls = await mockNet(page, { feed: async route => { await sleep(1000); return json(route, makeFeed()); } });
  await open(page, { wait: false });
  await page.click("label[for=modeNear]"); await page.fill("#from", "10074 j-j gagnier"); await page.click("#go");
  await page.waitForSelector("#results li");
  expect(calls.feed).toBe(1);
});

test("délai réseau : un corps qui ne se termine jamais est coupé", async ({ page }) => {
  const srv = createServer((req, res) => { res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" }); res.write('{"partiel":'); });
  await new Promise(r => srv.listen(8791, r));
  try {
    await mockNet(page, { other: route => route.request().url().includes("localhost:8791") ? route.continue() : route.abort() }); await open(page);
    const r = await page.evaluate(async () => {
      const out = [];
      for (const as of ["json", "buffer"]) { const t0 = Date.now(); try { await fetchT("http://localhost:8791/x", {}, 800, as); out.push("résolu"); } catch (e) { out.push(Date.now() - t0 < 2000 ? "coupé" : "trop long"); } }
      return out;
    });
    expect(r).toEqual(["coupé", "coupé"]);
  } finally { srv.close(); }
});

/* ---------- Données locales (revues 1 et 2) ---------- */
test("préférences corrompues : démarrage normal, valeurs normalisées", async ({ page }) => {
  await mockNet(page);
  await open(page, { prefs: { favs: '{"a":1}', rebates: '{"Shell":99,"Esso":5,"Ultramar":50.5}', brandsOff: '"Shell"', fillL: "99999" } });
  expect(await page.evaluate(() => [JSON.stringify(rebates), localStorage.getItem("et_rebates"), favs.length])).toEqual(['{"Esso":5}', '{"Esso":5}', 0]);
  await searchNear(page);
  await expect(page.locator("#results .fillcost").first()).toContainText("200 L");
});

test("infobulle de trajet : le texte du fournisseur n'est jamais interprété comme du HTML", async ({ page }) => {
  await mockNet(page); await open(page);
  await page.evaluate(async () => {
    mapA.clear(); mapA.flyTo(45.555, -73.59, 14); await new Promise(r => setTimeout(r, 500));
    mapA.polyline([[-73.62, 45.555], [-73.56, 45.555]], { color: "#f00", weight: 14, tip: '<img src=x onerror="window.__xss=1"><b>gras</b>', onClick() {} });
  });
  const box = await page.locator("#map").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await sleep(400);
  const r = await page.evaluate(() => ({ html: document.querySelector(".leaflet-tooltip")?.innerHTML || "", xss: window.__xss || 0 }));
  expect(r.xss).toBe(0);
  expect(r.html).toContain("&lt;img");
});

/* ---------- Détours (revues 2 et 3) ---------- */
test("NoRoute sur une station ne coupe pas les autres", async ({ page }) => {
  await mockNet(page, { osrmTravel: (route, n, next) => n === 1 ? json(route, { code: "NoRoute", message: "Impossible route" }, 400) : next() }); await open(page);
  await searchNear(page); await detoursDone(page);
  expect(await page.locator(".det").count()).toBe(4);
});

test("fournisseur bloqué : disjoncteur, les 5 badges se résolvent en un seul délai", async ({ page }) => {
  await mockNet(page, { osrmTravel: async route => { await sleep(30000); return route.abort(); } }); await open(page);
  const t0 = Date.now();
  await searchNear(page); await detoursDone(page);
  expect(Date.now() - t0).toBeLessThan(20000);
});

/* ---------- Google (revues 1, 2 et 3) — faux Google Maps ---------- */
test("Google OK : carte Google, détours Google", async ({ page }) => {
  await mockNet(page); await open(page, { prefs: { gkey: "GOOD" } });
  await searchNear(page); await detoursDone(page);
  await expect(page.locator("#trafficState")).toHaveText("Google");
  expect(await page.evaluate(() => mapA.kind)).toBe("google");
});

test("clé refusée : repli Esri, indicateur et avertissement durables", async ({ page }) => {
  await mockNet(page); await open(page, { prefs: { gkey: "AUTHFAIL", ttkey: "" } });
  await sleep(800);
  await searchRoute(page);
  await expect(page.locator("#trafficState")).toHaveText("Google indisponible");
  await expect(page.locator("#status")).toContainText("Google indisponible avec cette clé");
  expect(await page.evaluate(() => mapA.kind)).toBe("esri");
});

test("gm_authFailure seul : le chargement Google est rejeté, pas bloqué", async ({ page }) => {
  await mockNet(page); await open(page, { prefs: { gkey: "AUTHONLY" } });
  const r = await page.evaluate(async () => {
    googleBad = false; gmapsPromise = null; delete window.google;
    return Promise.race([loadGoogle().then(() => "résolu", () => "rejeté"), new Promise(res => setTimeout(() => res("bloqué"), 1000))]);
  });
  expect(r).toBe("rejeté");
});

test("script Google injoignable : panne passagère, puis retour automatique", async ({ page }) => {
  let block = true;
  await page.clock.install();
  await mockNet(page, { google: (route, next) => block ? route.abort() : next() });
  await open(page, { prefs: { gkey: "GOOD" } });
  await expect(page.locator("#trafficState")).toHaveText("Google indisponible");
  expect(await page.evaluate(() => [googleBad, mapA.kind])).toEqual([false, "esri"]);
  block = false;
  await page.clock.runFor(2 * 60 * 1000 + 1000); // juste après la fin de la pause de 2 min
  // Puis le temps simulé avance lentement : le faux Google doit avoir le temps d'arriver par le réseau (sinon le délai de 15 s expirerait).
  for (let i = 0; i < 15; i++) { await sleep(100); await page.clock.runFor(200); }
  await expect(page.locator("#trafficState")).toHaveText("Google");
  await expect.poll(() => page.evaluate(() => mapA.kind)).toBe("google");
});

/* ---------- Historique ---------- */
test("historique : la reprise d'un carburant ne dépend pas des autres", async ({ page }) => {
  await page.clock.install();
  const series = { t0: Math.floor(Date.now() / 60000) - 600, debut: Math.floor(Date.now() / 60000) - 600, maj: "", s: {} };
  const calls = await mockNet(page, { hist: (route, code) => code === "R" ? route.fulfill({ status: 503, headers: H, body: "" }) : json(route, series) });
  await open(page);
  await searchNear(page);
  await page.click("#hist summary");
  await expect(page.locator("#histChart")).toContainText("indisponible");
  await page.click("label[for=fuel1]");
  await page.clock.runFor(61_000);
  await page.click("label[for=fuel0]");
  await expect.poll(() => calls.hist.R).toBe(2);
});

/* ---------- Carte : choix du centre et zones ---------- */
test("choisir le centre puis Chercher ici", async ({ page }) => {
  await mockNet(page); await open(page);
  await page.click("label[for=modeNear]"); await page.click("#pickBtn");
  await expect(page.locator("#pickUi")).toBeVisible();
  await page.click("#pickGo"); await page.waitForSelector("#results li");
  await expect(page.locator("#from")).toHaveValue(/9e Avenue/);
  await expect(page.locator("#pickUi")).toBeHidden();
});

test("dessiner une zone : stations à l'intérieur seulement, favori enregistré", async ({ page }) => {
  await mockNet(page); await open(page);
  await page.click("label[for=modeNear]"); await page.click("#drawBtn");
  await page.evaluate(() => mapA.flyTo(45.555, -73.62, 12)); await sleep(600);
  const b = await page.locator("#map").boundingBox();
  for (const [x, y] of [[0.3, 0.3], [0.7, 0.28], [0.75, 0.7], [0.32, 0.72]]) { await page.mouse.click(b.x + b.width * x, b.y + b.height * y); await sleep(150); }
  await expect(page.locator("#drawDone")).toBeEnabled();
  await page.click("#drawDone"); await page.waitForSelector("#results li");
  await expect(page.locator("#sumTitle")).toContainText("dans ta zone");
  expect(await page.evaluate(() => lastAll.every(s => inPoly(s.lat, s.lon, lastPoly)))).toBe(true);
  await page.click("#favBtn");
  await expect(page.locator(".fav-go").first()).toContainText("Zone");
});

/* ---------- Clavier et lecteurs d'écran ---------- */
test("adresse : liste de suggestions accessible (combobox) et choix au clavier", async ({ page }) => {
  await mockNet(page); await open(page);
  const from = page.locator("#from");
  await expect(from).toHaveAttribute("role", "combobox");
  await expect(from).toHaveAttribute("aria-expanded", "false");
  await from.fill("10074 gagnier");
  await expect(page.locator("#fromList [role=option]").first()).toBeVisible();
  await expect(from).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("ArrowDown");
  await expect(from).toHaveAttribute("aria-activedescendant", "fromOpt0");
  await expect(page.locator("#fromOpt0")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(from).toHaveValue(/Gagnier/);
  await expect(from).toHaveAttribute("aria-expanded", "false");
  expect(await from.getAttribute("aria-activedescendant")).toBeNull();
});

test("résultats : Tab jusqu'à une station, Entrée la montre sur la carte", async ({ page }) => {
  await mockNet(page); await open(page); await searchNear(page);
  const card = page.locator("#results .card").nth(2);
  await card.focus();
  await page.keyboard.press("Enter");
  await expect(card).toHaveClass(/sel/);
  await expect(card).toHaveAttribute("aria-current", "true");
  await expect(page.locator("#summary")).toHaveAttribute("aria-live", "polite");
  expect(await page.locator("section.results").getAttribute("aria-live")).toBeNull(); // la liste entière n'est plus relue
});

test("choisir le centre au clavier : la carte prend le focus, Entrée cherche ici, Échap annule", async ({ page }) => {
  await mockNet(page); await open(page);
  await page.click("label[for=modeNear]");
  await page.focus("#pickBtn"); await page.keyboard.press("Enter");
  await expect(page.locator("#pickBtn")).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => document.activeElement === mapFocusEl())).toBe(true);
  await expect(page.locator("#pickUi .kbdhint")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#pickUi")).toBeHidden();
  await expect(page.locator("#pickBtn")).toBeFocused(); // le focus revient au bouton
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter"); // sur la carte : chercher au centre
  await page.waitForSelector("#results li");
  await expect(page.locator("#from")).toHaveValue(/9e Avenue/);
});

test("dessiner une zone au clavier : flèches, Entrée ajoute le centre, Terminer", async ({ page }) => {
  await mockNet(page); await open(page);
  await page.click("label[for=modeNear]");
  await page.focus("#drawBtn"); await page.keyboard.press("Enter");
  await page.evaluate(() => mapA.flyTo(45.555, -73.62, 12)); await sleep(600);
  await expect(page.locator("#drawUi .drawcross")).toBeVisible();
  const seq = [[], ["ArrowRight", "ArrowRight", "ArrowRight"], ["ArrowDown", "ArrowDown", "ArrowDown"], ["ArrowLeft", "ArrowLeft", "ArrowLeft"]];
  for (const keys of seq) {
    for (const k of keys) { await page.keyboard.press(k); await sleep(120); }
    await sleep(400);
    await page.keyboard.press("Enter");
  }
  await expect(page.locator("#drawMsg")).toContainText("4 points");
  expect(await page.evaluate(() => new Set(drawPts.map(p => p.join())).size)).toBe(4); // la carte a bien bougé entre les coins
  await page.click("#drawDone"); await page.waitForSelector("#results li");
  await expect(page.locator("#sumTitle")).toContainText("dans ta zone");
});

test("carte Google : Entrée sur la carte cherche aussi au centre", async ({ page }) => {
  await mockNet(page); await open(page, { prefs: { gkey: "GOOD" } });
  await expect.poll(() => page.evaluate(() => mapA && mapA.kind)).toBe("google");
  await page.click("label[for=modeNear]");
  await page.focus("#pickBtn"); await page.keyboard.press("Enter");
  expect(await page.evaluate(() => $("map").contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Enter");
  await page.waitForSelector("#results li");
  await expect(page.locator("#pickUi")).toBeHidden();
});

test("changer d'onglet garde la recherche de chaque mode (sans recalculer le trajet)", async ({ page }) => {
  const calls = await mockNet(page); await open(page);
  await searchRoute(page); await detoursDone(page);
  const routeTitle = await text(page, "#sumTitle"), nRoutes = await page.locator("#routes > *").count();
  const routeCalls = calls.osrmRoute;
  await searchNear(page, "2175 maisonneuve est");
  const nearTitle = await text(page, "#sumTitle");
  await page.click("label[for=modeRoute]");
  await expect(page.locator("#results li").first()).toBeVisible();
  expect(await text(page, "#sumTitle")).toBe(routeTitle);
  await expect(page.locator("#routes > *")).toHaveCount(nRoutes);
  await expect(page.locator("#from")).toHaveValue(/gagnier/i);
  await expect(page.locator("#to")).toHaveValue(/maisonneuve/i);
  expect(calls.osrmRoute).toBe(routeCalls); // aucun nouvel itinéraire demandé
  await page.click("label[for=modeNear]");
  expect(await text(page, "#sumTitle")).toBe(nearTitle);
  await expect(page.locator("#from")).toHaveValue(/maisonneuve/i);
});

/* ---------- Version et nouveautés ---------- */
test("nouveautés : affichées au premier lancement, puis plus jamais pour la même version", async ({ page }) => {
  await mockNet(page); await open(page, { prefs: { seenVersion: undefined } });
  const news = page.locator("#news");
  await expect(news).toBeVisible();
  await expect(page.locator("#newsTitle")).toHaveText("Quoi de neuf");
  await expect(page.locator("#newsBody h3")).toHaveCount(1);
  await expect(page.locator("#newsBody li").first()).toBeVisible();
  await expect(page.locator("#newsOk")).toBeFocused();
  await page.keyboard.press("Escape"); // Échap ferme aussi
  await expect(news).toBeHidden();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("et_seenVersion"))).toBe(APP_VERSION);
  await page.reload(); await page.waitForTimeout(500);
  await expect(news).toBeHidden();
});

test("nouveautés : après une mise à jour, seulement les versions pas encore vues", async ({ page }) => {
  await mockNet(page);
  await open(page, { prefs: { seenVersion: "0.9" } }); // version inconnue → seulement la plus récente
  await expect(page.locator("#newsBody h3")).toHaveCount(1);
  await expect(page.locator("#newsBody h3")).toContainText(APP_VERSION);
  await page.click("#newsOk");
  await expect(page.locator("#news")).toBeHidden();
});

test("bouton de version : ouvre l'historique de toutes les versions, dans la langue choisie", async ({ page }) => {
  await mockNet(page); await open(page);
  await expect(page.locator("#news")).toBeHidden();
  await expect(page.locator("#verBtn")).toHaveText(`v${APP_VERSION}`);
  await page.click("#verBtn");
  await expect(page.locator("#newsTitle")).toHaveText("Historique des versions");
  expect(await page.locator("#newsBody h3").count()).toBe(await page.evaluate(() => CHANGELOG.length));
  await expect(page.locator("#newsAll")).toBeHidden();
  await page.click("#newsOk");
  await page.click("[data-lang-set=en]");
  await page.click("#verBtn");
  await expect(page.locator("#newsTitle")).toHaveText("Version history");
  await expect(page.locator("#newsBody .nsub").first()).toHaveText(await page.evaluate(() => CHANGELOG[0].en.title));
});

test("historique des versions : chaque entrée est complète, en ordre, et la première est la version courante", async ({ page }) => {
  await mockNet(page); await open(page);
  const log = await page.evaluate(() => CHANGELOG);
  expect(log[0].v).toBe(APP_VERSION);
  expect(new Set(log.map(c => c.v)).size).toBe(log.length);
  for (let i = 0; i < log.length; i++) {
    const c = log[i];
    expect(c.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const l of ["fr", "en"]) { expect(c[l].title.length).toBeGreaterThan(0); expect(c[l].items.length).toBeGreaterThan(0); }
    expect(c.fr.items.length).toBe(c.en.items.length);
    if (i) { expect(parseFloat(c.v)).toBeLessThan(parseFloat(log[i - 1].v)); expect(c.date <= log[i - 1].date).toBe(true); }
  }
});

/* ---------- Version 1.01 : reproductions de la revue de code du 2026-11-12 ---------- */
test.describe("revue 1.01", () => {
  test("« Ma position » est relue à chaque recherche, jamais envoyée au service d'adresses", async ({ page }) => {
    await page.context().grantPermissions(["geolocation"]);
    await page.context().setGeolocation({ latitude: 45.577, longitude: -73.642 });
    const calls = await mockNet(page);
    await open(page, { prefs: { from: "Ma position" } }); // après un rechargement : le champ dit « Ma position », mais la position est vide
    expect(await page.evaluate(() => here)).toBeNull();
    await page.click("label[for=modeNear]"); await page.click("#go"); await page.waitForSelector("#results li");
    expect(calls.photon).toBe(0);
    expect(await page.evaluate(() => [lastA.label, lastA.lat, lastA.lon])).toEqual(["@me", 45.577, -73.642]);
    await page.context().setGeolocation({ latitude: 45.52, longitude: -73.58 }); // on s'est déplacé
    await page.click("#go");
    await expect.poll(() => page.evaluate(() => lastA.lat)).toBe(45.52);
  });

  test("« Ma position » sans localisation disponible : message clair, pas de recherche sur le texte", async ({ page }) => {
    const calls = await mockNet(page);
    await open(page, { prefs: { from: "Ma position" } }); // permission non accordée
    await page.click("label[for=modeNear]"); await page.click("#go");
    await expect(page.locator("#status")).toContainText(/localisation/i);
    expect(calls.photon).toBe(0);
  });

  test("historique arrêté : la courbe s'arrête à la dernière mise à jour et le dit", async ({ page }) => {
    const now = Math.floor(Date.now() / 60000), t0 = now - 6 * 1440;
    const series = { t0, debut: t0, maj: new Date((now - 5 * 1440) * 60000).toISOString(), s: {} };
    await mockNet(page, { hist: route => json(route, series) });
    await open(page); await searchNear(page);
    await page.click("#hist summary");
    await expect(page.locator("#histNote")).toContainText("n'est plus mis à jour");
    await expect(page.locator("#histNote")).not.toContainText("en retard de 30 à 60 min");
  });

  test("historique à jour : la note habituelle reste affichée", async ({ page }) => {
    const now = Math.floor(Date.now() / 60000), t0 = now - 6 * 1440;
    const series = { t0, debut: t0, maj: new Date((now - 10) * 60000).toISOString(), s: {} };
    await mockNet(page, { hist: route => json(route, series) });
    await open(page); await searchNear(page);
    await page.click("#hist summary");
    await expect(page.locator("#histNote")).toContainText("en retard de 30 à 60 min");
  });

  test("clé Google corrigée après un refus : l'appli se recharge et envoie la nouvelle clé", async ({ page }) => {
    const keys = [];
    const calls = await mockNet(page, { google: (route, next) => { keys.push(new URL(route.request().url()).searchParams.get("key")); return next(); } });
    await open(page, { prefs: { gkey: "AUTHFAIL", ttkey: "" } });
    await sleep(800);
    await page.evaluate(() => { const el = $("gkey"); el.value = "GOOD"; el.dispatchEvent(new Event("input")); el.dispatchEvent(new Event("change")); });
    await expect.poll(() => keys, { timeout: 8000 }).toContain("GOOD");
    expect(calls.google).toBeGreaterThanOrEqual(2);
  });

  test("dessiner : toucher un bouton de la carte n'ajoute pas de coin", async ({ page }) => {
    await mockNet(page); await open(page);
    await page.click("label[for=modeNear]"); await page.click("#drawBtn");
    await page.click(".leaflet-control-zoom-in"); await page.click(".leaflet-control-zoom-out"); await sleep(200);
    expect(await page.evaluate(() => drawPts.length)).toBe(0);
  });

  test("une station illisible est ignorée, les autres s'affichent, et on le dit", async ({ page }) => {
    const feed = makeFeed();
    feed.features[3].properties.Name = 12345;      // nombre au lieu d'un texte
    feed.features[4].properties.Prices = [null];   // liste de prix abîmée
    await mockNet(page, { feed: route => json(route, feed) }); await open(page);
    expect(await page.evaluate(() => stations.length)).toBe(798);
    await searchNear(page);
    await expect(page.locator("#status")).toContainText("2 station(s) du fichier de la Régie ignorée(s)");
  });

  test("fichier de la Régie illisible : message en français, pas un message technique", async ({ page }) => {
    await mockNet(page, { feed: route => route.fulfill({ status: 200, contentType: "text/html", headers: H, body: "<html>Maintenance</html>" }) });
    await open(page, { wait: false });
    await page.click("label[for=modeNear]"); await page.fill("#from", "10074 j-j gagnier"); await page.click("#go");
    await expect(page.locator("#status")).toContainText("illisible");
    await expect(page.locator("#status")).not.toContainText("Unexpected");
  });

  test("date des prix invalide au premier chargement : avertissement clair", async ({ page }) => {
    await mockNet(page, { feed: route => json(route, makeFeed({ gen: "pas une date" })) }); await open(page);
    await searchNear(page);
    await expect(page.locator("#status")).toContainText("introuvable ou invalide");
  });

  test("durées : jamais « 1 h 60 » ni « 60 min »", async ({ page }) => {
    await mockNet(page); await open(page);
    expect(await page.evaluate(() => [fmtDur(119.7), fmtDur(59.6), fmtDur(61), fmtDur(5)])).toEqual(["2 h 00", "1 h 00", "1 h 01", "5 min"]);
  });

  test("inverser pendant le calcul annule la recherche : pas de résultats sous des champs inversés", async ({ page }) => {
    await mockNet(page, { osrmRoute: async (route, n, next) => { await sleep(1500); return next(); } }); await open(page);
    await page.click("label[for=modeRoute]"); await page.fill("#from", "10074 j-j gagnier"); await page.fill("#to", "2175 maisonneuve est");
    await page.click("#go"); await sleep(300); await page.click("#swap"); await sleep(2200);
    const s = await page.evaluate(() => ({ lastMode, busy: $("go").disabled }));
    expect(s).toEqual({ lastMode: null, busy: false });
  });

  test("suggestions d'adresse : la liste ne se rouvre pas après un choix rapide", async ({ page }) => {
    await mockNet(page); await open(page);
    await page.fill("#from", "gagnier"); await page.waitForSelector("#fromList li");
    await page.fill("#from", "gagnier "); // nouvelle recherche d'adresse programmée dans 250 ms…
    await page.keyboard.press("ArrowDown"); await page.keyboard.press("Enter"); // … mais on choisit tout de suite
    await sleep(900);
    await expect(page.locator("#fromList")).toBeHidden();
  });

  test("lancer une zone enregistrée quitte le mode « choisir le centre »", async ({ page }) => {
    await mockNet(page); await open(page);
    await page.click("label[for=modeNear]"); await page.click("#pickBtn");
    expect(await page.evaluate(() => picking)).toBe(true);
    await page.evaluate(() => runZone([[45.50, -73.62], [45.50, -73.54], [45.58, -73.58]]));
    expect(await page.evaluate(() => picking)).toBe(false);
    await expect(page.locator("#pickUi")).toBeHidden();
  });

  test("favori abîmé : l'appli démarre quand même", async ({ page }) => {
    await mockNet(page);
    const fav = [{ mode: "near", from: { label: 5, lat: 45.5, lon: -73.6 }, to: null, r: 5 }];
    await open(page, { prefs: { favs: JSON.stringify(fav) } });
    expect(await page.evaluate(() => stations.length)).toBeGreaterThan(500);
    await expect(page.locator("#favRow .fav")).toHaveCount(1);
  });
});

/* ---------- Version 1.1 : étapes sur le trajet ---------- */
test.describe("étapes", () => {
  const STOP = "45.5550, -73.6000"; // coordonnées : pas d'appel au service d'adresses
  const coordsOf = url => decodeURIComponent(url).split("/driving/")[1].split("?")[0].split(";");
  async function routeForm(page) {
    await page.click("label[for=modeRoute]");
    await page.fill("#from", "10074 j-j gagnier"); await page.fill("#to", "2175 maisonneuve est");
  }

  test("logique : position des étapes dans l'ordre, station insérée au bon endroit", async ({ page }) => {
    await mockNet(page); await open(page);
    const r = await page.evaluate(() => {
      // Aller-retour : l'étape 2 est sur le chemin du retour, pas sur l'aller qui passe au même endroit.
      const route = [[-73.6, 45.50], [-73.6, 45.60], [-73.6, 45.50]];
      const along = stopsAlong(route, [{ lat: 45.58, lon: -73.6 }, { lat: 45.52, lon: -73.6 }]);
      const a = { n: "A" }, b = { n: "B" }, s1 = { n: "1" }, s2 = { n: "2" };
      const order = x => withStation(a, [s1, s2], b, { n: "S", alongKm: x }, [5, 10]).map(p => p.n).join("");
      return { inOrder: along[1] > along[0], firstKm: Math.round(along[0]), order: [order(1), order(7), order(12)] };
    });
    expect(r.inOrder).toBe(true);
    expect(r.firstKm).toBe(9);
    expect(r.order).toEqual(["AS12B", "A1S2B", "A12SB"]);
  });

  test("une étape (OSRM) : trajet par l'étape, détours qui la gardent, lien Google Maps complet", async ({ page }) => {
    const routeUrls = [], travelUrls = [];
    await mockNet(page, {
      osrmRoute: (route, n, next) => { routeUrls.push(route.request().url()); return next(); },
      osrmTravel: (route, n, next) => { travelUrls.push(route.request().url()); return next(); },
    });
    await open(page); await routeForm(page);
    await page.click("#addStop");
    await expect(page.locator("#stop1")).toBeFocused();
    await page.fill("#stop1", STOP);
    await page.click("#go"); await page.waitForSelector("#results li"); await detoursDone(page);
    const pts = coordsOf(routeUrls.at(-1));
    expect(pts).toHaveLength(3);
    expect(pts[1]).toBe("-73.6,45.555");
    expect(routeUrls.at(-1)).toContain("alternatives=false");
    await expect(page.locator("#sumMeta")).toContainText("1 étape");
    expect(await page.locator("#map .endpoint.s").count()).toBe(1);
    // Chaque détour passe par le départ, l'étape, la station et la destination.
    expect(travelUrls.length).toBeGreaterThan(0);
    for (const u of travelUrls) { const p = coordsOf(u); expect(p).toHaveLength(4); expect(p).toContain("-73.6,45.555"); }
    const href = await page.locator("#results li").first().locator("a.gm").getAttribute("href");
    const wp = decodeURIComponent(new URL(href).searchParams.get("waypoints")).split("|");
    expect(wp).toHaveLength(2);
    expect(wp).toContain("45.555,-73.6");
  });

  test("Google : l'étape est envoyée, sans trajets alternatifs (refusés par Google avec des étapes)", async ({ page }) => {
    await mockNet(page); await open(page, { prefs: { gkey: "GOOD" } });
    await routeForm(page);
    await page.click("#addStop"); await page.fill("#stop1", STOP);
    await page.click("#go"); await page.waitForSelector("#results li");
    const main = await page.evaluate(() => window.__gcalls.filter(c => c[0] === "computeRoutes" && c[5].includes("path")));
    expect(main.at(-1).slice(3, 5)).toEqual([1, false]);
    expect(await page.evaluate(() => lastRoute.provider)).toBe("google");
    await expect(page.locator("#status")).not.toContainText("Google");
  });

  test("TomTom : l'étape est dans le chemin demandé, sans demande d'alternatives", async ({ page }) => {
    const urls = [];
    const ttRoute = { routes: [{ summary: { lengthInMeters: 9000, travelTimeInSeconds: 900, trafficDelayInSeconds: 0 },
      legs: [{ points: [{ latitude: 45.577, longitude: -73.642 }, { latitude: 45.555, longitude: -73.6 }] }, { points: [{ latitude: 45.555, longitude: -73.6 }, { latitude: 45.5263, longitude: -73.5516 }] }],
      guidance: { instructions: [] } }] };
    await mockNet(page, { other: (route, u) => {
      if (!u.includes("api.tomtom.com")) return route.abort();
      urls.push(u); return json(route, ttRoute);
    } });
    await open(page, { prefs: { ttkey: "TT" } });
    await routeForm(page);
    await page.click("#addStop"); await page.fill("#stop1", STOP);
    await page.click("#go"); await page.waitForSelector("#results li");
    const main = urls.find(u => !u.includes("summaryOnly"));
    expect(main.split("calculateRoute/")[1].split("/json")[0].split(":")).toHaveLength(3);
    expect(main).not.toContain("maxAlternatives");
  });

  test("2 étapes au maximum ; retirer la première fait remonter la deuxième", async ({ page }) => {
    await mockNet(page); await open(page);
    await page.click("label[for=modeRoute]");
    await page.click("#addStop"); await page.fill("#stop1", "45.5500, -73.6000");
    await page.click("#addStop"); await page.fill("#stop2", "45.5400, -73.5800");
    await expect(page.locator("#addStop")).toBeHidden();
    await page.click("#stop1X");
    await expect(page.locator("#stop1")).toHaveValue("45.5400, -73.5800");
    await expect(page.locator("#stop2Row")).toBeHidden();
    await expect(page.locator("#addStop")).toBeVisible();
    await expect(page.locator("#stop1")).toBeFocused();
    await expect(page.locator("#stop1X")).toHaveAttribute("aria-label", "Retirer l'étape 1");
  });

  test("inverser : départ et destination échangés, étapes dans l'ordre inverse", async ({ page }) => {
    await mockNet(page); await open(page);
    await page.click("label[for=modeRoute]");
    await page.fill("#from", "X"); await page.fill("#to", "Y");
    await page.click("#addStop"); await page.fill("#stop1", "S1");
    await page.click("#addStop"); await page.fill("#stop2", "S2");
    await page.click("#swap");
    const v = await page.evaluate(() => ["from", "stop1", "stop2", "to"].map(id => $(id).value));
    expect(v).toEqual(["Y", "S2", "S1", "X"]);
  });

  test("une étape laissée vide est ignorée", async ({ page }) => {
    const routeUrls = [];
    await mockNet(page, { osrmRoute: (route, n, next) => { routeUrls.push(route.request().url()); return next(); } });
    await open(page); await routeForm(page);
    await page.click("#addStop");
    await page.click("#go"); await page.waitForSelector("#results li");
    expect(coordsOf(routeUrls.at(-1))).toHaveLength(2);
    await expect(page.locator("#sumMeta")).not.toContainText("étape");
  });

  test("favori avec étape : enregistré, nommé avec l'étape, relancé avec elle", async ({ page }) => {
    await mockNet(page); await open(page); await routeForm(page);
    await page.click("#addStop"); await page.fill("#stop1", STOP);
    await page.click("#go"); await page.waitForSelector("#results li");
    await page.click("#favBtn");
    await expect(page.locator(".fav-go").first()).toHaveText(/→.*→/);
    await page.click("#stop1X");
    await page.click(".fav-go");
    await expect(page.locator("#stop1Row")).toBeVisible();
    await expect.poll(() => page.evaluate(() => lastStops.length)).toBe(1);
    await expect(page.locator("#favBtn")).toHaveClass(/on/); // même trajet que le favori
  });

  test("étapes gardées après un rechargement, et cachées en mode « Près de moi »", async ({ page }) => {
    await mockNet(page); await open(page); await routeForm(page);
    await page.click("#addStop"); await page.fill("#stop1", STOP);
    await page.click("#go"); await page.waitForSelector("#results li");
    await page.reload(); await page.waitForFunction(() => stations && stations.length > 500);
    await expect(page.locator("#stop1")).toHaveValue(STOP);
    await page.click("label[for=modeNear]");
    await expect(page.locator("#stop1Row")).toBeHidden();
    await expect(page.locator("#addStop")).toBeHidden();
  });

  test("changer d'onglet puis revenir : les étapes de la recherche reviennent", async ({ page }) => {
    await mockNet(page); await open(page); await routeForm(page);
    await page.click("#addStop"); await page.fill("#stop1", STOP);
    await page.click("#go"); await page.waitForSelector("#results li");
    await page.click("label[for=modeNear]");
    await page.click("label[for=modeRoute]");
    await expect(page.locator("#stop1")).toHaveValue(STOP);
    await expect(page.locator("#sumMeta")).toContainText("1 étape");
  });

  test("ajouter une étape pendant le calcul annule la recherche en cours", async ({ page }) => {
    await mockNet(page, { osrmRoute: async (route, n, next) => { await sleep(1500); return next(); } }); await open(page);
    await routeForm(page);
    await page.click("#go"); await sleep(300); await page.click("#addStop"); await sleep(2000);
    expect(await page.evaluate(() => ({ lastMode, busy: $("go").disabled }))).toEqual({ lastMode: null, busy: false });
  });
});

/* ---------- Version 1.11 : ligne de médiane du graphique ---------- */
test("graphique : ligne de médiane pondérée par la durée de chaque prix", async ({ page }) => {
  const now = Math.floor(Date.now() / 60000), t0 = now - 8 * 1440;
  const series = { t0, debut: t0, maj: new Date(now * 60000).toISOString(), s: {} };
  await mockNet(page, { hist: route => json(route, series) });
  await open(page); await searchNear(page);
  const key = await page.evaluate(() => stationKey(lastTop[0]));
  // 160,0 ¢ pendant 6 des 7 derniers jours, puis 170,0 ¢ le dernier jour : la médiane est 160, pas 165.
  series.s[key] = [0, 1600, 7 * 1440, 1700];
  await page.click("#results li >> nth=0");
  await page.click("#hist summary");
  const line = page.locator("#histChart line.hist-med");
  await expect(line).toHaveCount(1);
  expect(+(await line.getAttribute("data-v"))).toBe(160);
  await expect(page.locator("#histChart .hist-medtx")).toHaveText("160,0");
  await expect(page.locator('#histChips .hchip[data-k="med"]')).toHaveAttribute("aria-pressed", "true");
  // Le prix est écrit hors de la zone de la courbe (à droite de la fin de la ligne).
  const [lineEnd, textX] = await page.evaluate(() => [+document.querySelector("#histChart line.hist-med").getAttribute("x2"), +document.querySelector("#histChart .hist-medtx").getAttribute("x")]);
  expect(textX).toBeGreaterThan(lineEnd);
});

test("médiane pondérée : calcul", async ({ page }) => {
  await mockNet(page); await open(page);
  const r = await page.evaluate(() => [
    timeMedian([[0, 160], [6, 170]], 7),          // 160 pendant 6, 170 pendant 1
    timeMedian([[0, 170], [1, 160], [2, 175]], 10), // 175 pendant 8
    timeMedian([[0, null], [5, 150]], 6),         // les trous ne comptent pas
    timeMedian([[3, 150]], 3),                    // aucune durée : pas de ligne
  ]);
  expect(r).toEqual([160, 175, 150, null]);
});

test("la station n° 1 n'a pas l'air sélectionnée tant qu'on ne l'a pas choisie", async ({ page }) => {
  await mockNet(page); await open(page); await searchNear(page);
  const border = i => page.evaluate(k => getComputedStyle(document.querySelectorAll("#results .card")[k]).borderColor, i);
  expect(await border(0)).toBe(await border(1)); // même bordure qu'une station ordinaire
  await page.click("#results li >> nth=1");
  expect(await border(1)).not.toBe(await border(0)); // seule la station choisie est encadrée
  await page.click("#results li >> nth=0");
  expect(await border(0)).not.toBe(await border(1));
});

/* ---------- Version 1.12 : vue 24 h et désélection ---------- */
test("graphique : vue 24 h, graduée en heures, médiane « 24 h »", async ({ page }) => {
  const now = Math.floor(Date.now() / 60000), t0 = now - 8 * 1440;
  const series = { t0, debut: t0, maj: new Date(now * 60000).toISOString(), s: {} };
  await mockNet(page, { hist: route => json(route, series) });
  await open(page); await searchNear(page);
  const key = await page.evaluate(() => stationKey(lastTop[0]));
  series.s[key] = [0, 1600, 7 * 1440 + 600, 1700, 7 * 1440 + 1200, 1650];
  await page.click("#results li >> nth=0"); await page.click("#hist summary");
  await page.waitForSelector("#histChart line.hist-med", { state: "attached" });
  const hourLabels = () => page.evaluate(() => [...document.querySelectorAll("#histChart text.ax")].filter(x => /^\d{1,2} h$/.test(x.textContent)).length);
  expect(await hourLabels()).toBe(0); // 7 jours : graduations en jours
  await page.click('.hist-range button[data-days="1"]');
  await expect(page.locator('.hist-range button[data-days="1"]')).toHaveAttribute("aria-pressed", "true");
  await expect.poll(hourLabels).toBeGreaterThan(2);
  expect(await page.locator("#histChart svg").getAttribute("aria-label")).toContain("médiane 24 h");
});

test("désélection : un clic dans une zone vide ou Échap retire la sélection, pas un clic sur le graphique", async ({ page }) => {
  await mockNet(page); await open(page); await searchNear(page);
  const state = () => page.evaluate(() => ({ card: document.querySelectorAll("#results .card.sel").length, pin: document.querySelectorAll("#map .sel").length, hist: histKey }));
  await page.click("#results li >> nth=1");
  expect(await state()).toMatchObject({ card: 1, pin: 1 });
  expect((await state()).hist).not.toBeNull();
  await page.click("#hist summary"); await page.click("#histChart"); // regarder le graphique ne désélectionne pas
  expect((await state()).card).toBe(1);
  await page.click("#sumMeta"); // zone vide (texte du résumé)
  expect(await state()).toEqual({ card: 0, pin: 0, hist: null });
  await expect(page.locator("#histWho")).toContainText("médiane de la zone");
  // Clavier : Échap sur la carte sélectionnée.
  await page.click("#results li >> nth=2");
  expect((await state()).card).toBe(1);
  await page.keyboard.press("Escape");
  expect(await state()).toEqual({ card: 0, pin: 0, hist: null });
});

test("désélection : une ligne ouverte des autres stations se referme aussi", async ({ page }) => {
  await mockNet(page); await open(page); await searchNear(page);
  await page.click("#restToggle");
  await page.click("#restList li >> nth=0 >> button");
  await expect(page.locator("#restList li.open")).toHaveCount(1);
  await page.click("#sumMeta");
  await expect(page.locator("#restList li.open")).toHaveCount(0);
  expect(await page.evaluate(() => histKey)).toBeNull();
});

/* ---------- Version 1.13 : boutons des lignes de repère ---------- */
test("graphique : boutons médiane, moyenne, bas, haut et tendance ; choix gardé ; tendance absente en 24 h", async ({ page }) => {
  const now = Math.floor(Date.now() / 60000), t0 = now - 8 * 1440;
  const series = { t0, debut: t0, maj: new Date(now * 60000).toISOString(), s: {} };
  await mockNet(page, { hist: route => json(route, series) });
  await open(page); await searchNear(page);
  const key = await page.evaluate(() => stationKey(lastTop[0]));
  // 7 derniers jours : 160,0 ¢ pendant 6 jours, puis 170,0 ¢ le dernier jour (et le prix en direct au bout).
  series.s[key] = [0, 1600, 7 * 1440, 1700];
  await page.click("#results li >> nth=0"); await page.click("#hist summary");
  await page.waitForSelector("#histChart line.hist-med", { state: "attached" });
  const chip = k => page.locator(`#histChips .hchip[data-k="${k}"]`);
  const lines = () => page.evaluate(() => [...document.querySelectorAll("#histChart line.hl")].map(l => l.dataset.k).sort());
  expect(await lines()).toEqual(["med"]); // médiane seule par défaut
  for (const k of ["avg", "low", "high", "trend"]) { await chip(k).click(); await expect(chip(k)).toHaveAttribute("aria-pressed", "true"); }
  await expect(chip("trend")).toBeFocused(); // le focus reste sur le bouton
  expect(await lines()).toEqual(["avg", "high", "low", "med", "trend"]);
  const live = await page.evaluate(() => lastTop[0].eff);
  const v = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll("#histChart line.hl")].map(l => [l.dataset.k, +l.dataset.v])));
  expect(v.med).toBe(160);
  expect(v.avg).toBeCloseTo((160 * 6 + 170) / 7, 1); // pondérée par la durée
  expect(v.low).toBe(Math.min(160, live));
  expect(v.high).toBe(Math.max(170, live));
  expect(v.trend).toBeGreaterThan(0); // le prix monte sur la période
  await expect(chip("trend")).toContainText("¢/j");
  // Les étiquettes de droite ne se chevauchent pas.
  const ys = await page.evaluate(() => [...document.querySelectorAll("#histChart text.hl-tx")].map(x => +x.getAttribute("y")).sort((a, b) => a - b));
  for (let i = 1; i < ys.length; i++) expect(ys[i] - ys[i - 1]).toBeGreaterThanOrEqual(11.9);
  // Retirer la médiane, puis vérifier que le choix est gardé après un rechargement.
  await chip("med").click();
  expect(await lines()).toEqual(["avg", "high", "low", "trend"]);
  expect(JSON.parse(await page.evaluate(() => localStorage.getItem("et_histLines"))).sort()).toEqual(["avg", "high", "low", "trend"]);
  // 24 h : pas de bouton ni de ligne de tendance.
  await page.click('.hist-range button[data-days="1"]');
  await expect(chip("trend")).toHaveCount(0);
  expect(await lines()).not.toContain("trend");
});

/* ---------- GPS : replis quand la position précise ne répond pas (régression de 1.01) ---------- */
// Géolocalisation simulée : chaque appel reçoit la réponse suivante de la liste (position, ou code d'erreur 1 refus / 2 indisponible / 3 délai).
async function fakeGeo(page, answers) {
  await page.addInitScript(list => {
    const calls = (window.__geoCalls = []);
    Object.defineProperty(navigator, "geolocation", { configurable: true, value: { getCurrentPosition(ok, no, o) {
      const a = list[Math.min(calls.length, list.length - 1)]; calls.push(o);
      setTimeout(() => typeof a === "number" ? no({ code: a, message: "simulé" }) : ok({ coords: { latitude: a[0], longitude: a[1], accuracy: a[2] ?? 30 } }), 20);
    } } });
  }, answers);
}
test("GPS précis muet : la position approximative prend le relais", async ({ page }) => {
  await fakeGeo(page, [3, [45.53, -73.61]]); // délai dépassé en haute précision, puis position réseau
  await mockNet(page); await open(page, { prefs: { from: "Ma position" } });
  await page.click("label[for=modeNear]"); await page.click("#go"); await page.waitForSelector("#results li");
  expect(await page.evaluate(() => [lastA.label, lastA.lat, lastA.lon])).toEqual(["@me", 45.53, -73.61]);
  expect(await page.evaluate(() => window.__geoCalls.map(o => o.enableHighAccuracy))).toEqual([true, false]);
});
test("bouton de localisation, puis plus aucun signal : la position obtenue juste avant sert", async ({ page }) => {
  await fakeGeo(page, [[45.54, -73.62], 2]); // le bouton obtient une position, ensuite plus rien
  await mockNet(page); await open(page);
  await page.click("label[for=modeNear]"); await page.click("#locate");
  await expect(page.locator("#from")).toHaveValue("Ma position");
  await page.waitForSelector("#results li"); // le bouton lance la recherche lui-même
  expect(await page.evaluate(() => [lastA.lat, lastA.lon])).toEqual([45.54, -73.62]);
  await page.click("#go"); // nouvelle recherche, plus de signal : la position d'il y a quelques secondes sert
  await expect.poll(() => page.evaluate(() => window.__geoCalls.length)).toBe(3);
  await page.waitForFunction(() => !document.getElementById("go").disabled);
  expect(await page.evaluate(() => [lastA.lat, lastA.lon])).toEqual([45.54, -73.62]);
});
test("localisation bloquée : message qui dit où l'autoriser, sans deuxième demande", async ({ page }) => {
  await fakeGeo(page, [1]);
  await mockNet(page); await open(page);
  await page.click("#locate");
  await expect(page.locator("#status")).toContainText("bloquée");
  expect(await page.evaluate(() => window.__geoCalls.length)).toBe(1);
});
test("aucun signal et aucune position connue : message clair", async ({ page }) => {
  await fakeGeo(page, [2]);
  await mockNet(page); await open(page, { prefs: { from: "Ma position" } });
  await page.click("label[for=modeNear]"); await page.click("#go");
  await expect(page.locator("#status")).toContainText("Position introuvable");
});

test("bouton de localisation : jamais de position en cache (la maison d'il y a 5 min), recherche lancée, carte recentrée", async ({ page }) => {
  await fakeGeo(page, [[45.55, -73.65]]);
  await mockNet(page); await open(page);
  await page.click("label[for=modeNear]"); await page.click("#locate");
  await page.waitForSelector("#results li");
  expect(await page.evaluate(() => [lastA.label, lastA.lat, lastA.lon])).toEqual(["@me", 45.55, -73.65]);
  expect(await page.evaluate(() => window.__geoCalls.map(o => o.maximumAge))).toEqual([0]); // une seule demande, fraîche
});
test("position approximative (± 3 km) : avertissement qui dit quel réglage activer", async ({ page }) => {
  await fakeGeo(page, [[45.55, -73.65, 3200]]);
  await mockNet(page); await open(page);
  await page.click("label[for=modeNear]"); await page.click("#locate");
  await page.waitForSelector("#results li");
  await expect(page.locator("#status")).toContainText("Position approximative");
  await expect(page.locator("#status")).toContainText("3,2 km");
});
test("trajet : le bouton remplit le départ et donne la précision, sans lancer de recherche", async ({ page }) => {
  await fakeGeo(page, [[45.55, -73.65, 25]]);
  await mockNet(page); await open(page);
  await page.click("label[for=modeRoute]"); await page.click("#locate");
  await expect(page.locator("#status")).toContainText("± 30 m"); // fmtDist arrondit à la dizaine (25 → 30 m)
  await expect(page.locator("#from")).toHaveValue("Ma position");
  expect(await page.evaluate(() => lastMode)).toBeNull();
});
