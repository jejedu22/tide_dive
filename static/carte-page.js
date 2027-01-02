// Page « Carte » : tous les ports (ceux de la recherche), ouverts à tous, et, pour un membre, les sites de plongée de
// sa structure classés pour le jour choisi : clarté de l'eau attendue, créneau du jour, ou bouton pour en proposer un.

const esc = Carte.esc;
const $ = id => document.getElementById(id);
const narrow = matchMedia("(max-width: 1000px)");
const LEVELS = {
  good: { label: "Favorable", mark: "✓", color: "#0b6b4c" },
  unsure: { label: "Incertain", mark: "~", color: "#33474f" },
  risk: { label: "Risque trouble", mark: "!", color: "#b0460c" },
};
const USUAL = { clear: "eau habituellement claire", medium: "clarté habituelle moyenne", turbid: "eau habituellement trouble" };
const KINDS = { PM: "Pleine mer", BM: "Basse mer" };

const fmtCoord = v => v.toFixed(4).replace(".", ",");
const isoDay = d => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Paris" }).format(d);
const today = isoDay(new Date());
const addDays = (iso, n) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const dayLabel = (iso, opts) => new Date(`${iso}T12:00:00`).toLocaleDateString("fr-FR", opts);
const longDay = iso => dayLabel(iso, { weekday: "long", day: "numeric", month: "long" });
const capital = t => t[0].toUpperCase() + t.slice(1);

const query = new URLSearchParams(location.search);
const days = Array.from({ length: 7 }, (_, i) => addDays(today, i));
let day = days.includes(query.get("jour")) ? query.get("jour") : today;
let selected = Number(query.get("site")) || null;
let map, ports = [], sites = [], picks = [];
let clarity = null;                       // réponse de /api/site-clarity, quand elle est connue
const markers = new Map();                // "port:id" / "site:id" → marqueur

// ---- Données d'un site pour un jour ----

const outlook = (s, d = day) => clarity?.sites.find(x => x.id === s.id)?.days[d] ?? null;
const covers = (p, d) => p.date <= d && d <= (p.end_date || p.date);
const byWhen = (a, b) => (a.date + a.rdv.time).localeCompare(b.date + b.rdv.time);
const slotsOf = s => picks.filter(p => p.site?.id === s.id && !p.cancelled);

function ranked() {
  const rank = s => outlook(s)?.rank ?? Infinity;
  const busy = s => (slotsOf(s).some(p => covers(p, day)) ? 0 : 1);
  return [...sites].sort((a, b) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b)) || busy(a) - busy(b) || a.name.localeCompare(b.name, "fr"));
}

function distanceKm(s, p) {
  const rad = Math.PI / 180, x = (p.longitude - s.lon) * Math.cos((p.latitude + s.lat) / 2 * rad);
  return Math.hypot(x, p.latitude - s.lat) * 111.2;
}
// Port de marée d'un site : celui de la structure s'il est proche, sinon le plus proche
function portOf(s) {
  const home = ports.find(p => p.id === Session.user?.structure?.default_port_id);
  if (home && distanceKm(s, home) <= 40) return home;
  return ports.reduce((best, p) => (!best || distanceKm(s, p) < distanceKm(s, best) ? p : best), null);
}

// ---- Colonne des sites ----

function slotLine(p, dated) {
  const count = `${p.confirmed_count}${p.max_registrations != null ? `/${p.max_registrations}` : ""} inscrit${(p.max_registrations ?? p.confirmed_count) > 1 ? "s" : ""}`;
  const info = [p.note && esc(p.note), count, p.registered && (p.my_status === "waiting" ? "vous êtes en attente" : "vous êtes inscrit")].filter(Boolean);
  return `<div class="site-slot"><b>${dated ? `${capital(dayLabel(p.date, { weekday: "short", day: "numeric", month: "short" }))}, ` : ""}RDV ${esc(p.rdv.time)}
      <small>${info.join(", ")}</small></b>
    <a class="${dated ? "btn-secondary" : "btn-primary"}" href="mes-creneaux.html#creneau-${p.id}"
      aria-label="Voir le créneau du ${esc(longDay(p.date))}, RDV ${esc(p.rdv.time)}">Voir</a></div>`;
}

