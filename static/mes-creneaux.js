// « Créneaux choisis » : créneaux choisis par la structure de l'utilisateur.
// Tout membre : s'inscrire / se désinscrire sur un créneau à venir, dans les
// délais fixés par la structure (le serveur fait foi).
// Administration de la structure : en plus, changer le type, retirer un
// créneau (qui redevient disponible dans la recherche), ajouter et modifier des créneaux personnalisés (port, jour,
// heure de RDV et intitulé saisis, en dehors des étales de la recherche).
// Administration ou profil « Inscriptions » : inscrire d'autres membres et
// retirer leur inscription, délais non compris.
//
// Deux affichages, mémorisés dans le navigateur :
//  - Calendrier : grille du mois + fiches des créneaux du jour sélectionné ;
//  - Liste : tableau sur grand écran, fiches groupées par jour sur mobile.
// Chaque créneau affiché porte data-id : un seul affichage est rendu à la fois.

const esc = Session.esc;
const $ = id => document.getElementById(id);

const gateEl = $("gate");
const picksEl = $("picks");
const statusEl = $("status");
const typeFilter = $("type-filter");
const showPast = $("show-past");
const onlyMine = $("only-mine");
const emptyEl = $("picks-empty");
const exportBtn = $("export-xlsx");
const addCustomBtn = $("add-custom");

const calEl = $("cal-view");
const calTitle = $("cal-title");
const calCount = $("cal-count");
const calGrid = $("cal-grid");
const dayPanel = $("day-panel");

const listEl = $("list-view");
const tableWrap = $("table-wrap");
const bodyEl = $("picks-body");
const listCardsEl = $("list-cards");

const narrow = window.matchMedia("(max-width: 700px)");
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

let diveSites = [];   // sites de plongée de la structure (choix du site d'un créneau)
let types = [];       // types actifs, ordre de l'administration
let picks = [];       // triés par date puis heure de RDV
let ports = null;     // ports proposés dans le formulaire des créneaux personnalisés (chargés à la demande)
let members = null;   // membres de la structure, pour inscrire quelqu'un (chargés à la demande)
let unavailabilities = [];   // plages d'indisponibilité en cours et à venir : aucun créneau n'y est possible

const canPick = () => !!Session.user?.can.pick;
const canRegisterOthers = () => !!Session.user?.can.manage_registrations;

// ---- Dates (chaînes ISO AAAA-MM-JJ, midi local pour éviter les pièges de l'heure d'été) ----

const asDate = iso => new Date(iso + "T12:00:00");
const toISO = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const addDays = (iso, n) => { const d = asDate(iso); d.setDate(d.getDate() + n); return toISO(d); };
const nextDay = iso => addDays(iso, 1);
const monthOf = iso => iso.slice(0, 7) + "-01";
const addMonths = (monthIso, n) => { const d = asDate(monthIso); d.setMonth(d.getMonth() + n); return toISO(d); };
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);

