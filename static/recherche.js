// Commun aux deux recherches (étales, hauteurs d'eau) : panneau « Filtrer » et, sur téléphone, réglages repliés en
// un résumé une fois la recherche faite.

const Recherche = (() => {
  const narrow = matchMedia("(max-width: 700px)");
  const controls = document.getElementById("controls"), recap = document.getElementById("recap");
  const panel = document.getElementById("filters"), toggle = document.getElementById("filter-toggle");
  const reset = panel.querySelector(".reset-filters");
  const inputs = [...panel.querySelectorAll("[data-f]")];

  // { clé: valeur } ; met à jour le nombre affiché sur « Filtrer »
  function read() {
    const f = {};
    for (const el of inputs) {
      f[el.dataset.f] = el.value;
      el.classList.toggle("is-active", el.value !== "");
    }
    const n = Object.values(f).filter(v => v !== "").length;
    toggle.textContent = n ? `Filtrer (${n})` : "Filtrer";
    reset.disabled = !n;
    return f;
  }

  function write(filters = {}) {
    for (const el of inputs) el.value = filters[el.dataset.f] ?? "";
    read();
  }

  toggle.addEventListener("click", () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute("aria-expanded", String(!panel.hidden));
  });

  function onFilter(fn) {
    panel.addEventListener("input", fn);
    reset.addEventListener("click", () => { write(); fn(); });
  }

  function open() {
    controls.classList.remove("folded");
    recap.hidden = true;
  }
  recap.addEventListener("click", () => {
    open();
    controls.querySelector("select").focus();
  });

  // Recherche faite : le résumé remplace les réglages (téléphone seulement, voir style.css)
  function fold(title, detail) {
    recap.querySelector("b").textContent = title;
    recap.querySelector("small").textContent = detail;
    recap.hidden = false;
    controls.classList.add("folded");
    if (narrow.matches && recap.getBoundingClientRect().top < 0) recap.scrollIntoView({ block: "start" });
  }

  const day = (iso, opts) => new Date(`${iso}T12:00:00`).toLocaleDateString("fr-FR", opts);
  // « 9 au 13 janv. » ; « 28 déc. au 3 janv. »
  function period(a, b) {
    const short = { day: "numeric", month: "short" };
    if (a === b) return day(a, short);
    return `${day(a, a.slice(0, 7) === b.slice(0, 7) ? { day: "numeric" } : short)} au ${day(b, short)}`;
  }

  return { read, write, onFilter, open, fold, period };
})();
