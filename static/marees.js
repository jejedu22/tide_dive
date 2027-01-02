// Pages « Horaires de marée » (rendues par le serveur : app/seo.py) : seulement le menu du compte.
(() => {
  Session.mountAccount(document.getElementById("account"));
  Session.init();
})();