const fmtDay = new Intl.DateTimeFormat("fr-FR", { weekday: "short", day: "2-digit", month: "2-digit", year: "numeric" });
const fmtLong = new Intl.DateTimeFormat("fr-FR", { weekday: "long", day: "numeric", month: "long" });
const fmtLongYear = new Intl.DateTimeFormat("fr-FR", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
const fmtMonth = new Intl.DateTimeFormat("fr-FR", { month: "long", year: "numeric" });
const formatDay = iso => fmtDay.format(asDate(iso));
const formatLong = iso => fmtLong.format(asDate(iso));

const fmtHeight = v => (v != null ? v.toFixed(2).replace(".", ",") : "–");
const fmtCoef = c => (c != null ? Math.round(c) : "–");
const coefClass = c => (c == null ? "" : c >= 90 ? "ve" : c <= 50 ? "me" : "");
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;

// Aujourd'hui en heure de Paris (les dates stockées sont locales au port)
const todayISO = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Paris" }).format(new Date());

// ---- Affichage choisi (préférence locale au navigateur) ----

const VIEW_KEY = "maree.creneaux.affichage";
let view = (() => {
  try { return localStorage.getItem(VIEW_KEY) === "list" ? "list" : "cal"; } catch { return "cal"; }
})();
let month = null;        // premier jour du mois affiché dans le calendrier
let selectedDay = null;  // jour dont les créneaux sont détaillés sous le calendrier

// ---- Morceaux communs aux trois rendus ----

function typeCell(p) {
  return typeSelect(p) + levelBadge(p);
}

function typeSelect(p) {
  if (!canPick()) return `<span class="type-pill" style="--type-color:${esc(p.type.color)}">${esc(p.type.label)}</span>`;
  // un type désactivé reste affiché sur les choix existants, sans pouvoir être rechoisi
  const options = types.map(t =>
    `<option value="${t.id}"${t.id === p.type.id ? " selected" : ""}>${esc(t.label)}</option>`);
  if (!types.some(t => t.id === p.type.id)) {
    options.unshift(`<option value="${p.type.id}" selected disabled>${esc(p.type.label)} (désactivé)</option>`);
  }
  return `<select data-act="type" style="--type-color:${esc(p.type.color)}" aria-label="Type du créneau">${options.join("")}</select>`;
}

// Places : « 3/8 » (confirmés / places), « 8/8 complet », et le nombre d'inscrits en file d'attente
function placesLabel(p) {
  if (p.max_registrations == null) return `${p.confirmed_count}`;
  return `${p.confirmed_count}/${p.max_registrations}`;
}

// Niveau minimal du créneau, comparé à la fiche plongeur du compte
const levelOk = p => !p.min_level || (Session.user?.diver?.rank ?? -1) >= p.min_level.rank;
const levelBadge = p => (p.min_level ? `<span class="level-badge" title="Niveau minimal pour s'inscrire">${esc(p.min_level.label.split(" (")[0])} min.</span>` : "");
let diverLevels = {};
const typeLevel = p => types.find(t => t.id === p.type.id)?.min_level || null;

// ---- Paiement HelloAsso (proposé seulement si la structure l'a réglé : Session.user.payments) ----
const eur = cents => `${(cents / 100).toFixed(2).replace(".", ",")} €`;
// ce que paie ce membre pour ce créneau : 0 si gratuit (encadrants, quand le type le prévoit)
const myPrice = p => (p.price && !(p.price.free_for_instructors && Session.user?.diver?.instructor_level) ? p.price.cents : 0);
function payCell(p) {
  const cfg = Session.user?.payments;
  if (!cfg?.slots || !p.price || p.past || p.cancelled || !p.registered || p.my_status === "waiting") return "";
  if (p.my_pay_status === "paid") return `<span class="pay-tag paid" title="Paiement reçu, merci">✓ Payé</span>`;
  const price = myPrice(p);
  if (!price) return `<span class="pay-tag free" title="Cette sortie est gratuite pour vous">Gratuit</span>`;
  return `<button type="button" class="btn-secondary btn-small" data-act="pay"
    title="Paiement facultatif, sécurisé par HelloAsso : votre inscription ne dépend pas du paiement">Payer ${eur(price)}</button>${
    p.my_pay_status === "pending" ? ` <span class="muted" title="Un paiement a été commencé : s'il a abouti, il apparaîtra ici dans quelques instants">paiement en cours…</span>` : ""}`;
}
// l'administration voit qui a payé (€ : reçu)
const paidMark = r => (r.pay_status === "paid" ? ` <span class="pay-tag paid" title="A payé sa sortie">€</span>` : "");

function registrationsCell(p) {
  const open = popFor === p.id;
  const waiting = p.waiting_count
    ? ` <span class="reg-wait-count" title="En file d'attente">+${p.waiting_count}</span>` : "";
  const count = `<button type="button" class="reg-count${p.registered ? " reg-me" : ""}${p.full ? " reg-full" : ""}" data-act="show-regs"
    aria-haspopup="true" aria-expanded="${open}" aria-controls="regs-pop"
    title="${p.full ? "Complet. " : ""}Voir les inscrits">${placesLabel(p)}${waiting}<span class="visually-hidden"> inscrit(s)${p.full ? ", complet" : ""}${p.waiting_count ? `, ${p.waiting_count} en file d'attente` : ""}</span></button>`;
  const mine = p.my_status === "waiting"
    ? `<span class="reg-status reg-status-wait" title="Vous serez inscrit automatiquement si une place se libère, et prévenu par e-mail">En file d'attente (n° ${p.my_position})</span>`
    : "";
  const button = p.past
    ? ""
    : p.cancelled && !p.registered
      ? `<span class="reg-locked" title="Ce créneau est annulé : plus d'inscription">🚫 Annulé</span>`
    : !p.registered
      ? !levelOk(p)
        ? `<span class="reg-locked" title="Ce créneau demande le niveau ${esc(p.min_level.label)} au moins (votre fiche plongeur). Un encadrant peut vous inscrire.">🔒 ${esc(p.min_level.label)} requis</span>`
        : p.can_register
        ? `<button type="button" class="btn-primary btn-small" data-act="register"
             title="${p.full ? "Créneau complet : vous serez placé en file d'attente. " : ""}Inscription possible jusqu'au ${formatDay(p.register_until)} inclus">${p.full ? "Rejoindre la file d'attente" : "S'inscrire"}</button>`
        : `<span class="reg-locked" title="Inscriptions closes depuis le ${formatDay(nextDay(p.register_until))} : contactez un administrateur de la structure">🔒 Inscriptions closes</span>`
      : p.can_unregister
        ? `<button type="button" class="btn-quiet btn-small" data-act="unregister"
             title="Possible jusqu'au ${formatDay(p.unregister_until)} inclus">${p.my_status === "waiting" ? "Quitter la file" : "Se désinscrire"}</button>`
        : `<span class="reg-locked" title="Désinscription close depuis le ${formatDay(nextDay(p.unregister_until))} : contactez un administrateur de la structure">🔒 Désinscription close</span>`;
  const others = !p.past && !p.cancelled && canRegisterOthers()
    ? `<button type="button" class="btn-quiet btn-small" data-act="register-others" title="Inscrire d'autres membres de la structure">+ Inscrire…</button>`
    : "";
  const places = !p.past && !p.cancelled && canPick()
    ? `<button type="button" class="btn-quiet btn-small" data-act="capacity" title="Nombre de places et niveau minimal de ce créneau">Places…</button>`
    : "";
  const marked = p.registrations.filter(r => r.attendance).length;
  const presence = p.attendance_open && !p.cancelled && canRegisterOthers() && p.registrations.length
    ? `<button type="button" class="btn-quiet btn-small" data-act="attendance" title="Feuille de présence : qui est venu">Présences${marked ? ` (${marked}/${p.registrations.length})` : "…"}</button>`
    : "";
  const note = p.registered && !p.past && !p.cancelled
    ? `<button type="button" class="btn-quiet btn-small" data-act="my-note" title="Commentaire et covoiturage">Mon inscription…</button>` : "";
  const car = p.carpool && (p.carpool.seats || p.carpool.needs)
    ? `<span class="carpool-chip" title="Covoiturage : places proposées par les inscrits, et inscrits qui cherchent une place">🚗 ${p.carpool.seats} place(s)${p.carpool.needs ? ` · ${p.carpool.needs} cherche(nt)` : ""}</span>` : "";
  return `<div class="regs">${count}${mine}${button}${payCell(p)}${note}${others}${places}${presence}${car}</div>`;
}

// Délai étale → RDV fixé par la structure (2 h par défaut) ; RDV au pas de 5 min.
// Créneau personnalisé : heure saisie telle quelle.
function rdvTitle(p) {
  if (p?.custom) return "Heure de rendez-vous (créneau personnalisé)";
  if (p?.water) return "Heure de rendez-vous (début de la plage de hauteur d'eau, arrondi aux 5 min inférieures)";
  const offset = Session.user?.structure?.rdv_offset_minutes ?? 120;
  const h = Math.floor(offset / 60), m = offset % 60;
  const delay = m ? `${h} h ${String(m).padStart(2, "0")}` : `${h} h`;
  return `Heure de rendez-vous (étale − ${delay}, arrondie aux 5 min inférieures)`;
}

const veilleMark = p => (p.rdv.date !== p.date ? `<span class="veille" title="RDV la veille">J-1</span> ` : "");
const pickedBy = p => (p.picked_by ? esc(p.picked_by) : `<span class="muted">compte supprimé</span>`);
// Ajouter ce créneau au calendrier du téléphone ou de l'ordinateur (fichier .ics d'un seul créneau)
const agendaLink = p => `<a class="btn-quiet btn-small slot-agenda" href="/api/selections/${p.id}.ics" download
  title="Ajouter ce créneau à mon agenda (calendrier du téléphone ou de l'ordinateur)">${Session.icon("calendar", 15)}<span>Agenda</span></a>`;
// Courants : la structure a au moins un site de plongée dont le courant est connu (atlas du SHOM) ; pas pour un séjour
let hasCurrentSites = false;
const currentsButton = p => (!p.end_date && hasCurrentSites
  ? `<button type="button" class="btn-quiet btn-small slot-currents" data-act="currents"
      title="Courant de marée aux sites de plongée de la structure, autour du créneau">${Session.icon("wave", 15)}<span>Courants</span></button>`
  : "");
// Annuler (motif obligatoire : le créneau reste visible, marqué annulé) / Rétablir : créneaux à venir
const cancelButton = p => (!canPick() || p.past ? ""
  : p.cancelled
    ? `<button type="button" class="btn-quiet btn-small" data-act="reinstate" title="Remettre ce créneau en place : ses inscriptions sont conservées">Rétablir</button>`
    : `<button type="button" class="btn-secondary btn-small" data-act="cancel" title="Annuler ce créneau (motif à choisir) : il reste affiché, marqué annulé, et les inscrits sont prévenus">Annuler</button>`);
// Mention d'un créneau annulé : motif et précision
const cancelledLine = p => (p.cancelled
  ? `<span class="slot-cancelled" title="Créneau annulé le ${esc(formatDay(p.cancelled.at.slice(0, 10)))}">🚫 Annulé${p.cancelled.reason ? ` : ${esc(p.cancelled.reason)}` : ""}${p.cancelled.note ? ` (${esc(p.cancelled.note)})` : ""}</span>`
  : "");
const removeButton = () => (canPick() ? `<button type="button" class="btn-danger btn-small" data-act="remove">Retirer</button>` : "");
// Modifier : créneau personnalisé (lieu, jour, heure, intitulé) ; créneau d'étale : son intitulé seulement
const editButton = p => (canPick() && !p.cancelled ? `<button type="button" class="btn-quiet btn-small" data-act="edit"${p.custom ? "" : ` title="Intitulé : distingue les créneaux choisis sur la même étale"`}>Modifier</button>` : "");
// Dupliquer : créneau personnalisé seulement (un créneau d'étale suit la marée de son jour)
const duplicateButton = p => (canPick() && p.custom ? `<button type="button" class="btn-quiet btn-small" data-act="duplicate" title="Copier ce créneau à un autre jour">Dupliquer…</button>` : "");
// Météo marine indicative (Open-Meteo) des créneaux des 7 prochains jours, chargée après les créneaux
let weatherBySel = {};
let weatherAttribution = "";
const fmt1 = n => String(Math.round(n * 10) / 10).replace(".", ",");
function weatherLine(p) {
  const w = weatherBySel[p.id];
  if (!w) return "";
  const wave = w.wave != null ? ` · 🌊 ${fmt1(w.wave)} m${w.period ? ` (${Math.round(w.period)} s)` : ""}` : "";
  const strong = w.gust >= 25 || w.wind >= 20 || (w.wave ?? 0) >= 2;
  return `<span class="slot-weather${strong ? " weather-strong" : ""}" title="Prévision indicative à l'heure de l'étale (sinon du RDV) : vent ${Math.round(w.wind)} nœuds de ${compass(w.wind_dir)}, rafales ${Math.round(w.gust)} nœuds${w.wave != null ? `, houle ${fmt1(w.wave)} m de ${compass(w.wave_dir)}` : ""}. ${esc(weatherAttribution)}">💨 ${Math.round(w.wind)} nd ${compass(w.wind_dir)}${w.gust > w.wind + 4 ? ` (raf. ${Math.round(w.gust)})` : ""}${wave}</span>`;
}

async function loadWeather() {
  try {
    const r = await Session.api("/api/weather/selections");
    weatherBySel = r.selections || {};
    weatherAttribution = r.attribution || "";
  } catch {
    return;
  }
  if (Object.keys(weatherBySel).length) render();
}

// Clarté de l'eau attendue au site du créneau (7 prochains jours), chargée si un créneau a un site
let clarityBySite = {};
const CLARITY = { good: "Eau : favorable", unsure: "Eau : incertain", risk: "Eau : risque trouble" };
function clarityLine(p) {
  const o = p.site && !p.cancelled && clarityBySite[p.site.id]?.[p.date];
  return o ? ` <span class="slot-clarity clarity-${o.level}" title="Tendance de clarté de l'eau, pas une mesure : ${esc(o.reasons.join(", "))}">${CLARITY[o.level]}</span>` : "";
}

async function loadClarity() {
  if (!Session.user?.can?.currents || !picks.some(p => p.site && !p.past && !p.cancelled)) return;
  try {
    const r = await Session.api("/api/site-clarity");
    clarityBySite = Object.fromEntries(r.sites.map(s => [s.id, s.days]));
  } catch {
    return;
  }
  if (Object.values(clarityBySite).some(d => Object.keys(d).length)) render();
}

// Partager : lien direct vers le créneau (membres de la structure, connectés)
const shareButton = p => `<button type="button" class="btn-quiet btn-small" data-act="share" title="Copier le lien de ce créneau, pour le partager avec un membre de la structure">Partager</button>`;
// Site de plongée choisi : liste déroulante (créneaux modifiables) et mention sur la fiche
const siteLine = p => (p.site ? `<span class="slot-site" title="Site de plongée">${esc(p.site.name)}</span>` : "");
const siteField = current => (diveSites.length ? `
      <label>Site de plongée <span class="field-hint">(facultatif)</span>
        <select name="site_id"><option value="">— aucun —</option>${diveSites.map(s =>
          `<option value="${s.id}"${s.id === current ? " selected" : ""}>${esc(s.name)}</option>`).join("")}</select></label>` : "");
const siteValue = form => (form.site_id?.value ? Number(form.site_id.value) : null);

const noteLine = p => (p.note ? `<span class="slot-note">${esc(p.note)}</span>` : "");

// Séjour sur plusieurs jours (créneau personnalisé) : dernier jour, nombre de jours, mention affichée
const lastDay = p => p.end_date || p.date;
const spanDays = p => Math.round((asDate(lastDay(p)) - asDate(p.date)) / 86400e3) + 1;
const spanLine = p => (p.end_date
  ? `<span class="slot-span" title="Séjour sur plusieurs jours">Du ${formatDay(p.date)} au ${formatDay(p.end_date)} · ${spanDays(p)} jours</span>`
  : "");

// Plage de hauteur d'eau : « ≥ 7,00 m » puis début → fin
const waterSign = w => (w.direction === "above" ? "≥" : "≤");
const waterMark = p => `<span class="kind water" title="${esc(`${p.water.label} : eau ${p.water.direction === "above" ? "au-dessus" : "au-dessous"} de ${fmtHeight(p.water.height_m)} m`)}">${waterSign(p.water)} ${fmtHeight(p.water.height_m)} m</span>${p.water.start} → ${p.water.end}${p.water.end_date !== p.date ? " (J+1)" : ""}`;

// Étale (PM/BM et son heure), plage de hauteur d'eau, ou pastille « Perso » pour un créneau personnalisé
const tideMark = p => (p.water ? waterMark(p) : p.custom
  ? `<span class="kind custom" title="Créneau personnalisé, en dehors des étales proposées">Perso</span>`
  : `<span class="kind ${p.kind}" title="Étale de ${p.kind === "PM" ? "pleine" : "basse"} mer">${p.kind}</span>${p.time}`);

// Fiche d'un créneau (calendrier et liste sur mobile) : l'heure de RDV d'abord,
// c'est elle qui compte pour venir plonger.
function slotCard(p) {
  return `
    <li class="slot-card${p.past ? " past" : ""}${p.registered ? " mine" : ""}${p.cancelled ? " cancelled" : ""}" data-id="${p.id}" style="--type-color:${esc(p.type.color)}">
      <div class="slot-head">
        <p class="slot-rdv"><abbr title="${rdvTitle(p)}">RDV</abbr> ${veilleMark(p)}<strong>${p.rdv.time}</strong></p>
        <p class="slot-port">${esc(p.port)}</p>
      </div>
      ${p.cancelled ? `<p>${cancelledLine(p)}</p>` : ""}
      ${p.note ? `<p>${noteLine(p)}</p>` : ""}
      ${p.site ? `<p>${siteLine(p)}${clarityLine(p)}</p>` : ""}
      ${p.pilot || p.dp ? `<p class="slot-duty">${[p.pilot && `Pilote : <strong>${esc(p.pilot.name)}</strong>`, p.dp && `DP : <strong>${esc(p.dp.name)}</strong>`].filter(Boolean).join(" · ")}</p>` : ""}
      ${p.end_date ? `<p>${spanLine(p)}</p>` : ""}
      ${p.water ? `<p class="slot-water">${esc(p.water.label)}</p>` : ""}
      ${weatherLine(p) ? `<p class="slot-weather-line">${weatherLine(p)}</p>` : ""}
      <p class="slot-tide">
        <span>${tideMark(p)}</span>
        ${!p.kind ? "" : `<span title="Hauteur d'eau à l'étale">${fmtHeight(p.height_m)} m</span>
        <span title="Coefficient de marée (indicatif)">coef <span class="coef ${coefClass(p.coefficient)}">${fmtCoef(p.coefficient)}</span></span>`}
      </p>
      <div class="slot-row c-type">${typeCell(p)}</div>
      <div class="slot-row">${registrationsCell(p)}</div>
      <div class="slot-foot">
        <span class="slot-by">${p.custom ? "Ajouté" : "Choisi"} par ${pickedBy(p)}</span>
        <span class="slot-acts">${shareButton(p)}${agendaLink(p)}${currentsButton(p)}${editButton(p)}${duplicateButton(p)}${cancelButton(p)}${removeButton()}</span>
      </div>
    </li>`;
}

// everyDay : un séjour figure sur chacun de ses jours (calendrier) ; sinon sur son premier jour (liste)
function groupByDay(list, { everyDay = false } = {}) {
  const byDay = new Map();
  for (const p of list) {
    const days = everyDay ? spanDays(p) : 1;
    for (let i = 0; i < days; i++) {
      const day = addDays(p.date, i);
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(p);
    }
  }
  // jours suivant le début d'un séjour : ses autres créneaux du jour d'abord, dans l'ordre
  for (const [day, items] of byDay) items.sort((a, b) => (a.date === day) - (b.date === day) || byWhen(a, b));
  return byDay;
}

// ---- Info-bulle des inscrits (au clic sur le nombre) ----

const pop = document.createElement("div");
pop.id = "regs-pop";
pop.className = "regs-pop";
pop.setAttribute("role", "dialog");
pop.setAttribute("aria-label", "Inscrits");
pop.hidden = true;
document.body.append(pop);
let popFor = null;  // id du créneau affiché

function popAnchor() {
  return popFor == null ? null : picksEl.querySelector(`[data-id="${popFor}"] [data-act=show-regs]`);
}

function renderPop() {
  const p = picks.find(x => x.id === popFor);
  const anchor = popAnchor();
  if (!p || !anchor) return closePop();
  const me = Session.user.id;
  const item = r => {
    const mine = r.user_id === me;
    const remove = canRegisterOthers() && !mine
      ? `<button type="button" class="chip-remove" data-act="unregister-other" data-user="${r.user_id}"
           title="Retirer l'inscription" aria-label="Retirer l'inscription de ${esc(r.display_name)}">×</button>`
      : "";
    const by = r.registered_by ? `<span class="reg-by">inscrit par ${esc(r.registered_by)}</span>` : "";
    const rank = r.waiting ? `<span class="reg-rank">${r.position}.</span> ` : "";
    const att = r.attendance ? ` <span class="att att-${r.attendance}">${ATTENDANCE[r.attendance]}</span>` : "";
    const car = r.carpool === "offer" ? ` <span class="carpool-tag" title="Propose ${r.carpool_seats} place(s) en voiture">🚗 ${r.carpool_seats}</span>`
      : r.carpool === "need" ? ` <span class="carpool-tag" title="Cherche une place en voiture">🚗 ?</span>` : "";
    const comment = r.comment ? `<span class="reg-comment">${esc(r.comment)}</span>` : "";
    // personne extérieure (sans compte) : marquée, avec ses coordonnées pour l'administration
    const guest = r.guest ? ` <span class="guest-tag" title="Personne extérieure à la structure, inscrite par le lien public">extérieur</span>` : "";
    const contact = r.contact ? `<span class="reg-comment"><a href="mailto:${esc(r.contact.email)}">${esc(r.contact.email)}</a> · <a href="tel:${esc(r.contact.phone.replace(/\s/g, ""))}">${esc(r.contact.phone)}</a></span>` : "";
    return `<li${mine ? ` class="me"` : ""} title="${esc(r.username || "personne extérieure")}"><span>${rank}${esc(r.display_name)}${mine ? " (vous)" : ""}${guest}${paidMark(r)}${att}${car}${by}${comment}${contact}</span>${remove}</li>`;
  };
  const confirmed = p.registrations.filter(r => !r.waiting);
  const waiting = p.registrations.filter(r => r.waiting);
  const places = p.max_registrations == null ? "" : ` sur ${p.max_registrations} place(s)${p.full ? " : complet" : ""}`;
  pop.innerHTML = `<p class="regs-pop-title">${confirmed.length} inscrit(s)${places}</p>` +
    (confirmed.length ? `<ul>${confirmed.map(item).join("")}</ul>` : `<p class="muted">Personne pour l'instant.</p>`) +
    (waiting.length
      ? `<p class="regs-pop-title regs-pop-wait">File d'attente (${waiting.length})</p><ul>${waiting.map(item).join("")}</ul>`
      : "");
  pop.hidden = false;
  // sous le bouton, sans déborder de la fenêtre
  const a = anchor.getBoundingClientRect();
  const w = pop.offsetWidth, h = pop.offsetHeight;
  const left = Math.max(8, Math.min(a.left, window.innerWidth - w - 8));
  const top = a.bottom + 6 + h > window.innerHeight ? a.top - h - 6 : a.bottom + 6;
  pop.style.left = `${left}px`;
  pop.style.top = `${Math.max(8, top)}px`;
}

function openPop(id) {
  popFor = id;
  render();      // met à jour aria-expanded
  renderPop();
}

function closePop() {
  if (popFor == null) return;
  const anchor = popAnchor();
  popFor = null;
  pop.hidden = true;
  anchor?.setAttribute("aria-expanded", "false");
}

document.addEventListener("click", e => {
  if (popFor != null && !pop.contains(e.target) && !e.target.closest("[data-act=show-regs]")) closePop();
});
document.addEventListener("keydown", e => {
  if (e.key === "Escape" && popFor != null) {
    const anchor = popAnchor();
    closePop();
    anchor?.focus();
  }
});
window.addEventListener("resize", () => closePop());
document.addEventListener("scroll", () => closePop(), true);  // capture : aussi le défilement du tableau

// ---- Filtres et résumé ----

function visiblePicks() {
  const today = todayISO();
  return picks.filter(p =>
    (showPast.checked || lastDay(p) >= today) &&
    (!onlyMine.checked || p.registered) &&
    (!typeFilter.value || String(p.type.id) === typeFilter.value));
}

// ---- Calendrier ----

// Jour à détailler en arrivant sur un mois : le prochain créneau du mois,
// sinon le premier, sinon aujourd'hui s'il en fait partie, sinon le 1er.
// Séjour commencé avant (le mois ou aujourd'hui) : le jour le plus tardif des deux.
function defaultDay(m, list) {
  const today = todayISO();
  const inMonth = list.filter(p => monthOf(p.date) <= m && monthOf(lastDay(p)) >= m);
  const next = inMonth.find(p => lastDay(p) >= today) || inMonth[0];
  if (next) {
    const from = next === inMonth[0] && lastDay(next) < today ? m : (monthOf(today) === m ? today : m);
    return next.date > from ? next.date : from;
  }
  return monthOf(today) === m ? today : m;
}

// Jours fériés et vacances scolaires du mois affiché (et des jours voisins de la grille), chargés à la demande :
// {mois: {jour: {holiday, school_holiday}}}
const calDays = new Map();
const calDaysPending = new Set();
let schoolAcademy = "";

function calendarDays(m) {
  if (calDays.has(m)) return calDays.get(m);
  if (!calDaysPending.has(m)) {
    calDaysPending.add(m);
    // la grille commence au plus 6 jours avant le 1er et compte au plus 42 cases
    Session.api(`/api/calendar-days?start=${addDays(m, -6)}&end=${addDays(m, 41)}`)
      .then(r => { calDays.set(m, r.days); schoolAcademy = r.academy ? `${r.academy}${r.zone ? `, ${r.zone.replace(/^Zone /, "zone ")}` : ""}` : null; })
      .catch(() => calDays.set(m, {}))   // non bloquant : le calendrier s'affiche sans
      .finally(() => {
        calDaysPending.delete(m);
        if (view === "cal" && month === m) render();
      });
  }
  return {};
}

// Plages d'indisponibilité qui touchent ce jour (même en partie)
const unavailableOn = day => unavailabilities.filter(u => u.start_date <= day && day <= u.end_date);
const unavText = u => `${u.label}${u.reason ? ` (${u.reason})` : ""}`;

// Certificat médical absent ou expiré alors que la structure le vérifie : l'inscription sera refusée
function renderCaciNote(user) {
  const el = $("caci-note");
  el.hidden = !Session.caciBlocks(user);
  if (el.hidden) return;
  el.innerHTML = `<strong>Certificat médical (CACI) requis.</strong> ${Session.caciText(user.caci)} Votre structure refuse
    l'inscription sans certificat valable le jour de la plongée.
    <button type="button" class="btn-quiet btn-small" id="caci-open">Ma fiche plongeur</button>`;
  $("caci-open").addEventListener("click", () => Session.openDiver());
}

function renderUnavNote() {
  const el = $("unav-note");
  el.hidden = !unavailabilities.length;
  el.innerHTML = unavailabilities.length
    ? `<strong>Structure indisponible</strong> — aucun créneau ne peut y être ajouté : ${
      unavailabilities.map(u => esc(unavText(u))).join(" ; ")}.`
    : "";
}

function renderCalendar(list) {
  const today = todayISO();
  const byDay = groupByDay(list, { everyDay: true });
  const first = asDate(month);
  const lead = (first.getDay() + 6) % 7;  // lundi en premier
  const daysInMonth = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const start = addDays(month, -lead);
  const nInMonth = list.filter(p => monthOf(p.date) <= month && monthOf(lastDay(p)) >= month).length;
  const special = calendarDays(month);

  calTitle.textContent = cap(fmtMonth.format(first));
  calCount.textContent = nInMonth ? plural(nInMonth, "créneau", "créneaux") : "aucun créneau";

  const cells = [];
  for (let i = 0; i < Math.ceil((lead + daysInMonth) / 7) * 7; i++) {
    const day = addDays(start, i);
    const items = byDay.get(day) || [];
    const mine = items.filter(p => p.registered).length;
    const off = unavailableOn(day).length > 0;
    const { holiday, school_holiday: vacation } = special[day] || {};
    const cls = ["cal-cell",
      monthOf(day) !== month && "out",
      i % 7 >= 5 && "weekend",
      day < today && "is-past",
      off && "is-unavailable",
      holiday && "is-holiday",
      vacation && "is-vacances",
      items.length && "has"].filter(Boolean).join(" ");
    const label = cap(fmtLongYear.format(asDate(day))) +
      (holiday ? `, férié (${holiday})` : "") +
      (vacation ? `, ${vacation}` : "") +
      (off ? ", indisponible" : "") +
      (items.length ? `, ${plural(items.length, "créneau", "créneaux")}` : "") +
      (mine ? `, inscrit sur ${mine}` : "");
    // jours suivants d'un séjour : flèche à la place de l'heure de RDV
    const chips = items.slice(0, 3).map(p =>
      `<span class="cal-chip${p.registered ? " mine" : ""}${p.cancelled ? " cancelled" : ""}" title="${p.cancelled ? "Annulé" : ""}" style="--type-color:${esc(p.type.color)}"><b>${p.date === day ? p.rdv.time : "→"}</b> ${esc(p.note || p.port)}</span>`).join("") +
      (items.length > 3 ? `<span class="cal-more">+${items.length - 3}</span>` : "");
    cells.push(`<button type="button" class="${cls}" data-day="${day}"
      aria-pressed="${day === selectedDay}" tabindex="${day === selectedDay ? 0 : -1}"
      ${day === today ? `aria-current="date"` : ""} aria-label="${esc(label)}">
      <span class="cal-num" aria-hidden="true">${Number(day.slice(8))}</span>
      ${holiday ? `<span class="cal-holiday" aria-hidden="true" title="${esc(holiday)}">${esc(holiday)}</span>` : ""}
      <span class="cal-slots" aria-hidden="true">${chips}</span>
    </button>`);
  }
  calGrid.innerHTML = cells.join("");

  const items = byDay.get(selectedDay) || [];
  let html = `<h3 class="day-title">${cap(formatLong(selectedDay))}</h3>`;
  const sel = special[selectedDay] || {};
  if (sel.holiday) html += `<p class="day-holiday">Jour férié : ${esc(sel.holiday)}</p>`;
  if (sel.school_holiday) {
    html += `<p class="day-vacances">${esc(sel.school_holiday)}${schoolAcademy ? ` (académie de ${esc(schoolAcademy)})` : ""}</p>`;
  }
  html += unavailableOn(selectedDay).map(u =>
    `<p class="day-unavailable">Structure indisponible ${esc(unavText(u))} : aucun créneau ne peut y être ajouté.</p>`).join("");
  if (items.length) {
    // deux plongées (ou plus) le même jour : s'inscrire à toutes d'un coup
    const open = items.filter(p => p.date === selectedDay && !p.past && !p.registered && p.can_register && levelOk(p));
    if (open.length > 1) {
      html += `<p class="day-all"><button type="button" class="btn-primary btn-small" data-act="register-day" data-day="${selectedDay}">S'inscrire aux ${open.length} créneaux du jour</button></p>`;
    }
    html += `<ul class="slot-cards">${items.map(slotCard).join("")}</ul>`;
  } else {
    const next = list.find(p => p.date > selectedDay);
    html += `<p class="day-empty">Aucun créneau ce jour.${next
      ? ` <button type="button" class="btn-quiet btn-small" data-goto="${next.date}">Créneau suivant : ${formatLong(next.date)}</button>`
      : ""}</p>`;
  }
  dayPanel.innerHTML = html;
}

function selectDay(day, { focus = false, reveal = false } = {}) {
  closePop();
  selectedDay = day;
  month = monthOf(day);
  render();
  if (focus) calGrid.querySelector(`[data-day="${day}"]`)?.focus();
  // sur mobile, les fiches du jour sont sous la grille : on les amène à l'écran
  if (reveal && narrow.matches) {
    dayPanel.scrollIntoView({ block: "nearest", behavior: reducedMotion.matches ? "auto" : "smooth" });
  }
}

function goMonth(m) {
  month = m;
  selectedDay = defaultDay(m, visiblePicks());
  closePop();
  render();
}

// ---- Liste ----

function renderTable(list) {
  const today = todayISO();
  if (!list.length) {
    bodyEl.innerHTML = `<tr><td colspan="10" class="empty">Aucun créneau avec ces filtres.</td></tr>`;
    return;
  }
  const rows = [];
  for (const [day, items] of groupByDay(list)) {
    items.forEach((p, i) => {
      rows.push(`
        <tr data-id="${p.id}" class="${[i === 0 ? "day-start" : "", day < today ? "past" : "", p.cancelled ? "cancelled" : ""].join(" ").trim()}">
          ${i === 0 ? `<th scope="row" rowspan="${items.length}" class="c-date">${formatDay(day)}</th>` : ""}
          <td class="c-rdv">${veilleMark(p)}${p.rdv.time}</td>
          <td class="c-port">${esc(p.port)}${noteLine(p)}${spanLine(p)}${cancelledLine(p)}${weatherLine(p)}</td>
          <td class="c-tide">${tideMark(p)}</td>
          <td class="num">${fmtHeight(p.height_m)}</td>
          <td class="num"><span class="coef ${coefClass(p.coefficient)}">${fmtCoef(p.coefficient)}</span></td>
          <td class="c-type">${typeCell(p)}</td>
          <td class="c-regs">${registrationsCell(p)}</td>
          <td class="c-by">${pickedBy(p)}</td>
          <td class="c-actions">${shareButton(p)}${agendaLink(p)}${currentsButton(p)}${editButton(p)}${duplicateButton(p)}${cancelButton(p)}${removeButton()}</td>
        </tr>`);
    });
  }
  bodyEl.innerHTML = rows.join("");
}

function renderListCards(list) {
  listCardsEl.innerHTML = list.length
    ? [...groupByDay(list)].map(([day, items]) => `
        <section class="day-group">
          <h3 class="day-title">${cap(formatLong(day))}</h3>
          <ul class="slot-cards">${items.map(slotCard).join("")}</ul>
        </section>`).join("")
    : `<p class="day-empty">Aucun créneau avec ces filtres.</p>`;
}

// ---- Rendu d'ensemble ----

// ---- Accueil : mes prochains créneaux, places libres cette semaine, carnet ----

const HOME_OPEN_MAX = 6;

function homeItem(p, extra = "", hidden = false) {
  return `<li${hidden ? " hidden" : ""}><button type="button" class="home-slot" data-goto-slot="${p.id}" style="--type-color:${esc(p.type.color)}">
    <strong>${esc(cap(formatDay(p.date)))}</strong> <span>RDV ${esc(p.rdv.time)}</span> <span>${esc(p.note || p.port)}</span>
    <span class="type-pill" style="--type-color:${esc(p.type.color)}">${esc(p.type.label)}</span>${extra}</button></li>`;
}

function renderHome() {
  const el = $("home-panel");
  const today = todayISO(), week = addDays(today, 7);
  const upcoming = picks.filter(p => lastDay(p) >= today);
  const mine = upcoming.filter(p => p.registered).slice(0, 4);
  // places libres : TOUS les créneaux des 7 jours où l'on peut s'inscrire (les complets n'ont que la file
  // d'attente) ; au-delà de HOME_OPEN_MAX, les suivants se déplient
  const open = upcoming.filter(p => !p.registered && p.date <= week && p.can_register && levelOk(p) && !p.full);
  el.hidden = !picks.length;
  el.innerHTML = `
    <div class="home-cols">
      <div><h2>Mes prochains créneaux</h2>${mine.length
        ? `<ul class="home-list">${mine.map(p => homeItem(p, p.my_status === "waiting" ? ` <span class="reg-status reg-status-wait">file d'attente n° ${p.my_position}</span>` : "")).join("")}</ul>`
        : `<p class="muted">Aucune inscription à venir.</p>`}</div>
      <div><h2>Places libres cette semaine</h2>${open.length
        ? `<ul class="home-list">${open.map((p, i) => homeItem(p, p.max_registrations
            ? ` <span class="muted">${p.max_registrations - p.confirmed_count} place(s)</span>` : "", i >= HOME_OPEN_MAX)).join("")}</ul>
          ${open.length > HOME_OPEN_MAX ? `<button type="button" class="btn-quiet btn-small" data-act="home-more">
            Voir les ${open.length - HOME_OPEN_MAX} autre(s)</button>` : ""}`
        : `<p class="muted">Rien de libre dans les 7 prochains jours.</p>`}</div>
    </div>
    <p class="home-acts"><button type="button" class="btn-quiet btn-small" data-act="logbook">Mon carnet de plongées</button></p>`;
}

// Montrer un créneau : son jour dans le calendrier, fiche mise en évidence
function showSlot(id) {
  const p = picks.find(x => x.id === id);
  if (!p) { statusEl.textContent = "Ce créneau n'existe plus, ou n'est pas dans votre structure."; return; }
  if (lastDay(p) < todayISO()) showPast.checked = true;
  view = "cal";
  selectDay(p.date, { reveal: true });
  const card = picksEl.querySelector(`.slot-card[data-id="${id}"]`);
  if (card) {
    card.classList.add("slot-highlight");
    card.scrollIntoView({ block: "center", behavior: reducedMotion.matches ? "auto" : "smooth" });
  }
}

function render() {
  renderHome();
  const list = visiblePicks();
  document.querySelector(".rdv-abbr").title = rdvTitle();
  statusEl.textContent = picks.length
    ? `${list.length} créneau(x) affiché(s) sur ${picks.length} choisi(s).`
    : "";
  for (const b of picksEl.querySelectorAll("[data-view]")) b.setAttribute("aria-pressed", String(b.dataset.view === view));

  const none = !picks.length;
  exportBtn.disabled = !list.length;
  addCustomBtn.hidden = !canPick();
  emptyEl.hidden = !none;
  if (none) {
    emptyEl.innerHTML = canPick()
      ? `Aucun créneau choisi pour l'instant. <a href="index.html">Chercher des créneaux</a>, puis choisissez un type dans la colonne « Choix », ou ajoutez un créneau personnalisé.`
      : "Aucun créneau choisi pour l'instant par votre structure.";
  }

  const showCal = !none && view === "cal";
  const showList = !none && view === "list";
  const cards = showList && narrow.matches;
  calEl.hidden = !showCal;
  listEl.hidden = !showList;
  tableWrap.hidden = cards;
  listCardsEl.hidden = !cards;

  // un seul affichage dans le DOM : data-id reste unique
  calGrid.innerHTML = dayPanel.innerHTML = bodyEl.innerHTML = listCardsEl.innerHTML = "";
  if (showCal) {
    if (!month) { month = monthOf(todayISO()); selectedDay = defaultDay(month, list); }
    renderCalendar(list);
  } else if (cards) {
    renderListCards(list);
  } else if (showList) {
    renderTable(list);
  }
}

// passage mobile ↔ grand écran : la liste change de forme
narrow.addEventListener("change", () => { closePop(); render(); });

function renderTypeFilter() {
  // tous les types présents dans les choix (même désactivés) + les types actifs
  const seen = new Map(types.map(t => [t.id, t]));
  for (const p of picks) if (!seen.has(p.type.id)) seen.set(p.type.id, p.type);
  const current = typeFilter.value;
  typeFilter.innerHTML = `<option value="">Tous les types</option>` +
    [...seen.values()].map(t => `<option value="${t.id}">${esc(t.label)}</option>`).join("");
  if (seen.has(Number(current))) typeFilter.value = current;
}

// même ordre que le serveur : jour, puis RDV (un créneau personnalisé n'a pas d'heure d'étale)
const byWhen = (a, b) => (a.date + a.rdv.date + a.rdv.time + (a.time || "")).localeCompare(b.date + b.rdv.date + b.rdv.time + (b.time || ""));

// Fiche de la structure (logo, contact) : saisie par ses administrateurs, onglet « Ma structure »
async function loadStructureCard() {
  const el = $("structure-card");
  let c;
  try {
    c = await Session.api("/api/me/structure-card");
  } catch {
    el.hidden = true;
    return;
  }
  const lines = [
    c.address ? esc(c.address) : "",
    c.contact_email ? `<a href="mailto:${esc(c.contact_email)}">${esc(c.contact_email)}</a>` : "",
    c.contact_phone ? `<a href="tel:${esc(c.contact_phone.replace(/\s/g, ""))}">${esc(c.contact_phone)}</a>` : "",
    c.website ? `<a href="${esc(c.website)}" target="_blank" rel="noopener">${esc(c.website.replace(/^https?:\/\//, ""))}</a>` : "",
  ].filter(Boolean);
  el.hidden = !lines.length && !c.logo_url;
  el.innerHTML = `${c.logo_url ? `<img src="${esc(c.logo_url)}" alt="" class="structure-logo">` : ""}
    <div><strong>${esc(c.name)}</strong>${lines.length ? `<p>${lines.join(" · ")}</p>` : ""}</div>`;
}

async function load() {
  closePop();
  loadStructureCard();
  statusEl.textContent = "Chargement…";
  // niveaux de plongeur, pour régler le niveau minimal d'un créneau (chargés une fois)
  if (canPick() && !Object.keys(diverLevels).length) {
    Session.api("/api/divers/levels").then(r => { diverLevels = r.levels; }).catch(() => {});
  }
  try {
    [types, picks, unavailabilities, diveSites] = await Promise.all([
      canPick() ? Session.api("/api/slot-types") : [],
      Session.api("/api/selections"),
      Session.api("/api/unavailabilities"),
      Session.api("/api/dive-sites").catch(() => []),   // sans les sites, pas de bouton Courants
    ]);
    hasCurrentSites = diveSites.some(x => x.current);
  } catch (e) {
    statusEl.textContent = e.message;
    return;
  }
  picks.sort(byWhen);
  loadedDay = todayISO();
  renderTypeFilter();
  renderUnavNote();
  render();
  followHash();
  loadWeather();
  loadClarity();
}

// Lien direct : #creneau-<id> montre ce créneau ; #carnet ouvre le carnet de plongées
function followHash() {
  const m = location.hash.match(/^#creneau-(\d+)$/);
  if (m) showSlot(Number(m[1]));
  else if (location.hash === "#carnet") openLogbook();
}
window.addEventListener("hashchange", followHash);

// Les droits d'inscription dépendent de la date : un onglet resté ouvert (ou
// rouvert le lendemain) se remet à jour quand on y revient, pour ne pas
// proposer « S'inscrire » sur un créneau dont les inscriptions sont closes.
let loadedDay = null;
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && loadedDay && loadedDay !== todayISO() && Session.user?.can.view_selections) load();
});