function siteDetails(s) {
  const cur = s.current
    ? `Courant : atlas ${esc(s.current.atlas.replace(/\s*\(.*\)$/, ""))}, port de référence ${esc(s.current.ref_port || "?")}`
    : esc(s.current_status || "Courant non disponible");
  const o = outlook(s);
  return `${o ? `<p>Houle au large jusqu'à ${String(o.wave_max_7d).replace(".", ",")} m sur 7 jours</p>` : ""}
    ${s.notes ? `<p>${esc(s.notes)}</p>` : ""}<p>${fmtCoord(s.lat)}, ${fmtCoord(s.lon)}<br>${cur}</p>
    <p><button type="button" class="link-button" data-act="locate">Voir sur la carte</button></p>`;
}

function siteRow(s) {
  const o = outlook(s), all = slotsOf(s).sort(byWhen);
  const now = all.filter(p => covers(p, day)), next = now.length ? null : all.find(p => p.date > day);
  const reason = o ? capital([...o.reasons, USUAL[s.clarity]].filter(Boolean).join(", ")) : clarity?.sites.find(x => x.id === s.id)?.reason;
  const can = Session.user.can.pick;
  return `<li class="site-row${s.id === selected ? " on" : ""}" data-id="${s.id}">
    <div class="site-top"><h3><button type="button" data-act="select" aria-expanded="${s.id === selected}">${esc(s.name)}</button></h3>
      ${o ? `<span class="slot-clarity clarity-${o.level}">${LEVELS[o.level].label}</span>` : ""}</div>
    ${reason ? `<p>${esc(capital(reason))}</p>` : ""}
    ${s.id === selected ? siteDetails(s) : ""}
    ${now.map(p => slotLine(p, false)).join("")}${next ? slotLine(next, true) : ""}
    ${now.length || (next && !can) ? "" : `<div class="site-slot"><b>${next ? "" : "Aucun créneau"}</b>${can
      ? `<button type="button" class="btn-secondary" data-act="propose" aria-label="Proposer un créneau : ${esc(s.name)}">Proposer</button>` : ""}</div>`}
  </li>`;
}

function renderDays() {
  $("days-title").textContent = clarity ? "Clarté de l'eau attendue" : "Choisir un jour";
  $("days-list").innerHTML = days.map(d => `<button type="button" data-day="${d}" aria-pressed="${d === day}" aria-label="${longDay(d)}">
    <span>${dayLabel(d, { weekday: "short" })}</span> <span>${dayLabel(d, { day: "numeric" })}</span></button>`).join("");
}

function renderWeek(list) {
  $("week").hidden = !clarity;
  if (!clarity) return;
  $("clarity-table").innerHTML = `
    <thead><tr><th scope="col">Site</th>${days.map(d => `<th scope="col">${dayLabel(d, { weekday: "short" })}<br>${dayLabel(d, { day: "numeric" })}</th>`).join("")}</tr></thead>
    <tbody>${list.map(s => `<tr data-id="${s.id}"><th scope="row">${esc(s.name)}</th>${days.map(d => {
      const o = outlook(s, d);
      return !o ? `<td class="muted">–</td>` : `<td><button type="button" class="clarity-cell clarity-${o.level}" data-cell="${d}"
        aria-pressed="${d === day && s.id === selected}" aria-label="${esc(s.name)}, ${longDay(d)} : ${LEVELS[o.level].label}">${LEVELS[o.level].mark}</button></td>`;
    }).join("")}</tr>`).join("")}</tbody>`;
}

let tideTurn = 0;
async function renderTides() {
  const turn = ++tideTurn, sub = $("sites-sub");
  const intro = clarity ? `Sites classés pour le ${dayLabel(day, { day: "numeric", month: "long" })}, du plus prometteur au moins bon.`
    : `${capital(longDay(day))}.`;
  if (sub.dataset.day !== day) sub.textContent = intro;
  const port = portOf(sites[0]);
  if (!port) { sub.textContent = intro; return; }
  const r = await Session.api(`/api/ports/${port.id}/tides?start=${day}&end=${day}`).catch(() => null);
  if (turn !== tideTurn) return;
  const t = (r?.tides || []).filter(x => x.time >= "07:00" && x.time <= "21:00");
  const coef = t.find(x => x.coefficient != null)?.coefficient;
  sub.textContent = intro + (t.length ? ` ${capital(t.map(x => `${KINDS[x.kind].toLowerCase()} ${x.time}`).join(", "))}${coef != null ? `, coef ${coef}` : ""} à ${port.name}.` : "");
  sub.dataset.day = day;
}

function render() {
  const list = ranked();
  const near = day === today ? "aujourd'hui" : day === addDays(today, 1) ? "demain" : dayLabel(day, { weekday: "long" });
  $("sites-title").textContent = `Où plonger ${near}\u00a0?`;
  $("site-list").innerHTML = list.map(siteRow).join("");
  const loose = picks.filter(p => !p.site && !p.cancelled && covers(p, day)).sort(byWhen);
  $("other-slots").hidden = !loose.length;
  $("other-slots").innerHTML = `Aussi ce jour-là, sans site précisé : ${loose.map(p =>
    `<a href="mes-creneaux.html#creneau-${p.id}">${esc(p.note || p.type.label)}, RDV ${esc(p.rdv.time)}</a>`).join(" · ")}`;
  $("clarity-note").hidden = !clarity;
  renderDays();
  renderWeek(list);
  renderTides();
  for (const s of sites) {
    const o = outlook(s), m = markers.get(`site:${s.id}`), on = s.id === selected;
    m.setStyle({
      fillColor: o ? LEVELS[o.level].color : s.current ? Carte.COLORS.current : Carte.COLORS.site,
      color: on ? "#06d6a0" : "white", weight: on ? 5 : 3,
    });
    m.setTooltipContent(`<b>${esc(s.name)}</b>${o ? LEVELS[o.level].label : ""}`);
  }
  $("map-legend").innerHTML = Carte.legend(clarity ? [...Object.values(LEVELS).map(l => [l.color, l.label.toLowerCase()])] : undefined);
  placeLabels(list);
  const q = new URLSearchParams();
  if (day !== today) q.set("jour", day);
  if (selected) q.set("site", selected);
  history.replaceState(null, "", location.pathname + (q.size ? `?${q}` : ""));   // « retour » depuis un créneau revient à ce jour
}

// Étiquettes des sites : celles qui en recouvriraient une autre (site choisi, puis les mieux classés) sont masquées
function placeLabels(list = ranked()) {
  const kept = [];
  for (const s of [...list].sort((a, b) => (b.id === selected) - (a.id === selected))) {
    const el = markers.get(`site:${s.id}`).getTooltip()?.getElement();
    if (!el) continue;
    const r = el.getBoundingClientRect();
    const hit = kept.some(k => r.left < k.right && r.right > k.left && r.top < k.bottom && r.bottom > k.top);
    el.classList.toggle("off", hit);
    if (!hit) kept.push(r);
  }
}

// ---- Gestes ----

const rowOf = id => $("site-list").querySelector(`[data-id="${id}"]`);

function select(id, { pan = true, scroll = false } = {}) {
  selected = id;
  render();
  if (!id) return;
  const m = markers.get(`site:${id}`);
  if (pan && !narrow.matches) map.setView(m.getLatLng(), Math.max(map.getZoom(), 11));
  if (scroll) rowOf(id).scrollIntoView({ behavior: "smooth", block: "nearest" });
}

$("days-list").addEventListener("click", e => {
  const d = e.target.closest("[data-day]")?.dataset.day;
  if (!d) return;
  day = d;
  render();
  $("days-list").querySelector(`[data-day="${d}"]`).focus();
});

$("site-list").addEventListener("click", e => {
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (!act) return;
  const id = Number(e.target.closest("[data-id]").dataset.id);
  if (act === "propose") { openPropose(sites.find(s => s.id === id)); return; }
  if (act === "locate") {
    map.setView(markers.get(`site:${id}`).getLatLng(), 13);
    $("map").scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }
  select(selected === id ? null : id);
  rowOf(id).querySelector("[data-act=select]").focus({ preventScroll: true });
});

$("clarity-table").addEventListener("click", e => {
  const cell = e.target.closest("[data-cell]");
  if (!cell) return;
  const id = Number(cell.closest("tr").dataset.id);
  day = cell.dataset.cell;
  select(id);
  $("clarity-table").querySelector(`[data-id="${id}"] [data-cell="${day}"]`).focus();
});

$("places").addEventListener("click", e => {
  const m = markers.get(e.target.closest("[data-go]")?.dataset.go);
  if (!m) return;
  map.setView(m.getLatLng(), 12);
  m.openPopup();
  if (narrow.matches) $("map").scrollIntoView({ behavior: "smooth", block: "center" });
});

// ---- Proposer un créneau sur un site (droit de choisir les créneaux) ----

async function openPropose(site) {
  let types;
  try {
    types = (await Session.api("/api/slot-types")).filter(t => t.active !== false);
  } catch (err) { $("status").textContent = err.message; return; }
  if (!types.length) {
    $("status").textContent = "Créez d'abord un type de créneau (administration → Types de créneaux).";
    return;
  }
  const at = day, port = portOf(site), places = Session.user.structure.default_max_registrations ?? "";
  const other = `mes-creneaux.html?nouveau=${at}&site=${site.id}`;
  Session.openForm({
    title: `Proposer un créneau : ${site.name}`,
    intro: `<p class="dialog-hint">${esc(capital(longDay(at)))}. Choisissez l'étale ; l'heure du RDV suit le délai de votre structure.</p>`,
    fields: [],
    extra: `
      ${ports.length ? `<label>Marée au port de <select name="port_id">${ports.map(p =>
        `<option value="${p.id}"${p === port ? " selected" : ""}>${esc(p.name)}</option>`).join("")}</select></label>` : ""}
      <div class="tide-choice" role="radiogroup" aria-label="Étale"></div>
      <label>Type <select name="type_id">${types.map(t => `<option value="${t.id}">${esc(t.label)}</option>`).join("")}</select></label>
      <label>Intitulé <span class="field-hint">(facultatif)</span><input type="text" name="note" maxlength="80"></label>
      <label>Places <span class="field-hint">(vide : illimité)</span>
        <input type="number" name="max_registrations" min="1" max="500" step="1" inputmode="numeric" value="${places}"></label>
      <p class="dialog-hint"><a href="${other}">Autre heure, sans étale…</a></p>`,
    submitLabel: "Ajouter le créneau",
    setup(form) {
      const box = form.querySelector(".tide-choice");
      let turn = 0;
      const loadTides = async () => {
        const mine = ++turn;
        box.innerHTML = `<p class="dialog-hint">Chargement des étales…</p>`;
        let html;
        try {
          const q = new URLSearchParams({ port_id: form.port_id.value, start: at, end: at, max_coefficient: 120, daylight: "none" });
          const found = (await Session.api(`/api/dive-windows?${q}`)).results;
          const now = at === today ? new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris" }) : "";
          const open = found.filter(r => !r.unavailable && r.time > now);
          const free = open.find(r => r.time >= "09:00" && r.time <= "18:00") || open[0];     // en journée, d'abord
          html = found.map(r => `<label><input type="radio" name="ts_utc" value="${esc(r.ts_utc)}"${r.unavailable ? " disabled" : r === free ? " checked" : ""}>
            <span>${KINDS[r.kind]} ${esc(r.time)}${r.coefficient != null ? `, coef ${Math.round(r.coefficient)}` : ""}${r.rdv ? ` · RDV ${esc(r.rdv.time)}` : ""}${
            r.unavailable ? " · structure indisponible" : ""}</span></label>`).join("")
            || `<p class="dialog-hint">Aucune étale connue à ce port pour cette date.</p>`;
        } catch (err) { html = `<p class="dialog-hint">${esc(err.message)}</p>`; }
        if (mine === turn) box.innerHTML = html;
      };
      if (!form.port_id) { box.innerHTML = `<p class="dialog-hint">Aucun port : utilisez « Autre heure ».</p>`; return; }
      form.port_id.addEventListener("change", loadTides);
      loadTides();
    },
    async onSubmit(v) {
      if (!v.ts_utc) throw new Error("Choisissez une étale, ou « Autre heure, sans étale… ».");
      const p = await Session.api("/api/selections", {
        method: "POST",
        body: {
          port_id: Number(v.port_id), ts_utc: v.ts_utc, type_id: Number(v.type_id), site_id: site.id, note: v.note.trim() || null,
          max_registrations: v.max_registrations.trim() === "" ? null : Number(v.max_registrations),
        },
      });
      picks.push(p);
      selected = site.id;
      render();
      $("status").textContent = `Créneau ajouté : ${site.name}, ${longDay(p.date)}, RDV ${p.rdv.time}.`;
    },
  });
}

// ---- Démarrage ----

async function init() {
  const status = $("status"), user = Session.user;
  map = Carte.create($("map"), { buttons: true });
  $("map-legend").innerHTML = Carte.legend();
  try {
    [ports, sites, picks] = await Promise.all([
      Session.api("/api/ports"), Session.api("/api/dive-sites"),
      user?.can.view_selections ? Session.api("/api/selections?upcoming=true") : [],
    ]);
  } catch (e) {
    status.textContent = `Carte non chargée : ${e.message}`;
    return;
  }
  for (const p of ports) {
    markers.set(`port:${p.id}`, Carte.portMarker(p).setRadius(sites.length ? 6 : 8).bindPopup(`<strong>${esc(p.name)}</strong>`).addTo(map));
  }
  for (const s of sites) {
    const m = Carte.siteMarker(s).setRadius(10).unbindTooltip()
      .bindTooltip(esc(s.name), { permanent: true, direction: "right", offset: [12, 0], className: "site-label" }).addTo(map);
    m.on("click", () => select(s.id, { pan: false, scroll: true }));
    markers.set(`site:${s.id}`, m);
  }
  $("ports").open = !sites.length;
  $("ports").querySelector("summary").textContent = `Ports (${ports.length})`;
  $("places").innerHTML = ports.map(p => `<button type="button" class="link-button" data-go="port:${p.id}">${esc(p.name)}</button>`).join("")
    || `<p class="muted">Aucun port.</p>`;

  if (!sites.length) {
    const structure = user?.structure;
    $("no-sites").hidden = false;
    $("no-sites").textContent = !user ? "Connectez-vous pour voir les sites de plongée de votre structure."
      : !structure ? "Votre compte n'est rattaché à aucune structure : pas de sites de plongée."
      : !user.can.currents ? "Les sites de plongée ne sont pas activés pour votre structure."
      : `Aucun site de plongée pour ${structure.name} : ses administrateurs les ajoutent dans Administration → Sites de plongée.`;
    Carte.fit(map, ports.map(p => [p.latitude, p.longitude]), { zoom: 12, maxZoom: 12 });
    return;
  }
  if (!sites.some(s => s.id === selected)) selected = null;
  $("sites").hidden = $("days").hidden = false;
  render();
  // place pour les étiquettes à droite et, sur grand écran, pour le choix du jour en bas
  const points = sites.map(s => [s.lat, s.lon]);
  if (points.length === 1) map.setView(points[0], 12);
  else map.fitBounds(L.latLngBounds(points), { paddingTopLeft: [30, 70], paddingBottomRight: narrow.matches ? [120, 30] : [170, 150], maxZoom: 12 });
  map.on("zoomend resize", () => placeLabels());
  placeLabels();

  const data = await Session.api("/api/site-clarity").catch(() => null);   // facultatif
  if (!data?.enabled || !data.sites.some(s => Object.keys(s.days).length)) return;
  clarity = data;
  $("clarity-source").textContent = data.attribution;
  render();
}

Session.mountAccount($("account"));
// la session d'abord : les sites dépendent de la structure du compte (connexion ou changement de structure :
// la page se recharge)
Session.init().then(() => {
  init();
  Session.onChange(() => location.reload());
});
