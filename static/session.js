// Session utilisateur partagée par les pages :
// appels API JSON, connexion/déconnexion, mot de passe oublié, profil,
// changement de mot de passe (y compris forcé après un mot de passe provisoire),
// liste de contrôle de la politique de mot de passe, encart « compte » de l'en-tête.

// Thème choisi sur cet appareil (« Auto » : celui du système) ; appliqué dès le chargement du script
const THEMES = { auto: "Auto", light: "Clair", dark: "Sombre" };
function currentTheme() {
  try { return localStorage.getItem("theme") || "auto"; } catch { return "auto"; }
}
// « Auto » est résolu ici (clair ou sombre, comme le système) : la feuille de style n'a qu'un jeu de règles
// pour le mode sombre, et la page suit un changement du système en direct
const systemDark = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
function applyTheme(theme) {
  const dark = theme === "dark" || (theme === "auto" && systemDark && systemDark.matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}
applyTheme(currentTheme());
if (systemDark) systemDark.addEventListener("change", () => applyTheme(currentTheme()));

// Couleurs de la structure (app/theme.py) : couleur principale (en-tête, titres de tableaux) et d'accent (boutons).
// Celles de la structure active du membre connecté, ou de la structure d'une page publique ; gardées sur l'appareil
// pour être appliquées dès le chargement de la page suivante (pas d'éclair aux couleurs de Calendive).
const DEFAULT_COLORS = { primary: "#073b4c", accent: "#06d6a0" };
function applyColors(colors) {
  const c = colors && /^#[0-9a-f]{6}$/.test(colors.primary || "") && /^#[0-9a-f]{6}$/.test(colors.accent || "") ? colors : null;
  const root = document.documentElement.style;
  if (c) { root.setProperty("--brand", c.primary); root.setProperty("--teal", c.accent); }
  else { root.removeProperty("--brand"); root.removeProperty("--teal"); }
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.content = (c || DEFAULT_COLORS).primary;
}
// Logo du club à côté de celui de Calendive, dans l'en-tête (membres connectés, pages publiques de la structure)
function showClubLogo(structure) {
  const brandLogo = document.querySelector("header .brand > .logo");
  if (!brandLogo) return;
  let img = document.getElementById("club-header-logo");
  if (!img) {
    img = document.createElement("img");
    img.id = "club-header-logo";
    img.className = "club-header-logo";
    img.hidden = true;
    brandLogo.after(img);
  }
  img.hidden = !structure?.logo_url;
  if (structure?.logo_url) { img.src = structure.logo_url; img.alt = `Logo de ${structure.name}`; }
  else img.removeAttribute("src");
}
function rememberColors(colors) {
  try {
    if (colors) localStorage.setItem("structure-colors", JSON.stringify(colors));
    else localStorage.removeItem("structure-colors");
  } catch { /* stockage indisponible : les couleurs arrivent avec le compte */ }
}
try { applyColors(JSON.parse(localStorage.getItem("structure-colors") || "null")); } catch { /* rien */ }

// Menu des membres connectés (sur le côté, ou en bas sur téléphone) : sa place est réservée dès le chargement si
// l'appareil était connecté à la page précédente, pour que la page ne se décale pas à l'arrivée du compte.
const NAV_HINT = "member-nav";
function reserveNav(on) {
  document.documentElement.classList.toggle("with-nav", on);
  try { if (on) localStorage.setItem(NAV_HINT, "1"); else localStorage.removeItem(NAV_HINT); } catch { /* sans stockage */ }
}
const navExpected = (() => { try { return localStorage.getItem(NAV_HINT) === "1"; } catch { return false; } })()
  && !!document.getElementById("account");
if (navExpected) reserveNav(true);

const Session = (() => {
  let user = null;
  let colorsFromPage = false;   // page publique d'une structure : ses couleurs, même sans compte
  const listeners = [];
  // complété par /api/auth/config au démarrage
  let config = {
    google: false,
    password_reset: false,
    password_reset_minutes: 60,
    password_policy: { min_length: 12, max_length: 128, classes: [] },
  };

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  const FIELD_LABELS = {
    username: "Identifiant", first_name: "Prénom", last_name: "Nom", email: "Adresse e-mail",
    phone: "Téléphone", password: "Mot de passe", new_password: "Mot de passe",
    structure_name: "Nom de la structure", contact_name: "Votre nom", consent: "Consentement",
  };

  // Message lisible à partir d'une erreur FastAPI (detail texte ou liste de validation)
  function errorMessage(body, res) {
    const d = body && body.detail;
    if (typeof d === "string") return d;
    if (Array.isArray(d) && d.length) {
      const e = d[0];
      const field = e.loc ? e.loc[e.loc.length - 1] : "";
      const msg = String(e.msg || "Données invalides.").replace(/^Value error, /, "");
      if (e.type === "missing") return `${FIELD_LABELS[field] || field} : champ obligatoire.`;
      return msg;
    }
    return `Erreur ${res.status}`;
  }

  async function api(path, { method = "GET", body } = {}) {
    let res;
    try {
      res = await fetch(path, {
        method,
        credentials: "same-origin",
        headers: body !== undefined ? { "Content-Type": "application/json" } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) {     // serveur injoignable (hors connexion) : message lisible plutôt que « Failed to fetch »
      const err = new Error(navigator.onLine === false
        ? "Pas de connexion internet : vérifiez votre réseau, puis réessayez."
        : "Serveur injoignable : vérifiez votre connexion, puis réessayez.");
      err.status = 0;
      throw err;
    }
    if (res.status === 204) return null;
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      if (res.headers.get("X-Password-Change-Required")) init();  // mot de passe provisoire
      if (res.headers.get("X-Totp-Setup-Required")) init();       // double authentification à mettre en place
      const err = new Error(errorMessage(data, res));
      err.status = res.status;
      err.body = data;
      throw err;
    }
    return data;
  }

  function notify() {
    for (const fn of listeners) fn(user);
  }

  function setUser(u) {
    // Mot de passe provisoire : rien d'autre n'est accessible tant qu'il n'est pas changé.
    // Les pages voient un visiteur anonyme derrière le dialogue.
    if (u?.must_change_password && !u.impersonation) {
      user = null;
      notify();
      openPasswordChange({ forced: u });
      return;
    }
    // Super administrateur : double authentification obligatoire, à mettre en place avant tout
    if (u?.totp_setup_required) {
      user = null;
      notify();
      openTotpSetup({ forced: u });
      return;
    }
    user = u;
    // couleurs de la structure active (aucune : celles de Calendive) ; page publique sans compte : laissées à la page
    if (u || !colorsFromPage) {
      const colors = u?.structure?.theme || null;
      applyColors(colors);
      rememberColors(colors);
      showClubLogo(u?.structure);
    }
    renderPreviewBanner(u);
    renderSuperBanner(u);
    renderImpersonationBanner(u);
    loadAnnouncements(u);
    notify();
  }

  // Aperçu d'un super administrateur : bandeau sur toutes les pages, avec le rôle vu et le bouton pour en sortir
  const PREVIEW_ROLE_LABELS = {
    manager: "administrateur de structure", viewer: "membre (visualisation)", none: "compte sans structure",
  };

  function previewLabel(u) {
    const profiles = (u.profiles || []).map(p => ({ gestionnaire: "Gestionnaire", inscriptions: "Inscriptions", creneaux: "Créneaux" })[p] || p);
    return PREVIEW_ROLE_LABELS[u.preview.role] + (profiles.length ? ` + ${profiles.join(", ")}` : "")
      + (u.structure ? ` de ${u.structure.name}` : "");
  }

  // ---- Bandeaux d'annonce (super administrateurs), et structure archivée ----
  const DISMISSED_KEY = "calendive.annonces.masquees";
  const dismissed = () => { try { return JSON.parse(localStorage.getItem(DISMISSED_KEY)) || []; } catch { return []; } };

  async function loadAnnouncements(u) {
    const list = await api("/api/announcements").catch(() => []);
    if (u !== user && user !== null) return;            // un autre compte entre-temps
    const hidden = dismissed();
    const items = list.filter(a => !hidden.includes(a.id)).map(a => ({ closable: true, ...a }));
    if (u?.structure?.archived && !u.is_admin) {
      items.unshift({ id: "archived", level: "warning", closable: false,
        message: `La structure « ${u.structure.name} » est archivée : ses créneaux et son administration ne sont plus accessibles.` });
    }
    let bar = document.getElementById("announce-bar");
    if (!items.length) { bar?.remove(); return; }
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "announce-bar";
      bar.className = "announce-bar";
      const preview = document.getElementById("preview-banner");
      if (preview) preview.after(bar); else document.body.prepend(bar);
      bar.addEventListener("click", e => {
        const id = Number(e.target.closest("[data-dismiss]")?.dataset.dismiss);
        if (!id) return;
        try { localStorage.setItem(DISMISSED_KEY, JSON.stringify([...dismissed(), id].slice(-50))); } catch { /* sans stockage */ }
        e.target.closest(".announce")?.remove();
        if (!bar.children.length) bar.remove();
      });
    }
    bar.innerHTML = items.map(a => `
      <p class="announce announce-${a.level}" role="${a.level === "warning" ? "alert" : "status"}">
        <span>${esc(a.message)}</span>
        ${a.closable ? `<button type="button" class="announce-close" data-dismiss="${a.id}" title="Masquer cette annonce" aria-label="Masquer cette annonce">×</button>` : ""}
      </p>`).join("");
  }

  function renderPreviewBanner(u) {
    let banner = document.getElementById("preview-banner");
    if (!u?.preview) {
      banner?.remove();
      return;
    }
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "preview-banner";
      banner.className = "preview-banner";
      banner.setAttribute("role", "status");
      document.body.prepend(banner);
      banner.addEventListener("click", e => {
        if (e.target.closest("[data-preview=change]")) openPreview();
        if (e.target.closest("[data-preview=stop]")) stopPreview();
      });
    }
    banner.innerHTML = `
      <span><strong>Aperçu</strong> : vous voyez Calendive comme <strong>${esc(previewLabel(u))}</strong>.
        Lecture seule : aucune modification possible.</span>
      <span class="preview-actions">
        <button type="button" class="btn-quiet" data-preview="change">Changer</button>
        <button type="button" class="btn-primary" data-preview="stop">Quitter l'aperçu</button>
      </span>`;
  }

  // Mode super administrateur : désactivé à la connexion (le compte agit comme un membre de sa structure) ; un
  // bandeau rappelle sur toutes les pages qu'il est actif, avec le bouton pour le quitter
  function renderSuperBanner(u) {
    let banner = document.getElementById("super-banner");
    if (!u?.is_admin || u.preview) {
      banner?.remove();
      return;
    }
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "super-banner";
      banner.className = "preview-banner super-banner";
      banner.setAttribute("role", "status");
      document.body.prepend(banner);
      banner.addEventListener("click", e => { if (e.target.closest("[data-super=stop]")) setSuperMode(false); });
    }
    banner.innerHTML = `
      <span><strong>Mode super administrateur activé</strong> : vos actions s'appliquent à toute la plateforme
        (structures, ports, comptes).</span>
      <span class="preview-actions">
        <button type="button" class="btn-primary" data-super="stop">Quitter le mode super admin</button>
      </span>`;
  }

  // « Se connecter en tant que » : un administrateur agit avec le compte d'un membre ; bandeau sur toutes les
  // pages, avec le bouton pour revenir à son propre compte
  function renderImpersonationBanner(u) {
    let banner = document.getElementById("impersonation-banner");
    if (!u?.impersonation) {
      banner?.remove();
      return;
    }
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "impersonation-banner";
      banner.className = "preview-banner impersonation-banner";
      banner.setAttribute("role", "status");
      document.body.prepend(banner);
      banner.addEventListener("click", e => { if (e.target.closest("[data-impersonation=stop]")) stopImpersonation(); });
    }
    const until = new Date(u.impersonation.expires_at).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
    banner.innerHTML = `
      <span><strong>Connecté en tant que ${esc(u.display_name)}</strong>${u.structure ? ` (${esc(u.structure.name)})` : ""}
        par ${esc(u.impersonation.by)}, jusqu'à ${esc(until)}. Vos actions sont inscrites au journal à votre nom.</span>
      <span class="preview-actions">
        <button type="button" class="btn-primary" data-impersonation="stop">Revenir à mon compte</button>
      </span>`;
  }

  async function stopImpersonation() {
    try {
      await api("/api/me/impersonation", { method: "DELETE" });
      location.href = "/admin.html";
    } catch (err) {
      openMessage("Retour à votre compte", `<p>${esc(err.message)}</p>`);
    }
  }

  async function setSuperMode(enabled) {
    try {
      await api("/api/me/super-mode", { method: "PUT", body: { enabled } });
      location.reload();
    } catch (err) {
      openMessage("Mode super administrateur", `<p>${esc(err.message)}</p>`);
    }
  }

  async function stopPreview() {
    try {
      await api("/api/me/preview", { method: "DELETE" });
      location.reload();
    } catch (err) {
      openMessage("Aperçu", `<p>${esc(err.message)}</p>`);
    }
  }

  // « Voir comme… » : le super administrateur choisit le rôle, la structure et les profils de l'aperçu
  async function openPreview() {
    let catalog = [];
    try {
      [catalog] = await Promise.all([
        api("/api/admin/profiles").catch(() => []),
        user?.preview ? null : (structures === null ? loadStructures() : null),
      ]);
    } catch { /* catalogue indisponible : pas de profils proposés */ }
    const list = structures?.length ? structures : (user?.structure ? [user.structure] : []);
    const current = user?.structure?.id;
    const role = user?.preview?.role || "viewer";
    openForm({
      title: "Voir comme…",
      intro: `<p class="dialog-hint">Affichez Calendive comme un autre rôle, pour vérifier ce qu'il voit. L'aperçu est
        <strong>en lecture seule</strong> et ne concerne que ce navigateur ; « Quitter l'aperçu » vous rend vos droits.</p>`,
      fields: [],
      extra: `
        <label>Rôle
          <select name="role">${Object.entries(PREVIEW_ROLE_LABELS).map(([k, label]) =>
            `<option value="${k}"${k === role ? " selected" : ""}>${esc(label[0].toUpperCase() + label.slice(1))}</option>`).join("")}
          </select>
        </label>
        <label class="preview-structure">Structure
          <select name="structure_id">${list.map(st =>
            `<option value="${st.id}"${st.id === current ? " selected" : ""}>${esc(st.name)}</option>`).join("")}
          </select>
        </label>
        <fieldset class="preview-profiles">
          <legend>Profils</legend>
          ${catalog.map(p => `<label class="check" title="${esc(p.description || "")}"><input type="checkbox" name="profiles"
            value="${esc(p.id)}"${user?.profiles?.includes(p.id) && user?.preview ? " checked" : ""}> ${esc(p.label)}
            <span class="muted">— ${esc(p.description || "")}</span></label>`).join("")}
        </fieldset>`,
      submitLabel: "Voir comme ce rôle",
      setup(form) {
        const sync = () => {
          const none = form.role.value === "none";
          form.querySelector(".preview-structure").hidden = none;
          form.querySelector(".preview-profiles").hidden = none || !catalog.length;
        };
        form.role.addEventListener("change", sync);
        sync();
      },
      async onSubmit(values, form) {
        const body = {
          role: values.role,
          structure_id: values.role === "none" || !values.structure_id ? null : Number(values.structure_id),
          profiles: values.role === "none" ? []
            : [...form.querySelectorAll("input[name=profiles]:checked")].map(i => i.value),
        };
        await api("/api/me/preview", { method: "PUT", body });
        location.assign("./");     // page d'arrivée du rôle (créneaux choisis pour un membre)
        return true;
      },
    });
  }

  // Cotisation au club et licence FFESSM (HelloAsso) : état de la saison et paiement en ligne ; proposés seulement si la structure les a réglés
  function openMembership() {
    const m = user?.payments?.membership;
    if (!m) return;
    const lic = m.license;
    const fr = iso => new Date(`${iso}T12:00:00`).toLocaleDateString("fr-FR");
    const eur = cents => `${(cents / 100).toFixed(2).replace(".", ",")} €`;
    const done = (what, s) => `<p>${what} : <strong>à jour</strong> jusqu'au ${fr(s.valid_until)}${s.method === "manual" ? " (enregistrée par le club)" : ""}. Merci !</p>`;
    const parts = [];
    if (m.valid) parts.push(done("Votre cotisation", m));
    else parts.push(`<p>Cotisation de la saison (jusqu'au ${fr(m.season_end)}) : <strong>${m.amount_cents ? eur(m.amount_cents) : "offerte"}</strong>${m.discount_pct
      ? ` <span class="muted">(${eur(m.full_amount_cents)} moins ${m.discount_pct} % de réduction accordée par le club)</span>` : ""}. ${m.required
      ? "Elle est nécessaire pour vous inscrire aux sorties." : "Elle n'est pas obligatoire pour vous inscrire."}</p>`);
    if (lic) {
      if (lic.valid) parts.push(done("Votre licence FFESSM", lic));
      else if (m.valid) parts.push(`<p>Licence FFESSM de la saison : <strong>${eur(lic.amount_cents)}</strong>.</p>`);
      else parts.push(`<p><label class="check"><input type="checkbox" data-with-license> Ajouter la licence FFESSM (${eur(lic.amount_cents)})</label></p>`);
    }
    const toPay = !m.valid || (lic && !lic.valid);
    if (toPay) {
      parts.push(`<p><button type="button" class="btn-primary" data-pay-membership></button></p>
        <p class="dialog-hint">Paiement sécurisé par HelloAsso, directement au profit du club${user.payments.sandbox ? " (<strong>mode test</strong> : aucun vrai paiement)" : ""}. Vous pouvez aussi les régler au club (chèque, espèces) : un administrateur les enregistrera.</p>`);
    }
    openMessage(lic ? "Ma cotisation et licence" : "Ma cotisation", parts.join(""));
    const dlg = document.querySelector("dialog[open]");
    const box = dlg?.querySelector("[data-with-license]");
    const total = () => (m.valid ? 0 : m.amount_cents) + (lic && !lic.valid && (m.valid || box?.checked) ? lic.amount_cents : 0);
    const refresh = () => {
      const b = dlg?.querySelector("[data-pay-membership]");
      if (b) b.textContent = total() ? `Payer ${eur(total())} avec HelloAsso` : "Valider ma cotisation offerte";
    };
    refresh();
    box?.addEventListener("change", refresh);
    dlg?.querySelector("[data-pay-membership]")?.addEventListener("click", async e => {
      e.target.disabled = true;
      try {
        const withLicense = !!lic && !lic.valid && (m.valid || !!box?.checked);
        const r = await api("/api/me/membership/pay", { method: "POST", body: { membership: !m.valid, license: withLicense } });
        if (r.free) { location.reload(); return; }      // cotisation offerte : rien à payer
        location.assign(r.redirect_url);
      } catch (err) {
        openMessage("Ma cotisation", `<p>${esc(err.message)}</p>`);
      }
    });
  }

  async function init() {
    const [me, cfg] = await Promise.all([
      api("/api/auth/me").catch(() => ({ user: null })),
      api("/api/auth/config").catch(() => null),
    ]);
    if (cfg) config = cfg;
    setUser(me.user);
    showGoogleResult();
    return user;
  }

  // Page où envoyer l'utilisateur juste après sa connexion : fonction(user) -> URL ou null.
  // Réglée par la page (la recherche envoie les membres vers leurs créneaux choisis).
  let redirectAfterLogin = null;

  function goAfterLogin(u) {
    const target = redirectAfterLogin?.(u);
    if (target) location.assign(target);  // pas de setUser : inutile de redessiner la page qu'on quitte
    return !!target;
  }

  async function login(username, password) {
    const r = await api("/api/auth/login", { method: "POST", body: { username, password } });
    if (r.totp_required) { openTotpLogin(r.challenge); return; }
    loggedIn(r.user);
  }

  function loggedIn(u) {
    // mot de passe provisoire, double authentification à mettre en place : d'abord l'étape obligatoire
    if (!u.must_change_password && !u.totp_setup_required && goAfterLogin(u)) return;
    setUser(u);
  }

  // Seconde étape de la connexion : code de l'application d'authentification, ou code de secours
  function openTotpLogin(challenge) {
    openForm({
      title: "Double authentification",
      intro: `<p class="dialog-hint">Saisissez le code à 6 chiffres affiché par votre application d'authentification,
        ou l'un de vos codes de secours.</p>`,
      submitLabel: "Valider",
      fields: [{ name: "code", label: "Code", autocomplete: "one-time-code" }],
      setup: f => { f.code.inputMode = "numeric"; f.code.maxLength = 20; },
      onSubmit: async v => {
        try {
          const r = await api("/api/auth/login/totp", { method: "POST", body: { challenge, code: v.code.trim() } });
          loggedIn(r.user);
        } catch (e) {
          if (/expirée/.test(e.message)) { openLogin(); return true; }
          throw e;
        }
      },
    });
  }

  async function logout() {
    await api("/api/auth/logout", { method: "POST" }).catch(() => {});
    setUser(null);
  }

  // ---- Politique de mot de passe ----

  const CLASS_TESTS = {
    lower: c => c !== c.toUpperCase() && c === c.toLowerCase(),
    upper: c => c !== c.toLowerCase() && c === c.toUpperCase(),
    digit: c => /\p{Nd}/u.test(c),
    special: c => !/[\p{L}\p{N}]/u.test(c),
  };

  // Liste de contrôle mise à jour à la frappe ; le serveur revérifie tout
  // (et refuse en plus : nom / e-mail dans le mot de passe, mots de passe courants).
  function passwordChecklist(input, confirm = null) {
    const p = config.password_policy;
    const rules = [
      { label: `${p.min_length} caractères au moins`, test: v => [...v].length >= p.min_length },
      ...p.classes.map(c => ({ label: c.label, test: v => [...v].some(CLASS_TESTS[c.key] || (() => true)) })),
    ];
    if (confirm) rules.push({ label: "confirmation identique", test: v => v !== "" && v === confirm.value });
    const ul = document.createElement("ul");
    ul.className = "pw-rules";
    ul.setAttribute("aria-live", "polite");
    const render = () => {
      const v = input.value;
      ul.innerHTML = rules.map(r => {
        const ok = r.test(v);
        return `<li class="${ok ? "ok" : ""}"><span aria-hidden="true">${ok ? "✓" : "○"}</span> ${esc(r.label)}<span class="visually-hidden">${ok ? " : respecté" : " : manquant"}</span></li>`;
      }).join("");
    };
    input.addEventListener("input", render);
    confirm?.addEventListener("input", render);
    render();
    ul.refresh = render;
    ul.hint = "Évitez d'y mettre votre nom ou votre adresse e-mail.";
    return ul;
  }

  // Mot de passe aléatoire conforme : sans 0/O ni 1/l/I, facile à dicter
  function generatePassword() {
    const pools = ["abcdefghjkmnpqrstuvwxyz", "ABCDEFGHJKLMNPQRSTUVWXYZ", "23456789", "-_!?@#%+="];
    const all = pools.join("");
    const length = Math.max(config.password_policy.min_length + 2, 14);
    const rnd = n => crypto.getRandomValues(new Uint32Array(1))[0] % n;
    const chars = pools.map(p => p[rnd(p.length)]);
    while (chars.length < length) chars.push(all[rnd(all.length)]);
    for (let i = chars.length - 1; i > 0; i--) {
      const j = rnd(i + 1);
      [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    return chars.join("");
  }

  // ---- Dialogues ----

  let dialog = null;

  function ensureDialog() {
    if (dialog) return dialog;
    dialog = document.createElement("dialog");
    dialog.className = "account-dialog";
    document.body.append(dialog);
    dialog.addEventListener("click", e => {
      if (e.target === dialog && !dialog.dataset.locked) dialog.close();
    });
    // Échap : refusé sur un dialogue obligatoire
    dialog.addEventListener("cancel", e => { if (dialog.dataset.locked) e.preventDefault(); });
    return dialog;
  }

  /**
   * fields : [{ name, label, type, autocomplete, required (défaut true), value, hint }]
   * intro / extra : HTML avant / après les champs
   * setup(form) : branchements supplémentaires
   * locked : pas de fermeture par Échap ni clic extérieur ; cancelLabel / onCancel
   */
  function openForm({ title, intro = "", fields, extra = "", submitLabel, onSubmit, setup,
                      locked = false, cancelLabel = "Annuler", onCancel }) {
    const d = ensureDialog();
    d.dataset.locked = locked ? "1" : "";
    d.innerHTML = `
      <form method="dialog" novalidate>
        <h2>${esc(title)}</h2>
        ${intro}
        ${fields.map(f => `
          <label>${esc(f.label)}
            <input name="${f.name}" type="${f.type || "text"}" autocomplete="${f.autocomplete || "off"}"
                   ${f.required === false ? "" : "required"} value="${esc(f.value ?? "")}">
            ${f.hint ? `<small class="field-hint">${esc(f.hint)}</small>` : ""}
          </label>`).join("")}
        ${extra}
        <p class="dialog-error" role="alert"></p>
        <div class="dialog-actions">
          <button type="button" class="btn-quiet" value="cancel">${esc(cancelLabel)}</button>
          <button type="submit" class="btn-primary">${esc(submitLabel)}</button>
        </div>
      </form>`;
    const form = d.querySelector("form");
    const errEl = d.querySelector(".dialog-error");
    d.querySelector("[value=cancel]").addEventListener("click", () => {
      d.close();
      onCancel?.();
    });
    form.addEventListener("submit", async e => {
      e.preventDefault();
      errEl.textContent = "";
      const missing = [...form.querySelectorAll("input[required]")].find(i => !i.value.trim());
      if (missing) {
        errEl.textContent = `${missing.closest("label").firstChild.textContent.trim()} : champ obligatoire.`;
        missing.focus();
        return;
      }
      const values = Object.fromEntries(new FormData(form));
      const btn = form.querySelector("[type=submit]");
      btn.disabled = true;
      try {
        const keepOpen = await onSubmit(values, form);
        // form.isConnected : onSubmit a pu ouvrir un autre dialogue à la place
        // (ex. connexion → changement obligatoire du mot de passe provisoire)
        if (keepOpen !== true && form.isConnected) d.close();
      } catch (err) {
        errEl.textContent = err.message;
      } finally {
        btn.disabled = false;
      }
    });
    setup?.(form);
    if (!d.open) d.showModal();
    form.querySelector("input")?.focus();
    return form;
  }

  function openMessage(title, html) {
    const d = ensureDialog();
    d.dataset.locked = "";
    d.innerHTML = `
      <form method="dialog">
        <h2>${esc(title)}</h2>
        <div class="dialog-message">${html}</div>
        <div class="dialog-actions"><button type="submit" class="btn-primary">OK</button></div>
      </form>`;
    if (!d.open) d.showModal();
    d.querySelector("button").focus();
  }

  function openLogin(prefill = "") {
    openForm({
      title: "Connexion",
      submitLabel: "Se connecter",
      fields: [
        { name: "username", label: "Identifiant ou adresse e-mail", autocomplete: "username", value: prefill },
        { name: "password", label: "Mot de passe", type: "password", autocomplete: "current-password" },
      ],
      extra: (config.google
        ? `<p class="dialog-links"><a class="btn-secondary google-btn" href="/api/auth/google/start?mode=login">Se connecter avec Google</a></p>` : "") +
        `<p class="dialog-links"><button type="button" class="link-btn" data-forgot>Mot de passe oublié ?</button></p>` +
        `<p class="dialog-links">Votre club n'a pas encore de compte ? <a href="demande-structure.html">Demander la création d'une structure</a></p>`,
      onSubmit: v => login(v.username.trim(), v.password),
      setup: form => form.querySelector("[data-forgot]")?.addEventListener("click", () => {
        openForgot(form.username.value.trim());
      }),
    });
  }

  function openForgot(prefill = "") {
    // sans envoi d'e-mails configuré sur le serveur, seul un administrateur peut aider
    if (!config.password_reset) {
      openMessage("Mot de passe oublié",
        `<p>La réinitialisation par e-mail n'est pas disponible : contactez un administrateur de votre structure pour qu'il vous envoie un nouveau lien ou réinitialise votre mot de passe.</p>
         <p><button type="button" class="btn-secondary" data-back-login>Retour à la connexion</button></p>`);
      document.querySelector("dialog[open] [data-back-login]")?.addEventListener("click", () => openLogin(prefill));
      return;
    }
    openForm({
      title: "Mot de passe oublié",
      intro: `<p class="dialog-hint">Indiquez votre identifiant ou votre adresse e-mail : vous recevrez un mot de passe provisoire, à remplacer par le vôtre dès la connexion.</p>`,
      submitLabel: "Recevoir un mot de passe provisoire",
      fields: [{ name: "login", label: "Identifiant ou adresse e-mail", autocomplete: "username", value: prefill }],
      onSubmit: async v => {
        const login = v.login.trim();
        await api("/api/auth/forgot-password", { method: "POST", body: { login } });
        openMessage("E-mail envoyé",
          `<p>Si un compte correspond à « ${esc(login)} », un e-mail contenant un mot de passe provisoire vient de lui être envoyé.</p>
           <p class="dialog-hint">Il est valable ${esc(durationLabel(config.password_reset_minutes))} ; votre mot de passe actuel reste valable en attendant. Pensez à regarder dans les indésirables.</p>
           <p><button type="button" class="btn-secondary" data-back-login>Se connecter</button></p>`);
        document.querySelector("dialog[open] [data-back-login]")?.addEventListener("click", () => openLogin(login));
        return true;  // le dialogue affiche déjà le message
      },
    });
  }

  function durationLabel(minutes = 60) {
    if (minutes % 1440 === 0) return `${minutes / 1440} jour${minutes > 1440 ? "s" : ""}`;
    if (minutes % 60 === 0) return `${minutes / 60} heure${minutes > 60 ? "s" : ""}`;
    return `${minutes} minutes`;
  }

  function attachChecklist(form, inputName = "new_password", confirmName = "confirm") {
    const list = passwordChecklist(form[inputName], form[confirmName]);
    form[inputName].closest("label").after(list);
  }

  // forced : compte dont le mot de passe provisoire doit être changé avant tout
  function openPasswordChange({ forced = null } = {}) {
    openForm({
      title: forced ? "Choisissez votre mot de passe" : "Changer de mot de passe",
      intro: forced
        ? `<p class="dialog-hint">Bonjour ${esc(forced.first_name || forced.username)}, le mot de passe que vous avez utilisé est provisoire : choisissez le vôtre pour continuer.</p>`
        : "",
      submitLabel: "Changer le mot de passe",
      locked: !!forced,
      cancelLabel: forced ? "Se déconnecter" : "Annuler",
      onCancel: forced ? logout : undefined,
      fields: [
        { name: "current_password", label: forced ? "Mot de passe provisoire" : "Mot de passe actuel", type: "password", autocomplete: "current-password" },
        { name: "new_password", label: "Nouveau mot de passe", type: "password", autocomplete: "new-password" },
        { name: "confirm", label: "Confirmation", type: "password", autocomplete: "new-password" },
      ],
      setup: form => attachChecklist(form),
      onSubmit: async v => {
        if (v.new_password !== v.confirm) throw new Error("Les deux saisies diffèrent.");
        await api("/api/me/password", {
          method: "POST",
          body: { current_password: v.current_password, new_password: v.new_password },
        });
        if (forced) loggedIn((await api("/api/auth/me")).user);
      },
    });
  }

  function openProfile() {
    const u = user;
    const form = openForm({
      title: "Mon compte",
      intro: `<p class="dialog-hint">Identifiant : <strong>${esc(u.username)}</strong>${u.structure ? ` · ${esc(u.structure.name)} (${esc(roleLabel(u))})` : ""}</p>`,
      submitLabel: "Enregistrer",
      fields: [
        { name: "first_name", label: "Prénom", autocomplete: "given-name", value: u.first_name },
        { name: "last_name", label: "Nom", autocomplete: "family-name", value: u.last_name },
        { name: "email", label: "Adresse e-mail", type: "email", autocomplete: "email", value: u.email,
          hint: "Sert à la connexion et à la réinitialisation du mot de passe." },
        { name: "phone", label: "Téléphone (facultatif)", type: "tel", autocomplete: "tel", value: u.phone, required: false },
        { name: "current_password", label: "Mot de passe actuel (pour changer d'adresse e-mail)", type: "password",
          autocomplete: "current-password", required: false },
      ],
      extra: `<label class="check" data-newsletters hidden><input type="checkbox" name="newsletters">
                 Recevoir les newsletters de ma structure</label>
               <p class="dialog-links"><button type="button" class="link-btn" data-change-password>Changer de mot de passe</button></p>
               ${config.google ? `<p class="dialog-hint" data-google></p>` : ""}`,
      onSubmit: async (v, f) => {
        const body = { first_name: v.first_name, last_name: v.last_name, email: v.email, phone: v.phone };
        if (v.current_password) body.current_password = v.current_password;
        const saved = (await api("/api/me/profile", { method: "PATCH", body })).user;
        const box = f.newsletters;
        if (!box.closest("label").hidden && box.checked !== (box.dataset.initial === "1")) {
          await api("/api/me/newsletters", { method: "PUT", body: { subscribed: box.checked } });
        }
        setUser(saved);
      },
      setup: f => {
        // abonnement aux newsletters : proposé à un compte rattaché à une structure, avec une adresse
        api("/api/me/newsletters").then(s => {
          if (!s.available || !f.isConnected) return;
          f.newsletters.checked = s.subscribed;
          f.newsletters.dataset.initial = s.subscribed ? "1" : "0";
          f.newsletters.closest("label").hidden = false;
        }).catch(() => {});
        const pwLabel = f.current_password.closest("label");
        const sync = () => { pwLabel.hidden = f.email.value.trim().toLowerCase() === (u.email || ""); };
        f.email.addEventListener("input", sync);
        sync();
        f.querySelector("[data-change-password]").addEventListener("click", () => openPasswordChange());
        if (config.google) showGoogleLink(f.querySelector("[data-google]"));
      },
    });
    if (!u.profile_complete) form.querySelector(".dialog-hint").insertAdjacentHTML(
      "afterend", `<p class="dialog-notice">Complétez votre profil : prénom, nom et adresse e-mail.</p>`);
  }

  // Compte Google lié au compte : état, lier (la connexion passe par Google puis revient ici), délier
  async function showGoogleLink(el) {
    if (!el) return;
    let g;
    try { g = await api("/api/me/google"); } catch { return; }
    if (!el.isConnected) return;
    el.innerHTML = g.linked
      ? `Compte Google lié${g.email ? ` : <strong>${esc(g.email)}</strong>` : ""} — vous pouvez vous connecter avec Google.
         <button type="button" class="link-btn" data-google-unlink>Délier</button>`
      : `Connexion avec Google : <button type="button" class="link-btn" data-google-link>lier mon compte Google</button>
         (ensuite, « Se connecter avec Google » suffira).`;
    // lier : le mot de passe actuel est demandé, puis la page de Google s'ouvre
    el.querySelector("[data-google-link]")?.addEventListener("click", () => openForm({
      title: "Lier mon compte Google",
      intro: `<p class="dialog-hint">Par sécurité, confirmez avec votre mot de passe actuel. Vous choisirez ensuite votre compte Google.</p>`,
      fields: [{ name: "password", label: "Mot de passe actuel", type: "password", autocomplete: "current-password" }],
      submitLabel: "Continuer vers Google",
      onSubmit: async v => {
        const r = await api("/api/me/google/link", { method: "POST", body: { password: v.password } });
        location.assign(r.url);
        return true;            // la fenêtre reste ouverte pendant le départ vers Google
      },
    }));
    el.querySelector("[data-google-unlink]")?.addEventListener("click", async () => {
      try { await api("/api/me/google", { method: "DELETE" }); } catch (e) { el.textContent = e.message; return; }
      showGoogleLink(el);
    });
  }

  // Retour de Google (?google=…) : message, puis l'adresse est nettoyée
  const GOOGLE_RESULTS = {
    linked: "Votre compte Google est lié : vous pouvez maintenant vous connecter avec Google.",
    unknown: "Aucun compte Calendive n'est lié à ce compte Google. Connectez-vous avec votre identifiant et votre mot de passe, puis liez votre compte Google depuis « Mon compte ».",
    taken: "Ce compte Google est déjà lié à un autre compte Calendive.",
    suspended: "Ce compte est suspendu : contactez l'administrateur du site.",
    totp: "Ce compte est protégé par la double authentification : connectez-vous avec votre mot de passe.",
    denied: "Connexion avec Google annulée.",
    expired: "La demande de connexion avec Google a expiré : recommencez.",
    error: "La connexion avec Google a échoué : réessayez, ou utilisez votre mot de passe.",
  };

  function showGoogleResult() {
    const url = new URL(location.href);
    const result = url.searchParams.get("google");
    if (!result) return;
    url.searchParams.delete("google");
    history.replaceState(null, "", url.pathname + url.search + url.hash);
    if (GOOGLE_RESULTS[result]) openMessage("Connexion avec Google", `<p>${esc(GOOGLE_RESULTS[result])}</p>`);
  }

  // ---- Fiche plongeur : niveaux, licence (QR code), certificat médical (CACI) ----

  const fmtDate = iso => (iso ? new Date(iso + "T12:00:00").toLocaleDateString("fr-FR") : "");
  const CACI_STATES = { missing: "aucun", pending: "en attente de validation", valid: "validé", expired: "expiré" };
  let levelsCatalog = null;

  // État du CACI en une ligne (fiche du membre, liste des plongeurs)
  function caciText(c) {
    if (!c || c.state === "missing") return "Aucun certificat médical (CACI) enregistré.";
    const until = `valable jusqu'au ${fmtDate(c.valid_until)}`;
    if (c.state === "expired") return `Certificat du ${fmtDate(c.date)} : expiré (${until}).`;
    if (c.state === "pending") return `Certificat du ${fmtDate(c.date)}, ${until} : en attente de validation par un gestionnaire.`;
    return `Certificat du ${fmtDate(c.date)}, ${until} : validé${c.validated_by ? ` par ${esc(c.validated_by)}` : ""}.`;
  }

  // QR code (SVG) d'une adresse : lien de la licence numérique, à montrer à un encadrant
  function qrSvg(text, cell = 4) {
    if (!text || typeof qrcode === "undefined") return "";
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    return qr.createSvgTag({ cellSize: cell, margin: 2, scalable: true, alt: "QR code de la licence" });
  }

  // le CACI empêche-t-il de s'inscrire (structure qui le vérifie, certificat absent ou expiré) ?
  const caciBlocks = u => !!(u?.structure?.caci_check && ["missing", "expired"].includes(u.caci?.state));

  // bibliothèque QR code (vendor/qrcode, licence MIT) chargée à la demande
  let qrLoading = null;
  function loadQr() {
    if (typeof qrcode !== "undefined") return Promise.resolve();
    qrLoading ??= new Promise(resolve => {
      const sc = document.createElement("script");
      sc.src = "vendor/qrcode/qrcode.js";
      sc.onload = sc.onerror = () => resolve();
      document.head.append(sc);
    });
    return qrLoading;
  }

  async function openDiver() {
    [levelsCatalog] = await Promise.all([
      levelsCatalog ?? api("/api/divers/levels").catch(() => ({ levels: {}, instructor_levels: {} })),
      loadQr(),
    ]);
    const u = user, dv = u.diver || {};
    const opts = (catalog, value) => `<option value="">—</option>` + Object.entries(catalog).map(([k, label]) =>
      `<option value="${k}"${k === value ? " selected" : ""}>${esc(label)}</option>`).join("");
    const today = new Date().toISOString().slice(0, 10);
    const check = u.structure?.caci_check;
    openForm({
      title: "Ma fiche plongeur",
      intro: `<p class="dialog-hint">Vos niveaux, votre licence FFESSM et votre certificat médical (CACI), vus par les
        administrateurs et gestionnaires de votre structure.</p>`,
      submitLabel: "Enregistrer",
      fields: [],
      extra: `
        <label>Niveau de plongeur <select name="diver_level">${opts(levelsCatalog.levels, dv.diver_level)}</select></label>
        <label>Niveau d'encadrement <select name="instructor_level">${opts(levelsCatalog.instructor_levels, dv.instructor_level)}</select></label>
        <label>Autres qualifications <input name="qualifications" maxlength="200" placeholder="ex. Nitrox confirmé, RIFAP, TIV"
          value="${esc(dv.qualifications ?? "")}"></label>
        <label>Numéro de licence FFESSM <input name="licence_number" maxlength="30" placeholder="ex. A-14-123456"
          value="${esc(dv.licence_number ?? "")}"></label>
        <label>Lien du QR code de la licence <input name="licence_url" type="url" maxlength="500" placeholder="https://…"
          value="${esc(dv.licence_url ?? "")}">
          <small class="field-hint">Scannez le QR code de votre licence numérique avec votre téléphone et collez ici l'adresse obtenue :
            un encadrant pourra le scanner depuis l'application.</small></label>
        <div class="licence-qr" data-qr>${dv.licence_url ? qrSvg(dv.licence_url) : ""}</div>
        <fieldset class="caci-box${caciBlocks(u) ? " caci-alert" : ""}">
          <legend>Certificat médical (CACI)</legend>
          <p class="caci-status">${caciText(u.caci)}</p>
          ${check ? `<p class="dialog-hint">Votre structure vérifie le CACI : sans certificat valable le jour de la plongée
            (${u.structure.caci_validity_months} mois à compter de sa date), l'inscription est refusée.</p>` : ""}
          <label>Date du certificat <input name="caci_date" type="date" max="${today}" value="${esc(u.caci?.date ?? "")}">
            <small class="field-hint">Une nouvelle date doit être validée par un gestionnaire de votre structure.</small></label>
        </fieldset>`,
      onSubmit: async v => {
        const body = Object.fromEntries(["diver_level", "instructor_level", "qualifications", "licence_number",
                                         "licence_url", "caci_date"].map(k => [k, v[k] || null]));
        setUser((await api("/api/me/profile", { method: "PATCH", body })).user);
      },
      setup: f => {
        f.licence_url.addEventListener("input", () => {
          const url = f.licence_url.value.trim();
          f.querySelector("[data-qr]").innerHTML = /^https:\/\/\S+$/.test(url) ? qrSvg(url) : "";
        });
      },
    });
  }

  // ---- Sécurité et données du compte : double authentification, sessions, export (RGPD) ----

  const fmtDay = iso => new Date(iso).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" });

  function recoveryCodesHtml(codes) {
    return `<p>Notez ces <strong>codes de secours</strong> et gardez-les en lieu sûr : chacun permet <strong>une</strong>
      connexion si vous n'avez plus votre téléphone. Ils ne seront plus affichés.</p>
      <ol class="recovery-codes">${codes.map(c => `<li><code>${esc(c)}</code></li>`).join("")}</ol>
      <p><a class="btn-secondary btn-small" download="calendive-codes-de-secours.txt"
        href="data:text/plain;charset=utf-8,${encodeURIComponent("Calendive : codes de secours (un usage chacun)\n\n" + codes.join("\n") + "\n")}">Télécharger les codes</a></p>`;
  }

  // forced : super administrateur qui doit la mettre en place pour continuer
  async function openTotpSetup({ forced = null } = {}) {
    let setup;
    try {
      [setup] = await Promise.all([api("/api/me/totp/setup", { method: "POST" }), loadQr()]);
    } catch (e) {
      openMessage("Double authentification", `<p>${esc(e.message)}</p>`);
      return;
    }
    openForm({
      title: forced ? "Activez la double authentification" : "Mettre en place la double authentification",
      intro: `${forced ? `<p class="dialog-hint">Bonjour ${esc(forced.first_name || forced.username)}, la double
          authentification est obligatoire pour les super administrateurs.</p>` : ""}
        <ol class="totp-steps">
          <li>Installez une application d'authentification sur votre téléphone (Google Authenticator, Microsoft
            Authenticator, FreeOTP, Aegis, 2FAS…).</li>
          <li>Scannez ce QR code avec l'application :
            <div class="totp-qr">${qrSvg(setup.uri, 4).replace("QR code de la licence", "QR code de la double authentification")}</div>
            <small class="field-hint">Ou saisissez la clé : <code class="totp-secret">${esc(setup.secret.replace(/(.{4})/g, "$1 ").trim())}</code></small></li>
          <li>Saisissez le code à 6 chiffres qu'elle affiche.</li>
        </ol>`,
      submitLabel: "Activer",
      locked: !!forced,
      cancelLabel: forced ? "Se déconnecter" : "Annuler",
      onCancel: forced ? logout : undefined,
      fields: [{ name: "code", label: "Code affiché par l'application", autocomplete: "one-time-code" }],
      setup: f => { f.code.inputMode = "numeric"; f.code.maxLength = 8; },
      onSubmit: async v => {
        const r = await api("/api/me/totp/enable", { method: "POST", body: { code: v.code.trim() } });
        showRecoveryCodes("Double authentification activée", r.recovery_codes, !!forced);
        return true;
      },
    });
  }

  function showRecoveryCodes(title, codes, afterForced) {
    openMessage(title, recoveryCodesHtml(codes));
    // OK, croix ou Échap : la fenêtre se ferme, le compte est rechargé
    ensureDialog().addEventListener("close", async () => {
      const u = (await api("/api/auth/me")).user;
      if (afterForced) loggedIn(u); else setUser(u);
    }, { once: true });
  }

  // ---- Jetons d'API (app/api_tokens.py) : accès des outils tiers, documentation sur api-docs.html ----
  async function openApiTokens(created = null) {
    let data;
    try {
      data = await api("/api/me/api-tokens");
    } catch (e) {
      openMessage("Jetons d'API", `<p>${esc(e.message)}</p>`);
      return;
    }
    const d = ensureDialog();
    d.dataset.locked = "";
    const when = iso => (iso ? fmtDay(iso) : "—");
    d.innerHTML = `
      <form method="dialog" class="security-dialog api-tokens-dialog">
        <h2>Jetons d'API</h2>
        <p class="dialog-hint">Un jeton permet à un outil (tableur, automate, site du club…) d'utiliser
          l'<a href="api-docs.html" target="_blank" rel="noopener">API de Calendive</a> avec <strong>vos droits</strong>,
          dans la structure active, à raison de ${data.rate_per_min} requêtes par minute au plus. Il ne peut pas toucher
          à votre compte (mot de passe, double authentification…). Ne le confiez qu'à un outil de confiance.</p>
        ${created ? `<section><p class="calendar-ok">Jeton « ${esc(created.name)} » créé. Il n'est affiché
            <strong>qu'une fois</strong> : copiez-le maintenant dans votre outil.</p>
          <div class="calendar-link"><input type="text" readonly value="${esc(created.token)}" aria-label="Jeton d'API">
            <button type="button" class="btn-secondary btn-small" data-copy>Copier</button></div>
          <p class="dialog-hint">En-tête à envoyer : <code>Authorization: Bearer ${esc(created.prefix)}…</code></p></section>` : ""}
        <section>
          <h3>Mes jetons</h3>
          ${data.tokens.length ? `<div class="table-wrap"><table class="users">
            <thead><tr><th>Nom</th><th>Portée</th><th>Structure</th><th>Créé</th><th>Expire</th><th>Utilisé</th><th></th></tr></thead>
            <tbody>${data.tokens.map(t => `<tr>
              <td><strong>${esc(t.name)}</strong><br><code>${esc(t.prefix)}…</code></td>
              <td data-label="Portée">${esc(t.scope_label)}</td><td data-label="Structure">${esc(t.structure || "—")}</td>
              <td data-label="Créé">${esc(when(t.created_at))}</td>
              <td data-label="Expire">${esc(t.expires_at ? when(t.expires_at) : "jamais")}</td>
              <td data-label="Utilisé">${esc(when(t.last_used_at))}</td>
              <td><button type="button" class="btn-danger btn-small" data-revoke="${t.id}">Révoquer</button></td>
            </tr>`).join("")}</tbody></table></div>`
            : `<p class="muted">Aucun jeton.</p>`}
        </section>
        <section>
          <h3>Nouveau jeton</h3>
          <label>Nom <input name="name" maxlength="60" placeholder="Ex. : tableau des sorties, site du club"></label>
          <label>Portée <select name="scope">
            ${Object.entries(data.scopes).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join("")}</select></label>
          <label>Durée <select name="expires_days">
            <option value="30">30 jours</option><option value="90">90 jours</option>
            <option value="365" selected>1 an</option><option value="">Sans expiration</option></select></label>
          <p><button type="button" class="btn-primary btn-small" data-create>Créer le jeton</button></p>
        </section>
        <p class="dialog-error" role="alert"></p>
        <div class="dialog-actions"><button type="submit" class="btn-primary" value="close">Fermer</button></div>
      </form>`;
    const form = d.querySelector("form"), errEl = d.querySelector(".dialog-error");
    d.classList.add("api-tokens-wide");    // le tableau des jetons : fenêtre plus large, le temps de l'affichage
    d.addEventListener("close", () => d.classList.remove("api-tokens-wide"), { once: true });
    form.addEventListener("click", async e => {
      const copy = e.target.closest("[data-copy]");
      if (copy) {
        const input = copy.parentElement.querySelector("input");
        input.select();
        try { await navigator.clipboard.writeText(input.value); copy.textContent = "Copié"; } catch { document.execCommand?.("copy"); }
        return;
      }
      const revoke = e.target.closest("[data-revoke]");
      if (revoke) {
        if (!confirm("Révoquer ce jeton ? Les outils qui s'en servent n'auront plus accès.")) return;
        try { await api(`/api/me/api-tokens/${revoke.dataset.revoke}`, { method: "DELETE" }); openApiTokens(); }
        catch (err) { errEl.textContent = err.message; }
        return;
      }
      if (e.target.closest("[data-create]")) {
        errEl.textContent = "";
        const name = form.elements.name.value.trim();
        if (!name) { errEl.textContent = "Donnez un nom au jeton (l'outil qui s'en sert)."; return; }
        const days = form.elements.expires_days.value;
        try {
          const made = await api("/api/me/api-tokens", { method: "POST", body: {
            name, scope: form.elements.scope.value, expires_days: days ? Number(days) : null } });
          openApiTokens(made);
        } catch (err) { errEl.textContent = err.message; }
      }
    });
    if (!d.open) d.showModal();
  }

  async function openSecurity() {
    let state, sessions;
    try {
      [state, sessions] = await Promise.all([api("/api/me/totp"), api("/api/me/sessions")]);
    } catch (e) {
      openMessage("Sécurité et données", `<p>${esc(e.message)}</p>`);
      return;
    }
    const d = ensureDialog();
    d.dataset.locked = "";
    d.innerHTML = `
      <form method="dialog" class="security-dialog">
        <h2>Sécurité et données</h2>
        <section>
          <h3>Double authentification</h3>
          ${state.enabled
            ? `<p>✓ Activée depuis le ${esc(fmtDay(state.enabled_at))}. ${state.recovery_left} code${state.recovery_left > 1 ? "s" : ""}
                de secours restant${state.recovery_left > 1 ? "s" : ""}.</p>
               <p class="dialog-actions-inline">
                 <button type="button" class="btn-secondary btn-small" data-sec="codes">Nouveaux codes de secours</button>
                 <button type="button" class="btn-quiet btn-small" data-sec="disable">Désactiver</button></p>`
            : `<p class="dialog-hint">En plus du mot de passe, un code à 6 chiffres donné par une application de votre
                 téléphone est demandé à chaque connexion : votre compte reste protégé même si votre mot de passe fuite.
                 ${state.required ? "<strong>Obligatoire pour les super administrateurs.</strong>" : "Recommandée pour les administrateurs."}</p>
               <p><button type="button" class="btn-primary btn-small" data-sec="setup">Mettre en place</button></p>`}
        </section>
        <section>
          <h3>Sessions</h3>
          <p>${sessions.count} session${sessions.count > 1 ? "s" : ""} ouverte${sessions.count > 1 ? "s" : ""}
            (navigateurs ou appareils connectés à votre compte, celui-ci compris).</p>
          ${sessions.count > 1 ? `<p><button type="button" class="btn-secondary btn-small" data-sec="close">Déconnecter les autres appareils</button></p>` : ""}
        </section>
        <section>
          <h3>Mes données</h3>
          <p class="dialog-hint">Tout ce que Calendive enregistre sur vous (compte, structures, fiche plongeur, inscriptions,
            préférences, newsletters reçues, historique de vos actions), dans un fichier JSON.</p>
          <p><a class="btn-secondary btn-small" href="/api/me/export" download>Télécharger mes données</a></p>
          <p class="dialog-hint">Pour supprimer votre compte, adressez-vous à l'administrateur de votre structure
            (voir les <a href="mentions-legales.html">mentions légales</a>).</p>
        </section>
        <p class="dialog-error" role="alert"></p>
        <div class="dialog-actions"><button type="submit" class="btn-primary" value="close">Fermer</button></div>
      </form>`;
    const errEl = d.querySelector(".dialog-error");
    d.querySelector("form").addEventListener("click", async e => {
      const act = e.target.closest("[data-sec]")?.dataset.sec;
      if (!act) return;
      errEl.textContent = "";
      if (act === "setup") openTotpSetup();
      if (act === "close") {
        try { await api("/api/me/sessions/close-others", { method: "POST" }); openSecurity(); }
        catch (err) { errEl.textContent = err.message; }
      }
      if (act === "codes") openForm({
        title: "Nouveaux codes de secours",
        intro: `<p class="dialog-hint">Les codes actuels ne vaudront plus rien.</p>`,
        submitLabel: "Générer",
        fields: [{ name: "code", label: "Code affiché par l'application", autocomplete: "one-time-code" }],
        onSubmit: async v => {
          const r = await api("/api/me/totp/recovery-codes", { method: "POST", body: { code: v.code.trim() } });
          showRecoveryCodes("Nouveaux codes de secours", r.recovery_codes, false);
          return true;
        },
      });
      if (act === "disable") openForm({
        title: "Désactiver la double authentification",
        intro: state.required ? `<p class="dialog-hint">Obligatoire pour votre compte : vous devrez la remettre en place
          aussitôt (avec un nouveau téléphone, par exemple).</p>` : "",
        submitLabel: "Désactiver",
        fields: [{ name: "password", label: "Mot de passe", type: "password", autocomplete: "current-password" }],
        onSubmit: async v => {
          await api("/api/me/totp/disable", { method: "POST", body: { password: v.password } });
          setUser((await api("/api/auth/me")).user);
          if (!state.required) openSecurity();
          return true;
        },
      });
    });
    if (!d.open) d.showModal();
  }

  // ---- Croix de fermeture en haut à droite de toutes les fenêtres (<dialog>) de l'application ----
  // Ajoutée à chaque (re)dessin d'une fenêtre, sauf sur une fenêtre obligatoire (data-locked). Elle fait comme le
  // bouton Annuler / Fermer de la fenêtre s'il existe (ses effets, ex. onCancel, s'appliquent), sinon ferme.
  const CLOSE_LABEL = "Fermer la fenêtre";

  function closeDialog(d) {
    const cancel = d.querySelector('[value="cancel"], [value="close"]');
    if (cancel) cancel.click();
    else d.close();
  }

  function decorateDialog(d) {
    const existing = d.querySelector(":scope > .dialog-close");
    if (d.dataset.locked) { existing?.remove(); return; }
    if (existing) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "dialog-close";
    btn.title = CLOSE_LABEL;
    btn.setAttribute("aria-label", CLOSE_LABEL);
    btn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
    btn.addEventListener("click", () => closeDialog(d));
    d.prepend(btn);
  }

  function decorateAllDialogs() {
    for (const d of document.querySelectorAll("dialog")) decorateDialog(d);
  }
  // les fenêtres sont créées et redessinées par chaque page : on les observe toutes
  new MutationObserver(decorateAllDialogs).observe(document.documentElement,
    { childList: true, subtree: true, attributes: true, attributeFilter: ["open", "data-locked"] });
  decorateAllDialogs();

  // Super administrateur : structures proposées dans le sélecteur de l'en-tête
  let structures = null;      // null : pas encore chargées
  let structuresLoading = null;

  function loadStructures() {
    structuresLoading ??= api("/api/admin/structures")
      .then(list => { structures = list; })
      .catch(() => { structures = []; })
      .finally(() => { structuresLoading = null; });
    return structuresLoading;
  }

  const accountRenders = [];

  // Liste à jour fournie par la page d'administration (création, renommage, suppression)
  function setStructures(list) {
    structures = list;
    for (const r of accountRenders) r(user);
  }

  async function switchStructure(structureId) {
    const res = await api("/api/me/structure", { method: "PUT", body: { structure_id: structureId } });
    setUser(res.user);
  }

  // Sélecteur de structure : un super administrateur choisit parmi toutes (ou aucune), un autre compte parmi les
  // siennes. Un compte d'une seule structure n'a pas de sélecteur.
  function structureSelect(u) {
    const list = u.is_admin ? (structures || (u.structure ? [u.structure] : [])) : (u.structures || []);
    const opts = (u.is_admin ? [`<option value=""${u.structure ? "" : " selected"}>Aucune structure</option>`] : [])
      .concat(list.map(st =>
        `<option value="${st.id}"${st.id === u.structure?.id ? " selected" : ""}>${esc(st.name)}${st.archived_at || st.archived ? " (archivée)" : ""}</option>`));
    return ` <select class="account-structure-select" data-act="structure" aria-label="Ma structure"
      title="${u.is_admin ? "Changer de structure (super administrateur)" : "Changer de structure"}">${opts.join("")}</select>`;
  }

  const hasSeveralStructures = u => u.is_admin || (u.structures?.length ?? 0) > 1;

  // Invitations à rejoindre une structure : accepter ou refuser
  async function openInvitations() {
    const d = ensureDialog();
    d.dataset.locked = "";
    let list;
    try {
      list = await api("/api/me/invitations");
    } catch (err) {
      openMessage("Invitations", `<p>${esc(err.message)}</p>`);
      return;
    }
    const render = () => {
      d.innerHTML = `
        <form method="dialog">
          <h2>Invitations</h2>
          ${list.length ? "" : `<p class="dialog-hint">Aucune invitation en attente.</p>`}
          <ul class="invitations">${list.map(i => `
            <li data-id="${i.id}">
              <p><strong>${esc(i.structure.name)}</strong> vous invite à la rejoindre
                 (${esc(i.role_label.toLowerCase())}${i.profiles.length ? ` · ${esc(i.profiles.join(", "))}` : ""}).
                 <span class="muted">${i.invited_by ? `Invitation de ${esc(i.invited_by)}.` : ""}</span></p>
              <div class="dialog-actions">
                <button type="button" class="btn-quiet" data-answer="decline">Refuser</button>
                <button type="button" class="btn-primary" data-answer="accept">Accepter</button>
              </div>
            </li>`).join("")}</ul>
          <p class="dialog-error" role="alert"></p>
          <div class="dialog-actions"><button type="submit" class="btn-quiet">Fermer</button></div>
        </form>`;
      d.querySelector("ul")?.addEventListener("click", async e => {
        const btn = e.target.closest("[data-answer]");
        if (!btn) return;
        const li = btn.closest("li");
        const id = Number(li.dataset.id);
        const accept = btn.dataset.answer === "accept";
        const errEl = d.querySelector(".dialog-error");
        btn.disabled = true;
        try {
          const res = await api(`/api/me/invitations/${id}/${btn.dataset.answer}`, { method: "POST" });
          list = list.filter(i => i.id !== id);
          if (accept && res?.user) setUser(res.user);
          else await refreshMe();
          render();
        } catch (err) {
          errEl.textContent = err.message;
          btn.disabled = false;
        }
      });
    };
    render();
    if (!d.open) d.showModal();
  }

  async function refreshMe() {
    const res = await api("/api/auth/me");
    setUser(res.user);
  }

  // Icônes (trait, 24 px) des liens et du menu de l'en-tête
  const ICONS = {
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    wave: '<path d="M2 12c2.5-3 5-3 7.5 0s5 3 7.5 0 3.5-2.5 5 0"/><path d="M2 18c2.5-3 5-3 7.5 0s5 3 7.5 0 3.5-2.5 5 0"/><path d="M12 3v5"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M8 3v4M16 3v4M3 10h18"/>',
    mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/>',
    help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6V14"/><path d="M12 17.3v.01"/>',
    eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
    logout: '<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/><path d="M10 17l-5-5 5-5M5 12h11"/>',
    invite: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6M22 11h-6"/>',
    people: '<circle cx="9" cy="8" r="4"/><path d="M2 21c0-4 3-6 7-6s7 2 7 6M16 4a4 4 0 0 1 0 8M18 15c3 1 4 3 4 6"/>',
    map: '<path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2z"/><path d="M9 4v14M15 6v14"/>',
    lock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z"/>',
  };
  const icon = (name, size = 18) => `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

  // « Mon agenda » : abonnements calendrier (Android, iPhone), un par structure du compte. Le lien n'est montré
  // qu'à sa création (le serveur n'en garde que l'empreinte) ; un fichier .ics de la structure en dépannage.
  const fmtStamp = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short" });

  function feedChoice(f, types) {
    const t = types.find(x => x.id === f.type_id);
    return (f.mine ? "vos inscriptions" : "tous les créneaux") + (t ? `, type « ${t.label} »` : "");
  }

  function feedStatus(f, types) {
    if (!f.active) return "Pas d'abonnement.";
    return `Abonnement actif (${feedChoice(f, types)}), créé le ${fmtStamp.format(new Date(f.created_at))}`
      + (f.last_used_at ? `, lu par votre calendrier le ${fmtStamp.format(new Date(f.last_used_at))}.` : ", pas encore lu par un calendrier.");
  }

  function createdHtml(created) {
    return `
      <p class="calendar-ok">Lien créé. Il n'est affiché qu'une fois : ajoutez-le maintenant.</p>
      <p><a class="btn-primary btn-small" href="${esc(created.webcal_url)}">Ouvrir dans le calendrier</a>
        <span class="muted">iPhone, iPad, Mac, Outlook</span></p>
      <div class="calendar-link">
        <input type="text" readonly value="${esc(created.url)}" aria-label="Lien d'abonnement">
        <button type="button" class="btn-secondary btn-small" data-copy>Copier</button>
      </div>
      <ul class="calendar-help">
        <li><strong>iPhone</strong> : « Ouvrir dans le calendrier », puis « S'abonner ».</li>
        <li><strong>Android</strong> (Google Agenda) : copiez le lien ; sur un ordinateur, ouvrez calendar.google.com →
          « Autres agendas » <strong>+</strong> → « À partir de l'URL » et collez-le. L'agenda apparaît ensuite sur le téléphone.</li>
      </ul>
      <p class="dialog-hint">Lien personnel : ne le partagez pas.</p>`;
  }

  // Notifications push sur cet appareil (service worker sw.js, serveur app/push.py)
  const b64ToBytes = b64 => {
    const raw = atob((b64 + "=".repeat((4 - b64.length % 4) % 4)).replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(raw, c => c.charCodeAt(0));
  };

  async function setupPush(el, info) {
    const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
    if (!supported) {
      el.innerHTML = `<p class="dialog-hint">Ce navigateur ne reçoit pas les notifications. Sur iPhone, installez d'abord
        l'application sur l'écran d'accueil (Partager → « Sur l'écran d'accueil »), puis ouvrez-la.</p>`;
      return;
    }
    const reg = await navigator.serviceWorker.ready;
    const render = async (msg = "") => {
      const sub = await reg.pushManager.getSubscription();
      const denied = Notification.permission === "denied";
      el.innerHTML = `
        <p class="dialog-hint">Place libérée, créneau annulé ou modifié, rappels : selon vos choix ci-dessus.
          ${info.devices ? `${info.devices} appareil(s) abonné(s) sur votre compte.` : ""}</p>
        ${denied ? `<p class="dialog-hint">Les notifications sont bloquées pour ce site dans les réglages du navigateur.</p>` : ""}
        <p class="form-actions">
          ${sub ? `<button type="button" class="btn-secondary btn-small" data-push="off">Désactiver sur cet appareil</button>
                   <button type="button" class="btn-quiet btn-small" data-push="test">M'envoyer un test</button>`
                : `<button type="button" class="btn-primary btn-small" data-push="on"${denied ? " disabled" : ""}>Activer sur cet appareil</button>`}
        </p>
        <p class="form-status" role="status">${esc(msg)}</p>`;
    };
    el.addEventListener("click", async e => {
      const act = e.target.closest("[data-push]")?.dataset.push;
      if (!act) return;
      try {
        if (act === "on") {
          if (await Notification.requestPermission() !== "granted") return render("Autorisation refusée.");
          const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(info.public_key) });
          info = await api("/api/me/push", { method: "POST", body: sub.toJSON() });
          return render("Notifications activées sur cet appareil.");
        }
        if (act === "off") {
          const sub = await reg.pushManager.getSubscription();
          if (sub) {
            info = await api("/api/me/push", { method: "DELETE", body: { endpoint: sub.endpoint } });
            await sub.unsubscribe();
          }
          return render("Notifications désactivées sur cet appareil.");
        }
        if (act === "test") {
          await api("/api/me/push/test", { method: "POST" });
          return render("Notification de test envoyée.");
        }
      } catch (err) {
        render(err.message);
      }
    });
    render();
  }

  // « Mes notifications » : e-mails de rappel et de changement, récapitulatif des nouveaux créneaux, push
  async function openNotifications() {
    const d = document.createElement("dialog");
    d.className = "account-dialog notifications-dialog";
    d.innerHTML = `
      <form method="dialog">
        <h2>Mes notifications</h2>
        <div class="notif-body"><p class="muted">Chargement…</p></div>
        <p class="dialog-error" role="alert"></p>
        <div class="dialog-actions">
          <button type="button" class="btn-quiet" value="cancel">Fermer</button>
          <button type="submit" class="btn-primary" hidden>Enregistrer</button>
        </div>
      </form>`;
    document.body.append(d);
    d.addEventListener("close", () => d.remove());
    d.querySelector("[value=cancel]").addEventListener("click", () => d.close());
    const form = d.querySelector("form");
    const body = d.querySelector(".notif-body");
    const errEl = d.querySelector(".dialog-error");
    d.showModal();
    let n;
    try {
      n = await api("/api/me/notifications");
    } catch (err) {
      body.innerHTML = "";
      errEl.textContent = err.message;
      return;
    }
    const dg = n.digest;
    body.innerHTML = `
      <fieldset class="notif-group">
        <legend>Par e-mail</legend>
        ${n.mail ? "" : `<p class="dialog-hint">L'envoi d'e-mails n'est pas disponible (pas d'adresse sur votre compte, ou serveur non configuré).</p>`}
        <label class="check"><input type="checkbox" name="changes"${n.changes ? " checked" : ""}>
          Quand un de mes créneaux est annulé ou modifié</label>
        <label class="check"><input type="checkbox" name="reminders"${n.reminders ? " checked" : ""}>
          Rappels avant mes créneaux et avant l'échéance de mon certificat médical (si ma structure les envoie)</label>
        ${dg.available ? `
        <label class="check"><input type="checkbox" name="digest"${dg.enabled ? " checked" : ""}>
          Récapitulatif hebdomadaire des nouveaux créneaux de ma structure</label>
        <div class="notif-types"${dg.enabled ? "" : " hidden"}>
          <p class="dialog-hint">Types de créneaux (aucun coché : tous)</p>
          ${dg.slot_types.map(t => `<label class="check"><input type="checkbox" name="digest_type" value="${t.id}"${dg.types.includes(t.id) ? " checked" : ""}>
            <span class="type-pill" style="--type-color:${esc(t.color)}">${esc(t.label)}</span></label>`).join("")}
        </div>` : ""}
        <p class="dialog-hint">Une place libérée qui vous confirme sur un créneau vous est toujours annoncée. Les newsletters se règlent dans « Mon compte ».</p>
      </fieldset>
      <fieldset class="notif-group notif-push"${n.push.available ? "" : " hidden"}>
        <legend>Sur cet appareil</legend>
        <div class="push-state"></div>
      </fieldset>`;
    form.querySelector("[type=submit]").hidden = false;
    form.digest?.addEventListener("change", () => { form.querySelector(".notif-types").hidden = !form.digest.checked; });
    if (n.push.available && typeof setupPush === "function") setupPush(form.querySelector(".push-state"), n.push);
    form.addEventListener("submit", async e => {
      e.preventDefault();
      errEl.textContent = "";
      const payload = { reminders: form.reminders.checked, changes: form.changes.checked };
      if (form.digest) {
        payload.digest_enabled = form.digest.checked;
        payload.digest_types = [...form.querySelectorAll("[name=digest_type]:checked")].map(b => Number(b.value));
      }
      try {
        await api("/api/me/notifications", { method: "PUT", body: payload });
        d.close();
      } catch (err) {
        errEl.textContent = err.message;
      }
    });
  }

  async function openAgenda() {
    const d = document.createElement("dialog");
    d.className = "account-dialog calendar-dialog";
    d.innerHTML = `
      <form method="dialog">
        <h2>Mon agenda</h2>
        <p class="dialog-hint">Les créneaux de vos structures dans le calendrier de votre téléphone (Android, iPhone) ou de
          votre ordinateur. Un <strong>abonnement</strong> se met à jour tout seul : créneaux ajoutés, déplacés ou retirés.
          Pour un seul créneau : bouton « Agenda » sur le créneau.</p>
        <div class="agenda-list"><p class="muted">Chargement…</p></div>
        <p class="dialog-error" role="alert"></p>
        <div class="dialog-actions"><button type="submit" class="btn-quiet">Fermer</button></div>
      </form>`;
    document.body.append(d);
    d.addEventListener("close", () => d.remove());
    d.addEventListener("click", e => { if (e.target === d) d.close(); });
    const listEl = d.querySelector(".agenda-list");
    const errEl = d.querySelector(".dialog-error");
    d.showModal();
    let entries;
    try {
      entries = await api("/api/me/calendar-feeds");
    } catch (err) {
      listEl.innerHTML = "";
      errEl.textContent = err.message;
      return;
    }
    if (!entries.length) {
      listEl.innerHTML = `<p>Votre compte n'est rattaché à aucune structure : il n'a pas de créneaux à suivre.</p>`;
      return;
    }
    const byId = new Map(entries.map(e => [e.structure.id, e]));
    const choiceOf = sec => ({
      mine: sec.querySelector("input[name^=mine]:checked")?.value === "1",
      type_id: sec.querySelector("select[name=type_id]").value ? Number(sec.querySelector("select[name=type_id]").value) : null,
    });
    const downloadHref = (sid, c) =>
      `/api/selections.ics?structure_id=${sid}&mine=${c.mine}${c.type_id != null ? `&type_id=${c.type_id}` : ""}`;
    const renderEntry = (e, created = null) => {
      const f = e.feed, sid = e.structure.id;
      const mine = f.active ? f.mine : true;
      return `
        <section class="calendar-part agenda-structure" data-sid="${sid}">
          <h3>${esc(e.structure.name)}</h3>
          <p class="agenda-status">${esc(feedStatus(f, e.types))}</p>
          <div class="agenda-choice">
            <label class="check"><input type="radio" name="mine-${sid}" value="1"${mine ? " checked" : ""}> Mes inscriptions</label>
            <label class="check"><input type="radio" name="mine-${sid}" value="0"${mine ? "" : " checked"}> Tous les créneaux</label>
            <select name="type_id" aria-label="Type de créneau">
              <option value="">Tous les types</option>
              ${e.types.map(t => `<option value="${t.id}"${f.active && f.type_id === t.id ? " selected" : ""}>${esc(t.label)}</option>`).join("")}
            </select>
          </div>
          ${created ? createdHtml(created) : ""}
          <p class="calendar-actions">
            <button type="button" class="btn-${f.active ? "secondary" : "primary"} btn-small" data-feed="create">${f.active ? "Nouveau lien" : "S'abonner"}</button>
            ${f.active ? `<button type="button" class="btn-quiet btn-small" data-feed="delete">Désactiver</button>` : ""}
            <a class="btn-quiet btn-small" data-download download href="#" title="Les créneaux d'aujourd'hui, à importer ; à refaire après un changement">Fichier .ics</a>
          </p>
          ${f.active && !created ? `<p class="dialog-hint">Le lien n'est affiché qu'à sa création : pour un autre appareil, créez un nouveau lien (l'ancien cesse de marcher).</p>` : ""}
        </section>`;
    };
    const syncDownload = sec => { sec.querySelector("[data-download]").href = downloadHref(Number(sec.dataset.sid), choiceOf(sec)); };
    const replace = (sec, html) => {
      sec.insertAdjacentHTML("afterend", html);
      const next = sec.nextElementSibling;
      sec.remove();
      syncDownload(next);
      return next;
    };
    listEl.innerHTML = entries.map(e => renderEntry(e)).join("");
    listEl.querySelectorAll(".agenda-structure").forEach(syncDownload);
    listEl.addEventListener("change", e => {
      const sec = e.target.closest(".agenda-structure");
      if (sec) syncDownload(sec);
    });
    listEl.addEventListener("click", async e => {
      const copy = e.target.closest("[data-copy]");
      if (copy) {
        const input = copy.parentElement.querySelector("input");
        input.select();
        try { await navigator.clipboard.writeText(input.value); copy.textContent = "Copié"; } catch { document.execCommand?.("copy"); }
        return;
      }
      const btn = e.target.closest("[data-feed]");
      if (!btn) return;
      const sec = btn.closest(".agenda-structure");
      const sid = Number(sec.dataset.sid);
      const entry = byId.get(sid);
      errEl.textContent = "";
      btn.disabled = true;
      try {
        if (btn.dataset.feed === "create") {
          const c = choiceOf(sec);
          const created = await api(`/api/me/calendar-feeds/${sid}`, { method: "POST", body: c });
          entry.feed = { active: true, mine: created.mine, type_id: created.type_id,
                         created_at: created.created_at, last_used_at: created.last_used_at };
          replace(sec, renderEntry(entry, created));
        } else {
          await api(`/api/me/calendar-feeds/${sid}`, { method: "DELETE" });
          entry.feed = { active: false };
          replace(sec, renderEntry(entry));
        }
      } catch (err) {
        errEl.textContent = err.message;
        btn.disabled = false;
      }
    });
  }

  // Initiales du compte (pastille du menu)
  function initials(u) {
    const words = String(u.display_name || u.username).split(/[\s.@_-]+/).filter(Boolean);
    return ((words[0]?.[0] || "") + (words.length > 1 ? words[words.length - 1][0] : "")).toUpperCase() || "?";
  }

  // Page ouverte : adresse du lien de menu correspondant (sans dossier ni ancre)
  const currentPage = () => location.pathname.split("/").pop();
  const pageLink = (l, cls, label = l.label) => `<a class="${cls}" href="${l.href}"${
    l.href === currentPage() ? ` aria-current="page"` : ""}>${icon(l.icon, 20)}<span>${esc(label)}</span></a>`;
  const MAX_TABS = 5;

  // Navigation. Membre connecté : les pages auxquelles il a droit, les mêmes partout et dans le même ordre, sur le
  // côté (ordinateur) ou en bas de l'écran (téléphone : MAX_TABS pages, les autres dans le menu du compte).
  // Visiteur : en-tête avec les pages publiques (sauf celle qui est ouverte) et la connexion.
  function mountAccount(el) {
    const menuId = `account-menu-${Math.random().toString(36).slice(2, 8)}`;
    const closeMenu = () => {
      el.querySelector(".account-menu")?.setAttribute("hidden", "");
      el.querySelector("[data-act=menu]")?.setAttribute("aria-expanded", "false");
    };
    const render = u => {
      reserveNav(!!u);
      if (!u) {
        // visiteur : les pages publiques (icônes seules sur téléphone), puis la connexion
        const pub = Object.values(LINKS).filter(l => l.public && l.href !== currentPage()).map(l => `<a class="account-link" href="${l.href}" title="${esc(l.label)}">
          ${l.icon ? icon(l.icon) : ""}<span>${esc(l.label)}</span></a>`).join("");
        el.innerHTML = `${pub ? `<span class="account-links visitor-links">${pub}</span>` : ""}
          <button type="button" class="account-btn" data-act="login">Se connecter</button>`;
        return;
      }
      const allowed = list => list.map(k => LINKS[k]).filter(l => !l.show || l.show(u));
      const pages = allowed(NAV_ORDER);
      const tabs = allowed(TAB_PRIORITY).slice(0, MAX_TABS);
      const inMenu = [...pages, LINKS.help].filter(l => !tabs.includes(l));
      if (u.is_admin && structures === null) loadStructures().then(() => { if (user === u) render(u); });
      const several = hasSeveralStructures(u);
      const attention = u.invitations || !u.profile_complete;
      el.innerHTML = `
        <div class="side">
          <a class="side-logo" href="./" title="Calendive — accueil"><img src="logo-sombre.svg" width="36" height="36" alt="">
            <span class="wordmark">calen<span>dive</span></span></a>
          <nav class="side-pages" aria-label="Pages">${pages.map(l => pageLink(l, "side-link")).join("")}</nav>
          <div class="side-foot">${pageLink(LINKS.help, "side-link")}
        ${u.super_account ? `<button type="button" class="super-toggle${u.is_admin ? " on" : ""}" data-act="super-mode"
          aria-pressed="${u.is_admin}" title="${u.is_admin ? "Quitter le mode super administrateur"
          : "Activer les droits de super administrateur (structures, ports, comptes…) ; sinon vous agissez comme un membre de votre structure"}">
          ${icon("lock", 16)}<span>${u.is_admin ? "Super admin activé" : "Mode super admin"}</span></button>` : ""}
        ${several ? `<span class="account-where">${structureSelect(u)}</span>` : ""}
          </div>
        </div>
        <button type="button" class="account-menu-btn" data-act="menu" aria-expanded="false" aria-controls="${menuId}"
                aria-label="Menu du compte : ${esc(u.display_name)}" title="${esc(u.display_name)}">
          <span class="account-avatar">${esc(initials(u))}</span>
          <span class="account-id"><strong>${esc(u.display_name)}</strong><span>${esc(u.structure?.name || roleLabel(u) || "Sans structure")}</span></span>
          ${attention ? `<span class="account-dot account-menu-dot" title="${u.invitations ? "Invitations en attente" : "Profil à compléter"}">!</span>` : ""}
        </button>
        <div class="account-menu" id="${menuId}" hidden>
          <div class="account-who">${icon("user", 26)}<div><strong>${esc(u.display_name)}</strong>
            <span>${esc(roleLabel(u) || "Sans structure")}</span></div></div>
          ${several ? `<div class="account-menu-structure">Structure ${structureSelect(u)}</div>` : ""}
          ${inMenu.length ? `<nav class="account-menu-pages" aria-label="Autres pages">${inMenu.map(l => pageLink(l, "account-item")).join("")}</nav><hr>` : ""}
          ${u.invitations ? `<button type="button" class="account-item" data-act="invitations">${icon("invite")}
            <span>Invitations <span class="account-dot">${u.invitations}</span></span></button>` : ""}
          ${u.super_account ? `<button type="button" class="account-item" data-act="super-mode"
            title="Les droits de super administrateur ne s'exercent qu'une fois le mode activé">${icon("lock")}<span>${u.is_admin
            ? "Quitter le mode super admin" : "Activer le mode super admin"}</span></button>` : ""}
          ${u.is_admin ? `<button type="button" class="account-item" data-act="preview"
            title="Voir l'application comme un autre rôle (lecture seule)">${icon("eye")}<span>Voir comme…</span></button>` : ""}
          ${u.structures?.length || u.structure ? `<button type="button" class="account-item" data-act="agenda"
            title="Les créneaux de vos structures dans le calendrier de votre téléphone">${icon("calendar")}<span>Mon agenda</span></button>` : ""}
          ${u.can.view_selections ? `<a class="account-item" href="mes-creneaux.html#carnet"
            title="Vos plongées passées, pointées par l'encadrement">${icon("wave")}<span>Mon carnet de plongées</span></a>` : ""}
          ${u.payments?.membership ? `<button type="button" class="account-item" data-act="membership"
            title="Cotisation au club">${icon("user")}<span>Ma cotisation${u.payments.membership.license ? " et licence" : ""}${u.payments.membership.required && !u.payments.membership.valid
            ? ` <span class="account-dot" title="Cotisation à régler pour vous inscrire">!</span>` : ""}</span></button>` : ""}
          <button type="button" class="account-item" data-act="notifications"
            title="E-mails de rappel, nouveaux créneaux, notifications sur ce téléphone">${icon("mail")}<span>Mes notifications</span></button>
          <button type="button" class="account-item" data-act="profile">${icon("user")}<span>Mon compte${u.profile_complete ? ""
            : ` <span class="account-dot" title="Profil à compléter">!</span>`}</span></button>
          ${u.can.diver_sheet ? `<button type="button" class="account-item" data-act="diver"
            title="Niveaux, licence FFESSM, certificat médical (CACI)">${icon("wave")}<span>Ma fiche plongeur${caciBlocks(u)
            ? ` <span class="account-dot" title="Certificat médical à jour requis pour s'inscrire">!</span>` : ""}</span></button>` : ""}
          ${u.structure && !u.is_admin && !u.super_account && !u.preview ? `<button type="button" class="account-item" data-act="api-tokens"
            title="Accès de vos outils (tableur, automate, site du club…) à l'API de Calendive">${icon("lock")}<span>Jetons d'API</span></button>` : ""}
          <button type="button" class="account-item" data-act="security"
            title="Double authentification, sessions ouvertes, export de vos données">${icon("lock")}<span>Sécurité et données</span></button>
          <button type="button" class="account-item" data-act="theme" title="Clair, sombre, ou comme le système de l'appareil">${icon("eye")}<span>Thème : <span data-theme-label>${THEMES[currentTheme()]}</span></span></button>
          <button type="button" class="account-item" data-act="logout">${icon("logout")}<span>Se déconnecter</span></button>
        </div>
        <nav class="tabbar" aria-label="Pages principales">${tabs.map(l => pageLink(l, "tab-link", l.short || l.label)).join("")}</nav>`;
    };
    el.addEventListener("click", e => {
      const act = e.target.closest("[data-act]")?.dataset.act;
      if (act === "menu") {
        const menu = el.querySelector(".account-menu");
        const open = menu.hasAttribute("hidden");
        if (open) {
          menu.removeAttribute("hidden");
          // téléphone : sous l'en-tête, lui-même décalé par les bandeaux ; le menu défile plutôt que de sortir de l'écran
          const below = getComputedStyle(menu).position === "absolute";
          menu.style.maxHeight = below ? `${Math.max(200, innerHeight - menu.getBoundingClientRect().top - 12)}px` : "";
          e.target.closest("[data-act]").setAttribute("aria-expanded", "true");
          menu.querySelector("a, button, select")?.focus();
        } else closeMenu();
        return;
      }
      if (act === "theme") {     // Auto → Clair → Sombre → Auto, sans fermer le menu
        const order = Object.keys(THEMES);
        const next = order[(order.indexOf(currentTheme()) + 1) % order.length];
        try { localStorage.setItem("theme", next); } catch { /* navigation privée : le temps de la page */ }
        applyTheme(next);
        el.querySelector("[data-theme-label]").textContent = THEMES[next];
        return;
      }
      if (act && act !== "structure") closeMenu();
      if (act === "login") openLogin();
      if (act === "profile") openProfile();
      if (act === "diver") openDiver();
      if (act === "security") openSecurity();
      if (act === "logout") logout();
      if (act === "invitations") openInvitations();
      if (act === "preview") openPreview();
      if (act === "super-mode") setSuperMode(!user?.is_admin);
      if (act === "agenda") openAgenda();
      if (act === "notifications") openNotifications();
      if (act === "membership") openMembership();
      if (act === "api-tokens") openApiTokens();
    });
    document.addEventListener("click", e => { if (!el.contains(e.target)) closeMenu(); });
    document.addEventListener("keydown", e => {
      if (e.key !== "Escape" || el.querySelector(".account-menu")?.hasAttribute("hidden") !== false) return;
      closeMenu();
      el.querySelector("[data-act=menu]")?.focus();
    });
    el.addEventListener("change", async e => {
      const sel = e.target.closest("select[data-act=structure]");
      if (!sel) return;
      sel.disabled = true;
      try {
        await switchStructure(sel.value ? Number(sel.value) : null);
      } catch (err) {
        alert(`Changement de structure impossible : ${err.message}`);
        render(user);
      }
    });
    listeners.push(render);
    accountRenders.push(render);
    // compte attendu (voir navExpected) : on attend sa réponse plutôt que d'afficher « Se connecter » un instant
    if (user || !navExpected) render(user);
  }

  const ROLE_LABELS = { viewer: "Visualisation", manager: "Administration" };

  function roleLabel(u) {
    const parts = [];
    if (u.is_admin) parts.push("Super administrateur");
    if (u.role) parts.push(`${ROLE_LABELS[u.role]} de la structure`);
    if (u.profiles?.includes("gestionnaire")) parts.push("Gestionnaire");
    if (u.profiles?.includes("inscriptions")) parts.push("Inscriptions");
    if (u.profiles?.includes("creneaux")) parts.push("Créneaux");
    return parts.join(" · ");
  }

  // Recherche proposée au compte : « tides » (étales), « heights » (hauteur d'eau) ou « both ». Réglée par structure
  // par les super administrateurs ; un super administrateur et un visiteur (pages publiques) ont les deux.
  function searchModes(u) {
    if (!u) return "both";
    if (u.is_admin) return "both";
    return u.structure?.search_modes || "tides";
  }

  // Horaires de marée vus par la structure du compte (réglages de ses administrateurs : mois glissant
  // api-maree.fr, correction du calcul FES) ; visiteur ou compte sans structure : tout activé
  function tideSources(u) {
    return u?.structure?.tide_sources || { api_maree: true, calibration: true };
  }

  // Liens d'en-tête communs aux pages
  const LINKS = {
    // "./" renvoie les membres vers leurs créneaux
    // public : montré aussi aux visiteurs (pages ouvertes sans compte)
    search: { href: "index.html", label: "Recherche", icon: "search", public: true, show: u => searchModes(u) !== "heights" },
    heights: { href: "hauteurs.html", label: "Hauteurs d'eau", short: "Hauteurs", icon: "wave", public: true, show: u => searchModes(u) !== "tides" },
    picks: { href: "mes-creneaux.html", label: "Créneaux choisis", short: "Créneaux", icon: "calendar", show: u => u.can.view_selections },
    admin: { href: "admin.html", label: "Administration", short: "Gérer", icon: "gear", show: u => u.can.admin_area },
    newsletters: { href: "newsletters.html", label: "Newsletters", icon: "mail", show: u => u.can.newsletters },
    site: { href: "vitrine.html", label: "Vitrine", icon: "globe", show: u => u.can.edit_site },
    divers: { href: "plongeurs.html", label: "Plongeurs", icon: "people", show: u => u.can.view_divers },
    map: { href: "carte.html", label: "Carte", icon: "map", public: true, show: u => u.structure?.features?.map !== false },
    help: { href: "aide.html", label: "Aide", icon: "help", public: true },
  };
  // Ordre du menu de côté ; sur téléphone, pages gardées en bas de l'écran (les premières auxquelles on a droit)
  const NAV_ORDER = ["picks", "search", "heights", "map", "divers", "newsletters", "site", "admin"];
  const TAB_PRIORITY = ["picks", "search", "heights", "map", "admin", "divers", "newsletters", "site", "help"];

  // Application installable (PWA) : service worker (interface disponible hors connexion, voir sw.js) et
  // proposition d'installation du navigateur, gardée pour un bouton « Installer » (page d'aide)
  let installPrompt = null;
  const installListeners = [];
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
  }
  window.addEventListener("beforeinstallprompt", e => {
    e.preventDefault();
    installPrompt = e;
    for (const fn of installListeners) fn(true);
  });
  window.addEventListener("appinstalled", () => {
    installPrompt = null;
    for (const fn of installListeners) fn(false);
  });
  async function promptInstall() {
    if (!installPrompt) return false;
    installPrompt.prompt();
    const { outcome } = await installPrompt.userChoice;
    installPrompt = null;
    for (const fn of installListeners) fn(false);
    return outcome === "accepted";
  }
  const installed = () => window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone === true;

  return {
    ROLE_LABELS, LINKS, roleLabel, searchModes, tideSources,
    get user() { return user; },
    get config() { return config; },
    onChange: fn => listeners.push(fn),
    set redirectAfterLogin(fn) { redirectAfterLogin = fn; },
    // page publique d'une structure (adhésion, inscription extérieure) : ses couleurs, pour cette page seulement
    useStructureColors(colors) { colorsFromPage = true; applyColors(colors || null); },
    showClubLogo,
    // couleurs de la structure active modifiées (administration) : appliquées et gardées sur l'appareil
    refreshColors() { const c = user?.structure?.theme || null; applyColors(c); rememberColors(c); showClubLogo(user?.structure); },
    init, login, logout, api, esc, openForm, openLogin, openForgot, openProfile, openPasswordChange, openMessage,
    openDiver, caciText, qrSvg, caciBlocks, loadQr, openSecurity, openTotpSetup,
    mountAccount, passwordChecklist, generatePassword, setUser, setStructures,
    openPreview, openAgenda, openApiTokens, openMembership, icon, promptInstall, installed, onInstallable: fn => { installListeners.push(fn); fn(!!installPrompt); },
  };
})();