// ---- Actions sur un créneau (tableau ou fiche : l'élément porteur a data-id) ----

const holderId = el => Number(el.closest("[data-id]").dataset.id);

picksEl.addEventListener("change", async e => {
  const sel = e.target.closest("select[data-act=type]");
  if (!sel) return;
  const id = holderId(sel);
  sel.disabled = true;
  try {
    const updated = await Session.api(`/api/selections/${id}`, { method: "PATCH", body: { type_id: Number(sel.value) } });
    picks = picks.map(p => (p.id === id ? updated : p));
    renderTypeFilter();
    render();
  } catch (err) {
    statusEl.textContent = `Changement impossible : ${err.message}`;
    sel.disabled = false;
  }
});

// Inscription / désinscription (soi-même), retrait d'un inscrit (administration,
// depuis l'info-bulle), ouverture de l'info-bulle
async function onRegistrationClick(e) {
  const toggle = e.target.closest("button[data-act=show-regs]");
  if (toggle) {
    const id = holderId(toggle);
    if (popFor === id) closePop(); else openPop(id);
    return;
  }
  const btn = e.target.closest("button[data-act=register], button[data-act=unregister], button[data-act=unregister-other]");
  if (!btn) return;
  const id = btn.closest("[data-id]") ? holderId(btn) : popFor;
  const act = btn.dataset.act;
  const p = picks.find(x => x.id === id);
  if (act === "unregister-other") {
    const r = p?.registrations.find(x => String(x.user_id) === btn.dataset.user);
    if (r && !confirm(`Retirer l'inscription de ${r.display_name} ?`)) return;
  }
  const url = act === "unregister-other"
    ? `/api/selections/${id}/registrations/${btn.dataset.user}`
    : `/api/selections/${id}/registration`;
  btn.disabled = true;
  try {
    const updated = await Session.api(url, { method: act === "register" ? "POST" : "DELETE" });
    picks = picks.map(x => (x.id === id ? updated : x));
    render();
    if (popFor === id) renderPop();
  } catch (err) {
    statusEl.textContent = `${act === "register" ? "Inscription" : "Désinscription"} impossible : ${err.message}`;
    // 404 : créneau retiré entre-temps ; 409 : passé depuis le chargement
    if (err.status === 404 || err.status === 409) load();
    else btn.disabled = false;
  }
}
picksEl.addEventListener("click", onRegistrationClick);
pop.addEventListener("click", onRegistrationClick);

picksEl.addEventListener("click", async e => {
  const btn = e.target.closest("button[data-act=remove]");
  if (!btn) return;
  const id = holderId(btn);
  const p = picks.find(x => x.id === id);
  const n = p?.registrations.length || 0;
  const removed = () => {
    picks = picks.filter(x => x.id !== id);
    renderTypeFilter();
    render();
  };
  const remove = async query => {
    try {
      await Session.api(`/api/selections/${id}${query}`, { method: "DELETE" });
    } catch (err) {
      if (err.status !== 404) throw err;
    }
    removed();
  };
  if (!n || p.past) {   // personne à prévenir
    btn.disabled = true;
    try {
      await remove("?notify=false");
    } catch (err) {
      statusEl.textContent = `Retrait impossible : ${err.message}`;
      btn.disabled = false;
    }
    return;
  }
  const mail = Session.config.password_reset;   // envoi d'e-mails configuré
  openDialog({
    title: "Retirer le créneau",
    submitLabel: "Retirer le créneau",
    body: `
      <p class="dialog-hint">${n} membre(s) inscrit(s) sur ce créneau du ${esc(formatLong(p.date))} (${esc(p.note || p.port)}) : le retirer annule leur inscription.</p>
      ${mail ? `
      <label class="check"><input type="checkbox" name="notify" checked> Prévenir les inscrits par e-mail</label>
      <label>Motif <span class="field-hint">(facultatif, repris dans l'e-mail)</span>
        <textarea name="reason" maxlength="300" rows="2" placeholder="ex. météo défavorable, bateau en panne"></textarea></label>`
      : `<p class="muted">L'envoi d'e-mails n'est pas configuré : pensez à prévenir les inscrits.</p>`}`,
    onSubmit: async form => {
      const notify = mail && form.notify.checked;
      const reason = mail ? form.reason.value.trim() : "";
      const q = new URLSearchParams({ notify: String(notify) });
      if (notify && reason) q.set("reason", reason);
      await remove(`?${q}`);
      statusEl.textContent = notify ? `Créneau retiré : ${n} inscrit(s) prévenu(s) par e-mail.` : "Créneau retiré.";
    },
  });
});

// ---- Payer une sortie avec HelloAsso : redirection vers la page de paiement ----

picksEl.addEventListener("click", async e => {
  const btn = e.target.closest("button[data-act=pay]");
  if (!btn) return;
  btn.disabled = true;
  try {
    const r = await Session.api(`/api/selections/${holderId(btn)}/pay`, { method: "POST" });
    location.href = r.redirect_url;
  } catch (err) {
    statusEl.textContent = `Paiement impossible : ${err.message}`;
    btn.disabled = false;
  }
});

// Retour de la page de paiement (?paiement=<identifiant>) : l'état est relu chez HelloAsso, jamais cru d'après l'adresse
async function handlePaymentReturn() {
  const params = new URLSearchParams(location.search);
  const id = params.get("paiement");
  if (!id) return;
  history.replaceState(null, "", location.pathname + location.hash);
  if (params.get("erreur")) { statusEl.textContent = "Le paiement n'a pas abouti : aucun montant n'a été débité."; return; }
  try {
    const p = await Session.api(`/api/me/payments/${encodeURIComponent(id)}`);
    statusEl.textContent = p.status === "paid" ? `Paiement reçu, merci : ${p.label} (${eur(p.amount_cents)}).`
      : p.status === "pending" ? "Paiement en cours de confirmation par HelloAsso : il apparaîtra ici dans quelques instants."
      : "Le paiement n'a pas abouti : aucun montant n'a été débité.";
    await Session.init();      // recharge le compte (cotisation à jour) et les créneaux (✓ Payé)
  } catch (err) {
    statusEl.textContent = err.message;
  }
}

// ---- Annuler / rétablir un créneau (administration ou profil « Créneaux ») ----

let cancelReasons = null;     // motifs proposés par la structure

picksEl.addEventListener("click", async e => {
  const btn = e.target.closest("button[data-act=cancel], button[data-act=reinstate]");
  if (!btn) return;
  const id = holderId(btn);
  const p = picks.find(x => x.id === id);
  if (!p) return;
  const n = p.registrations.length;
  const mail = Session.config.password_reset;   // envoi d'e-mails configuré
  const done = updated => {
    picks = picks.map(x => (x.id === id ? updated : x));
    render();
  };
  if (btn.dataset.act === "reinstate") {
    openDialog({
      title: "Rétablir le créneau",
      submitLabel: "Rétablir",
      body: `
        <p class="dialog-hint">Le créneau du ${esc(formatLong(p.date))} (${esc(p.note || p.port)}) redevient ouvert aux inscriptions.${n ? ` Ses ${n} inscription(s) sont conservées.` : ""}</p>
        ${n ? `<label class="check"><input type="checkbox" name="notify" checked> Prévenir les inscrits</label>` : ""}`,
      onSubmit: async form => {
        done(await Session.api(`/api/selections/${id}/reinstate`, {
          method: "POST", body: { notify: !form.notify || form.notify.checked } }));
        statusEl.textContent = "Créneau rétabli.";
      },
    });
    return;
  }
  try {
    cancelReasons = await Session.api("/api/cancellation-reasons");
  } catch (err) {
    statusEl.textContent = `Motifs indisponibles : ${err.message}`;
    return;
  }
  openDialog({
    title: "Annuler le créneau",
    submitLabel: "Annuler le créneau",
    body: `
      <p class="dialog-hint">Créneau du ${esc(formatLong(p.date))} (${esc(p.note || p.port)}), RDV ${esc(p.rdv.time)}. Il reste affiché, marqué annulé${n ? `, avec ses ${n} inscription(s)` : ""} ; plus personne ne peut s'y inscrire.</p>
      ${cancelReasons.length ? `
      <label>Motif
        <select name="reason" required>
          <option value="">— Choisir —</option>
          ${cancelReasons.map(r => `<option value="${r.id}">${esc(r.label)}</option>`).join("")}
        </select></label>` : `<p class="muted">Aucun motif n'est proposé : un administrateur peut en ajouter (Administration → Créneaux).</p>`}
      <label>Précision <span class="field-hint">(facultative, montrée avec le motif)</span>
        <input name="note" maxlength="300" placeholder="ex. houle de 3 m annoncée"></label>
      ${n ? `<label class="check"><input type="checkbox" name="notify" checked> Prévenir les inscrits${mail ? " par e-mail" : ""}</label>` : ""}`,
    onSubmit: async form => {
      const body = { notify: !form.notify || form.notify.checked };
      if (form.reason) body.reason_id = Number(form.reason.value);
      const note = form.note.value.trim();
      if (note) body.note = note;
      done(await Session.api(`/api/selections/${id}/cancel`, { method: "POST", body }));
      statusEl.textContent = "Créneau annulé.";
    },
  });
});

// ---- Inscrire d'autres membres (administration ou profil « Inscriptions ») ----

const ROLE = { viewer: "visualisation", manager: "administration" };

async function openRegisterOthers(p) {
  try {
    members ??= await Session.api("/api/selections/members");
  } catch (err) {
    statusEl.textContent = `Membres non chargés : ${err.message}`;
    return;
  }
  const already = new Set(p.registrations.map(r => r.user_id));
  const candidates = members.filter(m => !already.has(m.id));
  const when = p.end_date ? `du ${formatLong(p.date)} au ${formatLong(p.end_date)}` : `du ${formatLong(p.date)}`;
  const form = openDialog({
    title: "Inscrire des membres",
    submitLabel: "Inscrire",
    body: `
      <p class="dialog-hint">Créneau ${esc(when)}, ${esc(p.note || p.port)}. Les délais d'inscription ne s'appliquent pas ; chaque membre inscrit est prévenu par e-mail et peut se désinscrire dans les délais habituels.</p>
      ${candidates.length ? `
      <fieldset class="nl-members">
        <legend>Membres <span class="muted" data-count></span></legend>
        <div class="nl-members-bar">
          <label class="visually-hidden" for="reg-search">Rechercher</label>
          <input id="reg-search" type="search" placeholder="Rechercher un membre…">
        </div>
        <ul class="nl-member-list">${candidates.map(m => `
          <li data-search="${esc(`${m.display_name} ${m.username}`.toLowerCase())}">
            <label class="check"><input type="checkbox" name="member" value="${m.id}">
              <span>${esc(m.display_name)}${m.id === Session.user.id ? " (vous)" : ""} <span class="muted">${esc(m.username)} · ${ROLE[m.role] || ""}</span></span></label>
          </li>`).join("")}</ul>
      </fieldset>` : `<p class="muted">Tous les membres de la structure sont déjà inscrits.</p>`}`,
    onSubmit: async form => {
      const ids = [...form.querySelectorAll("[name=member]:checked")].map(b => Number(b.value));
      if (!ids.length) throw new Error("Cochez au moins un membre.");
      let updated;
      try {
        updated = await Session.api(`/api/selections/${p.id}/registrations`, { method: "POST", body: { user_ids: ids } });
      } catch (err) {
        if (err.status === 404 || err.status === 409) load();
        throw err;
      }
      picks = picks.map(x => (x.id === p.id ? updated : x));
      render();
      if (popFor === p.id) renderPop();
      statusEl.textContent = `${plural(updated.added, "membre inscrit", "membres inscrits")}.`;
    },
  });
  form.classList.add("reg-others");
  form.closest("dialog").classList.add("nl-group-dialog");
  const boxes = () => [...form.querySelectorAll("[name=member]")];
  const count = () => {
    const el = form.querySelector("[data-count]");
    if (el) el.textContent = `(${boxes().filter(b => b.checked).length} coché(s) sur ${candidates.length})`;
  };
  form.addEventListener("change", count);
  count();
  const search = form.querySelector("#reg-search");
  search?.addEventListener("input", () => {
    const q = search.value.trim().toLowerCase();
    for (const li of form.querySelectorAll(".nl-member-list li")) li.hidden = !!q && !li.dataset.search.includes(q);
  });
  search?.focus();
}

picksEl.addEventListener("click", e => {
  const btn = e.target.closest("button[data-act=register-others]");
  if (!btn) return;
  const p = picks.find(x => x.id === holderId(btn));
  if (p) openRegisterOthers(p);
});

// ---- Mon inscription : commentaire et covoiturage ----

function openMyNote(p) {
  const r = p.registrations.find(x => x.user_id === Session.user.id) || {};
  const form = openDialog({
    title: "Mon inscription",
    body: `
      <p class="dialog-hint">Créneau du ${esc(formatLong(p.date))}, ${esc(p.note || p.port)}. Visible des autres membres de la structure.</p>
      <label>Commentaire <span class="field-hint">(facultatif)</span>
        <input type="text" name="comment" maxlength="200" value="${esc(r.comment || "")}" placeholder="ex. j'arriverai à 9 h, besoin d'une bouteille de 15 L"></label>
      <fieldset class="carpool-field"><legend>Covoiturage</legend>
        <label class="check"><input type="radio" name="carpool" value=""${!r.carpool ? " checked" : ""}> Rien à signaler</label>
        <label class="check"><input type="radio" name="carpool" value="offer"${r.carpool === "offer" ? " checked" : ""}> Je propose
          <input type="number" name="seats" min="1" max="8" step="1" value="${r.carpool_seats || 2}" aria-label="Nombre de places"> place(s)</label>
        <label class="check"><input type="radio" name="carpool" value="need"${r.carpool === "need" ? " checked" : ""}> Je cherche une place</label>
      </fieldset>`,
    onSubmit: async form => {
      const carpool = form.querySelector("[name=carpool]:checked").value || null;
      const body = { comment: form.comment.value.trim() || null, carpool };
      if (carpool === "offer") body.carpool_seats = Number(form.seats.value);
      const updated = await Session.api(`/api/selections/${p.id}/registration`, { method: "PATCH", body });
      picks = picks.map(x => (x.id === p.id ? updated : x));
      render();
      statusEl.textContent = "Inscription mise à jour.";
    },
  });
  form.seats.addEventListener("focus", () => { form.querySelector("[name=carpool][value=offer]").checked = true; });
}

picksEl.addEventListener("click", e => {
  const btn = e.target.closest("button[data-act=my-note]");
  if (!btn) return;
  const p = picks.find(x => x.id === holderId(btn));
  if (p) openMyNote(p);
});

// ---- Accueil, partage, plusieurs créneaux le même jour, carnet ----

$("home-panel").addEventListener("click", e => {
  const go = e.target.closest("[data-goto-slot]");
  if (go) showSlot(Number(go.dataset.gotoSlot));
  if (e.target.closest("[data-act=logbook]")) openLogbook();
  const more = e.target.closest("[data-act=home-more]");
  if (more) {
    more.previousElementSibling.querySelectorAll("li[hidden]").forEach(li => { li.hidden = false; });
    more.remove();
  }
});

picksEl.addEventListener("click", async e => {
  const btn = e.target.closest("button[data-act=share]");
  if (!btn) return;
  const p = picks.find(x => x.id === holderId(btn));
  if (!p) return;
  const url = `${location.origin}/mes-creneaux.html#creneau-${p.id}`;
  const text = `${p.type.label} — ${cap(formatLong(p.date))}, RDV ${p.rdv.time}, ${p.note || p.port}`;
  try {
    if (navigator.share && narrow.matches) await navigator.share({ title: text, url });
    else { await navigator.clipboard.writeText(`${text}\n${url}`); statusEl.textContent = "Lien du créneau copié."; }
  } catch { /* partage annulé */ }
});

picksEl.addEventListener("click", async e => {
  const btn = e.target.closest("button[data-act=register-day]");
  if (!btn) return;
  const day = btn.dataset.day;
  const open = picks.filter(p => p.date === day && !p.past && !p.registered && p.can_register && levelOk(p));
  btn.disabled = true;
  const failed = [];
  for (const p of open) {
    try {
      const updated = await Session.api(`/api/selections/${p.id}/registration`, { method: "POST" });
      picks = picks.map(x => (x.id === p.id ? updated : x));
    } catch (err) {
      failed.push(`${p.rdv.time} : ${err.message}`);
    }
  }
  render();
  statusEl.textContent = failed.length ? `Inscription impossible — ${failed.join(" ; ")}` : `Inscrit aux ${open.length} créneaux du jour.`;
});

const ATT_LABEL = { present: "présent", absent: "absent", excused: "excusé" };

async function openLogbook() {
  let b;
  try {
    b = await Session.api("/api/me/logbook");
  } catch (err) {
    statusEl.textContent = err.message;
    return;
  }
  const t = b.totals;
  const form = openDialog({
    title: "Mon carnet de plongées",
    submitLabel: "Exporter en Excel",
    body: `
      <p class="dialog-hint">Vos créneaux passés, dans toutes vos structures. Une plongée compte quand l'encadrement a pointé votre présence.</p>
      <div class="kpis logbook-kpis">
        <div class="kpi"><strong>${t.dives}</strong><span>plongée(s)</span></div>
        ${b.by_year.slice(0, 2).map(y => `<div class="kpi"><strong>${y.dives}</strong><span>en ${esc(y.year)}</span></div>`).join("")}
        <div class="kpi"><strong>${t.last ? esc(formatDay(t.last)) : "—"}</strong><span>dernière plongée</span></div>
      </div>
      ${b.places.length ? `<p class="dialog-hint">Lieux les plus fréquents : ${b.places.map(x => `${esc(x.place)} (${x.dives})`).join(", ")}.</p>` : ""}
      ${b.entries.length ? `<div class="table-wrap logbook-wrap"><table class="users logbook">
        <thead><tr><th>Date</th><th>Lieu</th><th>Type</th><th>Présence</th></tr></thead>
        <tbody>${b.entries.map(e => `<tr><td>${esc(formatDay(e.date))}</td><td>${esc(e.note ? `${e.note} (${e.place})` : e.place)}</td>
          <td><span class="type-pill" style="--type-color:${esc(e.type.color)}">${esc(e.type.label)}</span></td>
          <td>${e.attendance ? `<span class="att att-${e.attendance}">${ATT_LABEL[e.attendance]}</span>` : `<span class="muted">non pointé</span>`}</td></tr>`).join("")}</tbody>
      </table></div>` : `<p class="muted">Aucun créneau passé pour l'instant.</p>`}`,
    onSubmit: async () => {
      XlsxExport.download(`carnet-de-plongees-${XlsxExport.slug(Session.user.display_name || "plongeur")}.xlsx`, "Carnet", [
        { header: "Date", type: "date", width: 11, value: e => e.date },
        { header: "RDV", type: "time", width: 8, value: e => e.rdv_time },
        { header: "Lieu", width: 24, value: e => e.place },
        { header: "Intitulé", width: 22, value: e => e.note || "" },
        { header: "Type", width: 16, value: e => e.type.label },
        { header: "Étale", width: 7, value: e => e.kind || "" },
        { header: "Coefficient", type: "int", width: 11, value: e => (e.coefficient != null ? Math.round(e.coefficient) : null) },
        { header: "Structure", width: 18, value: e => e.structure },
        { header: "Présence", width: 11, value: e => ATT_LABEL[e.attendance] || "non pointé" },
        { header: "Commentaire", width: 30, value: e => e.comment || "" },
      ], b.entries);
    },
  });
  form.closest("dialog").classList.add("logbook-dialog");
  form.querySelector("[value=cancel]").textContent = "Fermer";
  if (!b.entries.length) form.querySelector("[type=submit]").hidden = true;
}

// ---- Feuille de présence (à partir du jour du créneau ; administration ou profil « Inscriptions ») ----

const ATTENDANCE = { present: "présent", absent: "absent", excused: "excusé" };

function openAttendance(p) {
  const row = r => `
    <li class="att-row">
      <span>${esc(r.display_name)}${r.waiting ? ` <span class="muted">(file d'attente)</span>` : ""}</span>
      <span class="att-choices" role="radiogroup" aria-label="Présence de ${esc(r.display_name)}">
        ${["present", "absent", "excused"].map(v => `
        <label class="att-choice"><input type="radio" name="att-${r.user_id}" value="${v}"${r.attendance === v ? " checked" : ""}> ${ATTENDANCE[v]}</label>`).join("")}
      </span>
    </li>`;
  const form = openDialog({
    title: "Feuille de présence",
    body: `
      <p class="dialog-hint">Créneau du ${esc(formatLong(p.date))}, ${esc(p.note || p.port)}. Pointez qui est venu : les présences alimentent les statistiques de la structure.</p>
      <p><button type="button" class="btn-quiet btn-small" data-all-present>Tous présents</button></p>
      <ul class="att-list">${p.registrations.map(row).join("")}</ul>`,
    onSubmit: async form => {
      const entries = p.registrations.map(r => ({
        user_id: r.user_id,
        attendance: form.querySelector(`[name="att-${r.user_id}"]:checked`)?.value ?? null,
      }));
      const updated = await Session.api(`/api/selections/${p.id}/attendance`, { method: "PUT", body: { entries } });
      picks = picks.map(x => (x.id === p.id ? updated : x));
      render();
      statusEl.textContent = "Présences enregistrées.";
    },
  });
  form.querySelector("[data-all-present]").addEventListener("click", () => {
    for (const r of p.registrations.filter(x => !x.waiting)) {
      const box = form.querySelector(`[name="att-${r.user_id}"][value=present]`);
      if (!form.querySelector(`[name="att-${r.user_id}"]:checked`)) box.checked = true;
    }
  });
}

picksEl.addEventListener("click", e => {
  const btn = e.target.closest("button[data-act=attendance]");
  if (!btn) return;
  const p = picks.find(x => x.id === holderId(btn));
  if (p) openAttendance(p);
});

// ---- Créneaux personnalisés (administration) : ajout et modification ----

function openDialog({ title, body, submitLabel = "Enregistrer", onSubmit }) {
  const d = document.createElement("dialog");
  d.className = "account-dialog";
  d.innerHTML = `
    <form method="dialog">
      <h2>${esc(title)}</h2>
      ${body}
      <p class="dialog-error" role="alert"></p>
      <div class="dialog-actions">
        <button type="button" class="btn-quiet" value="cancel">Annuler</button>
        <button type="submit" class="btn-primary">${esc(submitLabel)}</button>
      </div>
    </form>`;
  document.body.append(d);
  const form = d.querySelector("form");
  d.addEventListener("close", () => d.remove());
  d.querySelector("[value=cancel]").addEventListener("click", () => d.close());
  form.addEventListener("submit", async e => {
    e.preventDefault();
    const btn = form.querySelector("[type=submit]");
    btn.disabled = true;
    try {
      await onSubmit(form);
      d.close();
    } catch (err) {
      d.querySelector(".dialog-error").textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });
  d.showModal();
  return form;
}

async function openCustomDialog(p = null) {
  try {
    ports ??= await Session.api("/api/ports");
  } catch (err) {
    statusEl.textContent = `Ports non chargés : ${err.message}`;
    return;
  }
  if (!p && !types.length) {
    statusEl.textContent = "Créez d'abord un type de créneau (administration → Types de créneaux).";
    return;
  }
  // nouveau créneau : port par défaut de la structure, jour affiché dans le calendrier (s'il n'est pas passé)
  const today = todayISO();
  const elsewhere = p ? p.port_id == null : !ports.length;   // « Autre lieu » : saisie libre
  const portId = p ? p.port_id : (Session.user?.structure?.default_port_id ?? ports[0]?.id);
  const day = p ? p.date : (view === "cal" && selectedDay && selectedDay >= today ? selectedDay : today);
  const portOptions = ports.map(x => `<option value="${x.id}"${!elsewhere && x.id === portId ? " selected" : ""}>${esc(x.name)}</option>`);
  if (p && p.port_id != null && !ports.some(x => x.id === p.port_id)) {
    portOptions.unshift(`<option value="${p.port_id}" selected>${esc(p.port)}</option>`);
  }
  portOptions.push(`<option value="other"${elsewhere ? " selected" : ""}>Autre lieu…</option>`);
  const form = openDialog({
    title: p ? "Modifier le créneau personnalisé" : "Nouveau créneau personnalisé",
    submitLabel: p ? "Enregistrer" : "Ajouter",
    body: `
      <p class="dialog-hint">En dehors des étales proposées par la recherche : vous fixez vous-même le jour et l'heure de rendez-vous.</p>
      <label>Lieu <select name="port_id" required>${portOptions.join("")}</select></label>
      <label class="location-field"${elsewhere ? "" : " hidden"}>Autre lieu
        <input type="text" name="location" maxlength="80" placeholder="ex. carrière de plongée, Marseille, Malte"
          value="${esc(p?.location || "")}"${elsewhere ? " required" : ""}></label>
      <label>Jour <input type="date" name="date" required value="${day}"></label>
      <label>Jusqu'au <span class="field-hint">(facultatif : séjour sur plusieurs jours)</span>
        <input type="date" name="end_date" min="${addDays(day, 1)}" value="${p?.end_date || ""}"></label>
      <label>Heure de rendez-vous <input type="time" name="time" required value="${p ? p.rdv.time : ""}"></label>
      ${p ? "" : `<label>Type <select name="type_id" required>${types.map(t => `<option value="${t.id}">${esc(t.label)}</option>`).join("")}</select></label>`}
      ${siteField(p?.site?.id)}
      <label>Intitulé <span class="field-hint">(facultatif)</span>
        <input type="text" name="note" maxlength="80" placeholder="ex. Épave du Pélican, sortie de nuit" value="${esc(p?.note || "")}"></label>
      ${p && !p.past && p.registrations.length && Session.config.password_reset ? `
      <label class="check"><input type="checkbox" name="notify" checked> Prévenir les ${p.registrations.length} inscrit(s) par e-mail si le jour, l'heure ou le lieu change</label>` : ""}
      ${p ? "" : `<fieldset class="repeat-field">
        <legend><label class="check"><input type="checkbox" name="repeat"> Répéter</label></legend>
        <div class="repeat-detail" hidden>
          <label>Toutes les <select name="every_weeks">
            <option value="1">semaines</option><option value="2">2 semaines</option>
            <option value="3">3 semaines</option><option value="4">4 semaines</option></select></label>
          <label>Jusqu'au <input type="date" name="until" min="${addDays(day, 7)}"></label>
          <p class="field-hint">Un créneau par date, au même lieu et à la même heure ; les jours indisponibles sont sautés.</p>
        </div>
      </fieldset>`}
      ${p ? "" : `<label>Places <span class="field-hint">(vide : illimité)</span>
        <input type="number" name="max_registrations" min="1" max="500" step="1" inputmode="numeric" placeholder="illimité"
          value="${Session.user?.structure?.default_max_registrations ?? ""}"></label>`}`,
    onSubmit: async form => {
      const f = new FormData(form);
      const other = f.get("port_id") === "other";
      const body = {
        port_id: other ? null : Number(f.get("port_id")),
        location: other ? f.get("location").trim() : null,
        date: f.get("date"),
        end_date: f.get("end_date") || null,
        time: f.get("time").slice(0, 5),
        note: f.get("note").trim() || null,
        site_id: siteValue(form),
      };
      if (p) body.notify = !form.notify || form.notify.checked;
      if (!p) {
        body.type_id = Number(f.get("type_id"));
        const places = String(f.get("max_registrations") ?? "").trim();
        body.max_registrations = places === "" ? null : Number(places);   // toujours envoyé : vide = illimité, pas « défaut »
      }
      if (!p && form.repeat.checked) {
        if (!f.get("until")) throw new Error("Indiquez la date de fin de la série.");
        if (body.end_date) throw new Error("Une série ne peut pas être un séjour sur plusieurs jours.");
        body.until = f.get("until");
        body.every_weeks = Number(f.get("every_weeks"));
        const r = await Session.api("/api/selections/custom/series", { method: "POST", body });
        picks = [...picks, ...r.created].sort(byWhen);
        renderTypeFilter();
        render();
        statusEl.textContent = `${r.created.length} créneau(x) ajouté(s)` + (r.skipped.length
          ? ` ; ${r.skipped.length} jour(s) sauté(s), indisponible(s) : ${r.skipped.map(x => formatDay(x.date)).join(", ")}.` : ".");
        return;
      }
      const saved = await Session.api(p ? `/api/selections/${p.id}` : "/api/selections/custom",
        { method: p ? "PATCH" : "POST", body });
      picks = p ? picks.map(x => (x.id === saved.id ? saved : x)) : [...picks, saved];
      picks.sort(byWhen);
      renderTypeFilter();
      // on montre le créneau là où il est
      if (view === "cal") selectDay(saved.date); else render();
      statusEl.textContent = p ? "Créneau modifié." : "Créneau personnalisé ajouté.";
    },
  });
  // la fin d'un séjour suit le premier jour
  form.date.addEventListener("change", () => {
    if (!form.date.value) return;
    form.end_date.min = addDays(form.date.value, 1);
    if (form.end_date.value && form.end_date.value <= form.date.value) form.end_date.value = "";
  });
  // série : choix de la fréquence et de la date de fin
  if (!p) {
    form.repeat.addEventListener("change", () => {
      form.querySelector(".repeat-detail").hidden = !form.repeat.checked;
      form.until.required = form.repeat.checked;
    });
    form.date.addEventListener("change", () => { if (form.date.value) form.until.min = addDays(form.date.value, 7); });
  }
  // « Autre lieu… » : affiche le champ libre et le rend obligatoire
  const place = form.querySelector(".location-field");
  form.port_id.addEventListener("change", () => {
    const other = form.port_id.value === "other";
    place.hidden = !other;
    form.location.required = other;
    if (other) form.location.focus();
  });
}

addCustomBtn.addEventListener("click", () => openCustomDialog());
picksEl.addEventListener("click", e => {
  const btn = e.target.closest("button[data-act=edit]");
  if (!btn) return;
  const p = picks.find(x => x.id === holderId(btn));
  if (p) (p.custom ? openCustomDialog(p) : openNoteDialog(p));
});

// Dupliquer un créneau personnalisé à un autre jour (même heure, lieu, type, intitulé et places ; sans les inscrits)
picksEl.addEventListener("click", e => {
  const btn = e.target.closest("button[data-act=duplicate]");
  if (!btn) return;
  const p = picks.find(x => x.id === holderId(btn));
  if (!p) return;
  const suggested = addDays(p.date < todayISO() ? todayISO() : p.date, 7);
  openDialog({
    title: "Dupliquer le créneau",
    submitLabel: "Dupliquer",
    body: `
      <p class="dialog-hint">${esc(p.note || p.port)}, rendez-vous à ${esc(p.rdv.time)}${p.end_date ? `, séjour de ${spanDays(p)} jours` : ""}. La copie reprend le lieu, l'heure, le type, l'intitulé et les places, sans les inscrits.</p>
      <label>Nouveau jour <input type="date" name="date" required value="${suggested}"></label>`,
    onSubmit: async form => {
      const saved = await Session.api(`/api/selections/${p.id}/duplicate`, { method: "POST", body: { date: form.date.value } });
      picks = [...picks, saved].sort(byWhen);
      renderTypeFilter();
      if (view === "cal") selectDay(saved.date); else render();
      statusEl.textContent = `Créneau dupliqué au ${formatLong(saved.date)}.`;
    },
  });
});

// Intitulé d'un créneau d'étale : distingue plusieurs créneaux choisis sur la même étale (« Bateau 2 »…)
function openNoteDialog(p) {
  const twins = picks.filter(x => x.id !== p.id && !x.custom && (p.water
    ? x.water && x.water.threshold_id === p.water.threshold_id && x.water.start_utc === p.water.start_utc
    : x.port_id === p.port_id && x.ts_utc === p.ts_utc));
  const what = p.water
    ? `Plage « ${esc(p.water.label)} » de ${esc(p.water.start)} à ${esc(p.water.end)}`
    : `Étale ${esc(p.kind)} de ${esc(p.time)}`;
  const same = p.water ? "cette plage" : "cette étale";
  openDialog({
    title: diveSites.length ? "Intitulé et site du créneau" : "Intitulé du créneau",
    submitLabel: "Enregistrer",
    body: `
      <p class="dialog-hint">${what} le ${esc(formatLong(p.date))}, ${esc(p.port)}.${twins.length
        ? ` Autres créneaux sur ${same} : ${twins.map(x => esc(x.type.label + (x.note ? ` (${x.note})` : ""))).join(", ")}.` : ""}</p>
      <label>Intitulé <span class="field-hint">(facultatif)</span>
        <input type="text" name="note" maxlength="80" placeholder="ex. Bateau 2, Baptêmes" value="${esc(p.note || "")}"></label>
      ${siteField(p.site?.id)}`,
    onSubmit: async form => {
      const saved = await Session.api(`/api/selections/${p.id}`, { method: "PATCH", body: { note: form.note.value.trim() || null, site_id: siteValue(form) } });
      picks = picks.map(x => (x.id === p.id ? saved : x));
      render();
      statusEl.textContent = "Créneau enregistré.";
    },
  });
}

// ---- Nombre de places d'un créneau (administration) ----

function openCapacityDialog(p) {
  const when = p.end_date ? `du ${formatLong(p.date)} au ${formatLong(p.end_date)}` : `du ${formatLong(p.date)}`;
  const form = openDialog({
    title: "Nombre de places",
    submitLabel: "Enregistrer",
    body: `
      <p class="dialog-hint">Créneau ${esc(when)}, ${esc(p.note || p.port)}. Au-delà, les inscriptions passent en file d'attente, par ordre d'inscription.</p>
      <label>Places <span class="field-hint">(vide : illimité)</span>
        <input type="number" name="max" min="1" max="500" step="1" inputmode="numeric" placeholder="illimité"
          value="${p.max_registrations ?? ""}"></label>
      <p class="dialog-hint" data-effect></p>
      <label>Niveau minimal <span class="field-hint">(vide : celui du type${typeLevel(p) ? `, ${esc(diverLevels[typeLevel(p)] || "")}` : ", aucun"})</span>
        <select name="min_level"><option value="">Celui du type</option>${Object.entries(diverLevels).map(([k, v]) =>
          `<option value="${esc(k)}"${k === p.min_level_own ? " selected" : ""}>${esc(v)}</option>`).join("")}</select></label>`,
    onSubmit: async form => {
      const raw = form.max.value.trim();
      const n = raw === "" ? null : Number(raw);
      if (n !== null && (!Number.isInteger(n) || n < 1 || n > 500)) throw new Error("Nombre entier de 1 à 500, ou vide pour ne pas limiter.");
      const saved = await Session.api(`/api/selections/${p.id}`, { method: "PATCH",
        body: { max_registrations: n, min_level: form.min_level.value || null } });
      picks = picks.map(x => (x.id === p.id ? saved : x));
      render();
      if (popFor === p.id) renderPop();
      statusEl.textContent = n === null ? "Places illimitées." : `${n} place(s).`;
    },
  });
  // effet immédiat annoncé : qui sera confirmé, qui passera en file d'attente
  const effect = form.querySelector("[data-effect]");
  const total = p.registrations.length;
  const show = () => {
    if (!effect) return;
    const raw = form.max.value.trim();
    const n = raw === "" ? null : Number(raw);
    if (!total || (n !== null && (!Number.isInteger(n) || n < 1))) { effect.textContent = ""; return; }
    const confirmed = n === null ? total : Math.min(total, n);
    const waiting = total - confirmed;
    effect.textContent = `${plural(confirmed, "inscrit confirmé", "inscrits confirmés")}` +
      (waiting ? `, ${plural(waiting, "en file d'attente", "en file d'attente")}` : "") +
      (p.waiting_count && confirmed > p.confirmed_count ? " : les premiers de la file seront prévenus par e-mail." : ".");
  };
  form.addEventListener("input", show);
  show();
}

picksEl.addEventListener("click", e => {
  const btn = e.target.closest("button[data-act=capacity]");
  if (!btn) return;
  const p = picks.find(x => x.id === holderId(btn));
  if (p) openCapacityDialog(p);
});

// ---- Export Excel des créneaux affichés (filtres compris, quel que soit l'affichage) ----

const fmtWeekday = new Intl.DateTimeFormat("fr-FR", { weekday: "long" });

const EXPORT_COLUMNS = [
  { header: "Date", type: "date", width: 11, value: p => p.date },
  { header: "Jour", width: 10, value: p => fmtWeekday.format(asDate(p.date)) },
  { header: "Date de fin", type: "date", width: 11, value: p => p.end_date },
  { header: "Date RDV", type: "date", width: 11, value: p => p.rdv.date },
  { header: "Heure RDV", type: "time", width: 10, value: p => p.rdv.time },
  { header: "Port", width: 18, value: p => p.port },
  { header: "Étale", width: 7, value: p => p.kind || (p.water ? "Hauteur" : "Perso") },
  { header: "Heure étale", type: "time", width: 11, value: p => p.time },
  { header: "Hauteur d'eau", width: 22, value: p => (p.water ? `${p.water.label} (${waterSign(p.water)} ${fmtHeight(p.water.height_m)} m)` : "") },
  { header: "Début plage", type: "time", width: 11, value: p => p.water?.start ?? null },
  { header: "Fin plage", type: "time", width: 11, value: p => p.water?.end ?? null },
  { header: "Hauteur (m)", type: "decimal", width: 11, value: p => p.height_m },
  { header: "Coefficient", type: "int", width: 11, value: p => (p.coefficient != null ? Math.round(p.coefficient) : null) },
  { header: "Type", width: 16, value: p => p.type.label },
  { header: "Intitulé", width: 24, value: p => p.note || "" },
  { header: "Pilote", width: 20, value: p => p.pilot?.name || "" },
  { header: "DP", width: 20, value: p => p.dp?.name || "" },
  { header: "Places", type: "int", width: 8, value: p => p.max_registrations },
  { header: "Nb inscrits", type: "int", width: 11, value: p => p.confirmed_count },
  { header: "Inscrits", width: 40, value: p => p.registrations.filter(r => !r.waiting).map(r =>
    r.display_name + (r.registered_by ? ` (inscrit par ${r.registered_by})` : "")).join(", ") },
  { header: "File d'attente", width: 40, value: p => p.registrations.filter(r => r.waiting).map(r =>
    `${r.position}. ${r.display_name}`).join(", ") },
  { header: "Commentaires", width: 40, value: p => p.registrations.filter(r => r.comment).map(r =>
    `${r.display_name} : ${r.comment}`).join(" ; ") },
  { header: "Covoiturage", width: 36, value: p => p.registrations.filter(r => r.carpool).map(r =>
    `${r.display_name} ${r.carpool === "offer" ? `propose ${r.carpool_seats} place(s)` : "cherche une place"}`).join(" ; ") },
  { header: "Présents", type: "int", width: 9, value: p => (p.registrations.some(r => r.attendance)
    ? p.registrations.filter(r => r.attendance === "present").length : null) },
  { header: "Absents / excusés", width: 30, value: p => p.registrations.filter(r => r.attendance && r.attendance !== "present")
    .map(r => `${r.display_name} (${ATTENDANCE[r.attendance]})`).join(", ") },
  { header: "Inscrit (moi)", width: 12, value: p => (p.my_status === "waiting" ? `file d'attente n° ${p.my_position}` : p.registered ? "oui" : "") },
  { header: "Choisi / ajouté par", width: 18, value: p => p.picked_by || "compte supprimé" },
];

exportBtn.addEventListener("click", () => {
  const list = visiblePicks();
  if (!list.length) return;
  const structure = Session.user?.structure?.name || "structure";
  XlsxExport.download(
    `creneaux-choisis-${XlsxExport.slug(structure)}-${list[0].date}-au-${list[list.length - 1].date}.xlsx`,
    "Créneaux choisis", EXPORT_COLUMNS, list);
});

// ---- Navigation : affichage, mois, jour ----

picksEl.addEventListener("click", e => {
  const viewBtn = e.target.closest("button[data-view]");
  if (viewBtn) {
    view = viewBtn.dataset.view;
    try { localStorage.setItem(VIEW_KEY, view); } catch { /* navigation privée : tant pis */ }
    closePop();
    render();
    return;
  }
  const nav = e.target.closest("button[data-cal]");
  if (nav) {
    const act = nav.dataset.cal;
    if (act === "today") selectDay(todayISO());
    else goMonth(addMonths(month, act === "prev" ? -1 : 1));
    return;
  }
  const cell = e.target.closest(".cal-cell");
  if (cell) return selectDay(cell.dataset.day, { focus: true, reveal: true });
  const go = e.target.closest("button[data-goto]");
  if (go) selectDay(go.dataset.goto);
});

// Clavier dans la grille : flèches (jour / semaine), Début / Fin (semaine),
// Page préc. / suiv. (mois)
calGrid.addEventListener("keydown", e => {
  if (!e.target.closest(".cal-cell")) return;
  const dow = (asDate(selectedDay).getDay() + 6) % 7;
  const moves = {
    ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7,
    Home: -dow, End: 6 - dow,
  };
  let day;
  if (e.key in moves) day = addDays(selectedDay, moves[e.key]);
  else if (e.key === "PageUp" || e.key === "PageDown") {
    const d = asDate(selectedDay);
    const target = addMonths(monthOf(selectedDay), e.key === "PageUp" ? -1 : 1);
    const last = new Date(asDate(target).getFullYear(), asDate(target).getMonth() + 1, 0).getDate();
    day = target.slice(0, 8) + String(Math.min(d.getDate(), last)).padStart(2, "0");
  } else return;
  e.preventDefault();
  selectDay(day, { focus: true });
});

typeFilter.addEventListener("change", () => { closePop(); render(); });
showPast.addEventListener("change", () => { closePop(); render(); });
onlyMine.addEventListener("change", () => { closePop(); render(); });

Session.mountAccount($("account"), [Session.LINKS.search, Session.LINKS.heights, Session.LINKS.newsletters, Session.LINKS.site, Session.LINKS.admin, Session.LINKS.map, Session.LINKS.divers, Session.LINKS.help]);
Session.onChange(user => {
  const member = !!user?.can.view_selections;
  picksEl.hidden = !member;
  gateEl.hidden = member;
  $("structure-name").textContent = member ? `· ${user.structure.name}` : "";
  document.body.classList.toggle("read-only", member && !user.can.pick);
  picks = [];
  members = null;
  month = selectedDay = null;
  if (!user) {
    gateEl.innerHTML = `Connectez-vous pour voir les créneaux choisis par votre structure. <button type="button" class="btn-primary" id="gate-login">Se connecter</button>`;
    $("gate-login").addEventListener("click", () => Session.openLogin());
    return;
  }
  if (!member) {
    gateEl.textContent = `Le compte « ${user.display_name} » n'est rattaché à aucune structure : il n'a pas de créneaux choisis.`;
    return;
  }
  $("picks-hint").textContent = user.can.pick
    ? "Liste commune à la structure. Les heures sont celles calculées au moment du choix. Retirer un créneau le rend de nouveau disponible dans la recherche. « + Créneau personnalisé » ajoute un créneau à l'heure de votre choix, en dehors des étales proposées."
    : "Liste commune à la structure : inscrivez-vous sur les créneaux qui vous intéressent. Seuls ses administrateurs choisissent les créneaux. Les heures sont celles calculées au moment du choix." +
      (user.can.manage_registrations ? " « + Inscrire… » inscrit d'autres membres de la structure." : "");
  renderCaciNote(user);
  load();
  handlePaymentReturn();
});
Session.init();

// ---- Courants de marée aux sites du port (atlas du SHOM) ----

const COMPASS = ["N", "NE", "E", "SE", "S", "SO", "O", "NO"];
const compass = deg => COMPASS[Math.round(deg / 45) % 8];
const fmtKnots = k => k.toFixed(1).replace(".", ",");
const arrow = (deg, size = 14) => `<svg class="cur-arrow" width="${size}" height="${size}" viewBox="-10 -10 20 20" aria-hidden="true">
  <path d="M0 8V-7M-5-2 0-8 5-2" transform="rotate(${deg})"/></svg>`;

// Vitesse au fil de la période (toutes les 15 min), repère de l'étale, direction toutes les demi-heures
const minutesOf = (hhmm, base) => {
  const m = Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
  return base != null && m < base - 360 ? m + 1440 : m;   // passage de minuit
};

function currentChart(s, mark) {
  const W = 420, H = 140, L = 30, R = 8, T = 22, B = 20;
  const pts = s.series;
  const m0 = minutesOf(pts[0].time);
  const span = Math.max(15, minutesOf(pts[pts.length - 1].time, m0) - m0);
  const x = hhmm => L + ((minutesOf(hhmm, m0) - m0) * (W - L - R)) / span;
  const top = Math.max(1, Math.ceil(Math.max(...pts.map(q => q.knots)) * 2) / 2);
  const y = k => T + (H - T - B) * (1 - k / top);
  const line = pts.map((q, i) => `${i ? "L" : "M"}${x(q.time).toFixed(1)} ${y(q.knots).toFixed(1)}`).join("");
  const area = `${line}L${x(pts[pts.length - 1].time).toFixed(1)} ${y(0)}L${L} ${y(0)}Z`;
  const out = [];
  for (let k = 0; k <= top + 1e-9; k += top > 2 ? 1 : 0.5) {
    out.push(`<line class="cur-grid" x1="${L}" x2="${W - R}" y1="${y(k)}" y2="${y(k)}"/>
      <text class="cur-tick" x="${L - 4}" y="${y(k) + 3.5}" text-anchor="end">${fmtKnots(k)}</text>`);
  }
  out.push(`<path class="cur-area" d="${area}"/><path class="cur-line" d="${line}"/>`);
  for (const q of pts) {
    if (q.time.endsWith(":00")) {
      out.push(`<text class="cur-tick" x="${x(q.time)}" y="${H - 5}" text-anchor="middle">${Number(q.time.slice(0, 2))} h</text>`);
    }
    if (q.time.endsWith(":00") || q.time.endsWith(":30")) {
      out.push(`<g transform="translate(${x(q.time).toFixed(1)} 9) rotate(${q.direction})"><title>${q.time} : ${fmtKnots(q.knots)} nd vers ${compass(q.direction)}</title><path class="cur-dir" d="M0 6V-6M-3.5-2 0-6 3.5-2"/></g>`);
    }
  }
  if (mark) out.push(`<line class="cur-mark" x1="${x(mark)}" x2="${x(mark)}" y1="${T - 4}" y2="${y(0)}"/>`);
  out.push(`<circle class="cur-slack-dot" cx="${x(s.slack.time)}" cy="${y(s.slack.knots)}" r="4"><title>Étale de courant ${s.slack.time}</title></circle>`);
  return `<svg class="cur-chart" viewBox="0 0 ${W} ${H}" role="img"
      aria-label="Courant de ${pts[0].time} à ${pts[pts.length - 1].time}, au plus ${fmtKnots(s.max.knots)} nœuds">${out.join("")}</svg>`;
}

function siteCurrentBlock(s, mark) {
  const name = `<h3>${esc(s.site.name)}</h3>${s.site.notes ? `<p class="dialog-hint">${esc(s.site.notes)}</p>` : ""}`;
  if (!s.available) {
    return `<section class="cur-site" data-site-id="${s.site.id}">${name}<p class="dialog-hint">Courant inconnu pour ce créneau : ${esc(s.reason || "raison inconnue")}.</p></section>`;
  }
  return `<section class="cur-site" data-site-id="${s.site.id}">${name}
    <p class="cur-summary">
      <span><b>Étale de courant</b> ${s.slack.time} <span class="muted">(${fmtKnots(s.slack.knots)} nd)</span></span>
      <span><b>Plus fort</b> ${s.max.time} : ${fmtKnots(s.max.knots)} nd ${arrow(s.max.direction)} ${compass(s.max.direction)}</span>
    </p>
    ${currentChart(s, mark)}
  </section>`;
}

// Petite carte : le port du créneau (s'il y en a un) et les sites de la structure, nommés
function sitesMap(el, data) {
  if (!el) return;
  const map = Carte.create(el);
  const points = [];
  if (data.port_position) {
    Carte.portMarker({ name: data.port, latitude: data.port_position.lat, longitude: data.port_position.lon }).addTo(map);
    points.push([data.port_position.lat, data.port_position.lon]);
  }
  const labels = data.sites.length <= 8;   // noms affichés en permanence tant qu'ils restent lisibles
  for (const s of data.sites) {
    const m = Carte.siteMarker(s.site, { color: s.available ? Carte.COLORS.current : Carte.COLORS.site });
    if (labels) m.unbindTooltip().bindTooltip(esc(s.site.name), { permanent: true, direction: "right", offset: [8, 0], className: "map-label" });
    // pastille : lien vers le graphique du site, plus bas dans la fenêtre
    const summary = s.available ? `max ${fmtKnots(s.max.knots)} nd à ${s.max.time}` : "courant inconnu";
    m.bindPopup(`<strong>${esc(s.site.name)}</strong><br><span class="muted">${summary}</span><br>
      <button type="button" class="link-button" data-goto-site="${s.site.id}">${s.available ? "Voir le graphique des courants" : "Voir le détail"} ↓</button>`);
    m.addTo(map);
    points.push([s.site.lat, s.site.lon]);
  }
  Carte.fit(map, points, { zoom: 13, maxZoom: 14 });
  Carte.refresh(map);
  el.addEventListener("click", e => {
    const btn = e.target.closest("[data-goto-site]");
    if (!btn) return;
    const section = el.closest("dialog").querySelector(`.cur-site[data-site-id="${btn.dataset.gotoSite}"]`);
    if (!section) return;
    map.closePopup();
    section.scrollIntoView({ behavior: "smooth", block: "start" });
    section.classList.remove("cur-site-focus");
    void section.offsetWidth;            // relance l'animation de surbrillance
    section.classList.add("cur-site-focus");
  });
}

async function openCurrents(p) {
  const d = document.createElement("dialog");
  d.className = "account-dialog currents-dialog";
  const what = p.water ? "Plage de hauteur d'eau" : p.custom ? "Créneau" : `Étale de ${p.kind === "PM" ? "pleine" : "basse"} mer de ${p.time}`;
  d.innerHTML = `
    <form method="dialog">
      <h2>Courants · ${esc(p.port)}</h2>
      <p class="dialog-hint">${what} le ${esc(formatLong(p.date))}${p.note ? ` (${esc(p.note)})` : ""}.</p>
      <div class="cur-body"><p class="dialog-hint">Chargement…</p></div>
      <div class="dialog-actions"><button type="submit" class="btn-primary">Fermer</button></div>
    </form>`;
  document.body.append(d);
  d.addEventListener("close", () => d.remove());
  d.showModal();
  const body = d.querySelector(".cur-body");
  try {
    const data = await Session.api(`/api/selections/${p.id}/currents`);
    const sites = data.sites;
    if (!data.period || !sites.length) {
      body.innerHTML = `<p class="dialog-hint">Aucun site de plongée pour ce créneau.</p>`;
      return;
    }
    body.innerHTML = `
      <p class="dialog-hint">De ${data.period.start} à ${data.period.end}${data.period.mark ? `, autour de l'étale (trait pointillé)` : ""}.
        Vitesse en nœuds ; les flèches indiquent où porte le courant ; le point marque l'étale de courant.</p>
      ${typeof L === "undefined" ? "" : `<div class="map map-small" role="region" aria-label="Carte des sites du port"></div>`}
      ${sites.map(s => siteCurrentBlock(s, data.period.mark)).join("")}
      <p class="cur-source">Indicatif : courant de surface d'un modèle, hors vent et houle ; à n'utiliser qu'en complément des documents nautiques officiels. ${esc(data.attribution)}</p>`;
    sitesMap(body.querySelector(".map-small"), data);
  } catch (e) {
    body.innerHTML = `<p class="dialog-error">${esc(e.message)}</p>`;
  }
}

picksEl.addEventListener("click", e => {
  const btn = e.target.closest("button[data-act=currents]");
  if (!btn) return;
  const p = picks.find(x => x.id === holderId(btn));
  if (p) openCurrents(p);
});
