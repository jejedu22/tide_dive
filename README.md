# Calendive — aide au choix de créneaux de plongée

Application web qui croise, pour un port donné, les **marées** (horaires, hauteurs, coefficients) et la **lumière du jour** (crépuscule nautique, lever/coucher civil) pour proposer des créneaux de plongée autour de l'étale, selon des critères réglables.

Tout est **précalculé une fois par an** et stocké dans une base SQLite locale : l'API ne fait aucun calcul de marée ni d'astronomie à la volée, et ne dépend d'aucun service externe à l'exécution (seule la météo marine indicative des créneaux, facultative, interroge Open-Meteo).

- Marées : [pyTMD](https://pytmd.readthedocs.io/) + modèle harmonique global **FES2014 / FES2022** (CNES/LEGOS/Noveltis, via AVISO+)
- Soleil : [astral](https://astral.readthedocs.io/), calcul local (crépuscule nautique = soleil à 12° sous l'horizon)
- API : FastAPI · Front : HTML/CSS/JS sans étape de build · Base : SQLite

## Sommaire

- [Fonctionnement](#fonctionnement)
- [Démarrage rapide avec Docker](#démarrage-rapide-avec-docker)
- [Installation sans Docker](#installation-sans-docker)
- [Précalcul](#précalcul)
- [Ports et zéro des cartes](#ports-et-zéro-des-cartes)
- [Recalage sur api-maree.fr](#recalage-sur-api-mareefr)
- [Courants de marée aux sites de plongée](#courants-de-marée-aux-sites-de-plongée)
- [Administration des données](#administration-des-données)
- [Comptes, structures et préférences](#comptes-structures-et-préférences)
- [Créneaux choisis](#créneaux-choisis)
- [API](#api)
- [Exploitation : sauvegarde, surveillance, sécurité](#exploitation--sauvegarde-surveillance-sécurité)
- [Précision et limites](#précision-et-limites)
- [Structure du projet](#structure-du-projet)
- [Pistes](#pistes)
- [Contribuer](#contribuer)
- [Licence](#licence)

## Fonctionnement

```
AVISO+ (FES NetCDF) ──► precompute.py ──► data/plongee.db ──► FastAPI ──► navigateur
                          │  pyTMD : hauteurs au pas de 10 min, PM/BM
                          │  Brest : coefficients
                          └  astral : lever/coucher, crépuscule nautique
```

Pour un port et une année, `precompute.py` :

1. calcule la hauteur d'eau toute l'année au pas de 10 min (≈ 52 000 points) ;
2. détecte les pleines mers (PM) et basses mers (BM), puis affine l'heure et la hauteur de chacune par interpolation parabolique entre les points de 10 min (précision de la minute) ;
3. attribue à chaque PM le coefficient de la PM de **Brest** la plus proche (±6 h), la série de Brest étant calculée dans le même run ;
4. calcule les horaires solaires jour par jour ;
5. remplace en base les données de **cette année uniquement**, en une transaction : les autres années sont conservées, et un échec laisse la base intacte.

L'interface permet ensuite de filtrer par période, phase de marée (PM, BM ou les deux), coefficient maximum, marge autour de l'étale et lumière requise (nautique, civile ou aucune). Pour un compte connecté, chaque créneau affiche aussi une heure de rendez-vous (absente pour un visiteur non connecté) : l'étale moins un délai réglé par les administrateurs de chaque structure (2 h par défaut, onglet « Créneaux »), arrondie aux 5 minutes inférieures — étale à 9h37 et délai de 2h15 → rendez-vous à 7h20.

## Démarrage rapide avec Docker

Prérequis : Docker + Compose, et un compte gratuit [AVISO+](https://www.aviso.altimetry.fr) ayant accès au produit FES.

```bash
cp .env.example .env
# Renseigner AVISO_USERNAME / AVISO_PASSWORD, HOST_UID / HOST_GID (sortie de `id -u` / `id -g`),
# MAREE_HOST (domaine public)

docker compose up -d --build      # nécessite la stack Traefik (voir « Derrière Traefik »)

# Premier administrateur
docker compose run --rm --entrypoint python api -m app.auth create-admin jerome \
    --email jerome@example.fr --first-name Jérôme --last-name "Le Goff"
```

Puis ouvrir `https://<MAREE_HOST>/admin.html` (en local : <http://localhost:8000/admin.html>, voir ci-dessous) :

1. onglet **Données et tâches** : lancer le téléchargement du modèle FES (plusieurs Go la première fois) ;
2. onglet **Ports** : ajouter les ports depuis le catalogue, vérifier leur niveau moyen, puis **Calculer** l'année voulue ;
3. suivre l'avancement et le journal de chaque tâche dans **Données et tâches**.

Tout reste faisable en ligne de commande, sans passer par l'administration :

```bash
docker compose run --rm fetch-models
docker compose run --rm precompute --year 2026 --port binic
```

### Services

| Service | Rôle | Lancement |
|---|---|---|
| `api` | FastAPI + frontend statique + administration | `docker compose up -d` |
| `worker` | exécute les tâches en file, une à la fois (1 Go max par défaut, `WORKER_MEM_LIMIT`) | `docker compose up -d` |
| `scheduler` | ajoute les tâches périodiques à la file via [supercronic](https://github.com/aptible/supercronic) | `docker compose up -d` |
| `fetch-models` | téléchargement FES en direct | profil `tools`, `run --rm` |
| `precompute` | précalcul en direct | profil `tools`, `run --rm` |

Le `scheduler` ne calcule rien lui-même : il ajoute des tâches que le `worker` exécute, si bien qu'elles apparaissent dans l'administration comme celles lancées à la main. `docker/crontab` :

- **1er décembre, 02:00** : mise à jour du modèle FES (seuls les fichiers plus récents sont retéléchargés) ;
- **15 décembre, 03:00** : précalcul de l'année suivante pour chaque port coché « Recalculer automatiquement chaque année » et doté d'un niveau moyen ;
- **toutes les 5 minutes** : envoi des newsletters programmées dont l'heure est venue (rien n'est mis en file s'il n'y en a pas) ;
- **2 de chaque mois, 04:30** : recalage sur api-maree.fr de chaque port doté d'un site api-maree.fr (voir [Recalage](#recalage-sur-api-mareefr)) ;
- **tous les jours, 05:10** : horaires du mois glissant (J−1 à J+29) repris d'api-maree.fr pour ces mêmes ports ;
- **1er de chaque mois, 04:00** (et au démarrage) : vacances scolaires ;
- **tous les jours, 03:30** : sauvegarde de la base ; **07:05** : contrôle de santé et alertes (voir [Exploitation](#exploitation--sauvegarde-surveillance-sécurité)) ;
- **tous les jours, 07:20** : rappels et alertes par e-mail des structures (voir [Rappels et alertes](#rappels-et-alertes-par-e-mail)).

### Variables d'environnement (`.env`)

| Variable | Défaut | Description |
|---|---|---|
| `AVISO_USERNAME`, `AVISO_PASSWORD` | — | Identifiants AVISO+ |
| `API_MAREE_KEY` | — | Clé [api-maree.fr](https://api-maree.fr) pour le recalage du modèle (facultative : sans clé, hauteurs FES brutes) |
| `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | —, expéditeur des e-mails | Notifications push : clé VAPID (générée et gardée en base si absente) et contact (voir [Notifications push](#notifications-push)) |
| `WEATHER` | `1` | `0` : pas de météo marine (aucun appel à Open-Meteo) |
| `API_DOCS` | `1` | `0` : ni documentation Swagger (`/api-docs.html`) ni description OpenAPI (`/api/openapi.json`) |
| `API_TOKEN_RATE_PER_MIN` | `120` | Requêtes par minute et par jeton d'API (voir [Documentation interactive et outils tiers](#documentation-interactive-et-outils-tiers)) |
| `SECRETS_KEY` | — | Clé de chiffrement des clés Mailjet et HelloAsso des structures (voir [Connexion Mailjet](#connexion-mailjet)) ; sans elle, ni Mailjet ni HelloAsso ne peuvent être connectés |
| `MAX_BODY_BYTES` | `1048576` | Taille maximale d'une requête (1 Mo) ; 16 Mo pour les envois de fichiers (pièces jointes, import, logo). Au-delà : 413 |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | *(vide)* | Connexion avec Google (voir « Connexion avec Google ») ; sans eux, aucun bouton Google |
| `HELLOASSO_IP_CHECK` | `1` | `0` : accepte les notifications HelloAsso de n'importe quelle adresse IP (derrière un proxy dont l'IP cliente est illisible) ; le jeton secret de l'adresse reste exigé |
| `BACKUP_KEEP` | `14` | Sauvegardes quotidiennes conservées dans `data/backups/` |
| `ALERT_EMAIL` | — | Destinataires des alertes (séparés par des virgules) ; vide : les super administrateurs ayant une adresse e-mail |
| `TRUSTED_PROXY_HOPS` | `1` | Proxys de confiance devant l'API (Traefik : 1 ; 0 si exposée directement) : adresse IP réelle pour la limitation des tentatives |
| `CORS_ORIGINS` | — | Origines autorisées à appeler l'API depuis un navigateur ; vide : aucune |
| `RATE_LIMIT` | `1` | `0` désactive la limitation des tentatives (tests) |
| `FES_MODEL` | `FES2014` | Modèle par défaut (`FES2014` ou `FES2022`), pour le téléchargement et les calculs, tant qu'aucun n'est choisi dans l'administration |
| `FES_DIR` | `./models` | Dossier hôte des fichiers NetCDF |
| `MAREE_HOST` | — | Domaine public routé par Traefik (obligatoire) |
| `TRAEFIK_PROVIDER_TOKEN` | — | Jeton du fournisseur HTTP de Traefik pour les domaines des pages vitrines (voir [Nom de domaine d'une page vitrine](#nom-de-domaine-dune-page-vitrine)) ; vide : désactivé |
| `API_PORT` | `8000` | Port exposé sur l'hôte, en local uniquement (`docker-compose.local.yml`) |
| `HOST_UID`, `HOST_GID` | `1000` | Utilisateur propriétaire de `./data` et `./models` |
| `MAIL_BACKEND`, `APP_BASE_URL`, `SMTP_*` | — | Envoi d'e-mails (invitations, mot de passe oublié) : voir [Comptes](#comptes-structures-et-préférences) |

Côté application, `tide_model.py` lit `TIDE_MODEL_DIRECTORY` (fixé à `/models` dans les conteneurs) et `TIDE_MODEL_NAME` (défaut `FES2014`).

> **Choix du modèle** : le modèle utilisé pour les calculs se choisit dans l'administration (**Données et tâches → Modèle utilisé pour les calculs**) et est enregistré en base ; `FES_MODEL` ne sert que tant qu'aucun choix n'a été fait. Télécharger le modèle avant de lancer des calculs avec lui.

### Derrière Traefik

Le service `api` est exposé par le reverse proxy mutualisé [traefik-proxy](https://github.com/jejedu22/traefik) : il rejoint le réseau externe `proxy` et ne publie aucun port sur l'hôte. Le routeur `maree` sert `MAREE_HOST` en HTTPS (certificat Let's Encrypt, middlewares `default@file` : en-têtes de sécurité + compression). `worker` et `scheduler` restent sur le réseau interne du projet.

1. Démarrer la stack Traefik (elle crée le réseau `proxy`) ;
2. Faire pointer `MAREE_HOST` vers le serveur dans le DNS ;
3. Dans `.env` : `MAREE_HOST`, `COOKIE_SECURE=1`, `APP_BASE_URL=https://<MAREE_HOST>` ;
4. `docker compose up -d --build`.

Traefik ne route le conteneur qu'une fois son healthcheck au vert (quelques secondes après le démarrage). **Après une mise à jour qui modifie la base** (nouvelle migration), l'API sauvegarde d'abord la base (`data/backups/avant-migration/`) puis applique les migrations avant de répondre : selon la taille de la base, cela peut prendre une à plusieurs minutes, pendant lesquelles Traefik répond « 404 page not found ». Suivre l'avancement avec `docker compose logs -f api` (lignes `[migrations]` puis `[démarrage] base prête en … s`). Le build garde le cache de pip (BuildKit) : ajouter une dépendance ne retélécharge pas les autres.

**En local, sans Traefik** : `docker-compose.local.yml` publie l'API sur `API_PORT` et désactive le cookie sécurisé :

```bash
docker network create proxy    # une seule fois, si la stack Traefik ne tourne pas
docker compose -f docker-compose.yml -f docker-compose.local.yml up -d --build
```

## Installation sans Docker

```bash
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
```

Télécharger le modèle FES (le script `fetch_aviso_fes.py` est fourni par pyTMD) :
Télécharger le modèle FES (le script `fetch_aviso_fes.py` est fourni par pyTMD) :

```bash
export AVISO_USERNAME=... AVISO_PASSWORD=...
fetch_aviso_fes.py --directory /data/tide_models --tide FES2014

export AVISO_USERNAME=... AVISO_PASSWORD=...
fetch_aviso_fes.py --directory /data/tide_models --tide FES2014

export TIDE_MODEL_DIRECTORY=/data/tide_models
export FES_MODEL=FES2014              # ou FES2022 (défaut, sauf choix fait dans l'administration)
```

Précalculer puis lancer :

```bash
python -m app.precompute --port binic --year 2026
uvicorn app.main:app --reload
```

## Précalcul

```bash
# Port du catalogue (nom insensible à la casse)
python -m app.precompute --port "Saint-Quay-Portrieux" --year 2027

# Point personnalisé : un spot précis plutôt que le port d'attache
python -m app.precompute --name "Caffa (Erquy)" --lat 48.646 --lon -2.478 --offset-zh 6.2 --year 2027
# Point personnalisé : un spot précis plutôt que le port d'attache
python -m app.precompute --name "Caffa (Erquy)" --lat 48.646 --lon -2.478 --offset-zh 6.2 --year 2027
```

| Option | Description |
|---|---|
| `--port` | Port du catalogue (`app/ports_catalog.py`) |
| `--name`, `--lat`, `--lon` | Point personnalisé (remplace `--port`) |
| `--offset-zh` | Niveau moyen au-dessus du zéro des cartes, en m ; prioritaire sur le catalogue |
| `--year` | Année à calculer (obligatoire) |
| `--model` | Modèle pyTMD (défaut : modèle choisi dans l'administration, sinon `FES_MODEL`, sinon `FES2014`) |
| `--timezone` | Défaut `Europe/Paris` |
| `--step-minutes` | Pas de calcul, défaut 10 |
| `--no-checks` | Écrire même si les contrôles de cohérence échouent (diagnostic uniquement) |

Compter plusieurs minutes par port. Relancer une année déjà présente la remplace proprement.

**Contrôles de cohérence.** Avant d'écraser l'année précédente, le précalcul vérifie ses résultats (`app/checks.py`) : alternance PM/BM, 1 300 à 1 600 étales par an, 3 h 30 à 9 h entre deux étales, amplitude plausible, aucun trou aux bords de l'année ni de jour sans étale, coefficients présents et entre 20 et 120, horaires solaires complets et ordonnés. Au moindre doute la tâche échoue (code 1) et **la base reste inchangée** ; le journal de la tâche dit pourquoi.

Le script avertit si la basse mer la plus basse passe à plus de 0,30 m sous le zéro des cartes, signe d'un `offset_zh_m` probablement trop faible.

## Ports et zéro des cartes

FES donne des hauteurs par rapport au **niveau moyen**. Pour obtenir des hauteurs comparables à l'annuaire SHOM (au-dessus du **zéro hydrographique**), chaque port porte un décalage `offset_zh_m` dans `app/ports_catalog.py`.

Le catalogue contient les **133 sites d'api-maree.fr** (liste publique `GET https://api-maree.fr/sites`, avec identifiant, nom et coordonnées de la station), **complétés par les Références Altimétriques Maritimes (RAM) du Shom** : l'onglet Ports de l'administration les propose pour pré-remplir le formulaire, y compris le niveau moyen et l'identifiant `api_maree_site` (recalage). Leurs coordonnées sont celles de la station et peuvent tomber à terre ou hors du modèle FES : les ajuster à l'eau avant le calcul.

### Ports et niveaux moyens du Shom (Manche et Atlantique)

`app/data/ram_manche_atlantique.json` reprend les **183 sites des 13 zones Manche et Atlantique** des RAM du Shom qui ont un niveau moyen (nom, zone, coordonnées de l'observatoire, colonne « NM »), sous **Licence Ouverte 2.0** (source à citer : Shom). `app/ram.py` :

- **complète le catalogue** : niveau moyen des ports du catalogue qui n'en avaient pas (une valeur saisie dans `ports_catalog.py` est gardée), et sites du Shom absents du catalogue ;
- **associe un port à un site du Shom** : même nom (à 25 km près), sinon un mot distinctif commun (« Audierne » / « Audierne (Quai Pelletan) », à 10 km près), sinon le site le plus proche à moins de 1,5 km ;
- **importe** (onglet Ports → *Importer les ports de la Manche et de l'Atlantique (Shom)*, super administrateurs) : choix des zones, aperçu (`POST /api/admin/ports/import-ram/preview`), puis import (`POST /api/admin/ports/import-ram`) qui crée les ports manquants — **sans** recalcul annuel automatique, à activer port par port — et renseigne le niveau moyen des ports existants qui n'en ont pas. Les niveaux *estimés* (api-maree.fr) sont remplacés par défaut ; les niveaux saisis à la main ne le sont que sur demande, et les écarts sont listés.

> Les valeurs saisies avant cet import diffèrent du Shom : Binic 6,68 m (Shom 6,36), Saint-Quay-Portrieux 6,57 (6,46), Erquy 6,62 (6,33), Brest 4,32 (4,14). Elles sont gardées dans le catalogue ; l'import les signale et peut les aligner.

Mise à jour des données : `python -m app.ram refresh` (service WFS du Shom), ou `python -m app.ram refresh fichier.json` à partir d'un GeoJSON téléchargé depuis ce service.

### Filtrer les ports (onglet Ports)

Au-dessus de la liste des ports enregistrés : recherche par nom (sans tenir compte des accents), niveau moyen (renseigné, estimé, à renseigner), années calculées (au moins une, aucune, avec ou sans l'année choisie, calculée avec un ancien modèle), api-maree.fr (avec ou sans site, recalés, recalage à faire) et recalcul annuel. Les filtres sont gardés le temps de la session ; le nombre de ports affichés est indiqué. Une liste filtrée propose **« Calculer <année> pour ces N ports »** : une tâche de précalcul par port affiché (les ports sans niveau moyen sont laissés de côté ; une tâche déjà en attente n'est pas dupliquée).

### Estimer les niveaux moyens manquants

Le bouton **Estimer les niveaux moyens manquants** (onglet Ports, super administrateurs) renseigne `offset_zh_m` des ports qui ont un site api-maree.fr et pas de niveau moyen (`app/level_estimate.py`, `POST /api/admin/ports/estimate-levels`). Pour chaque port, une requête récupère les hauteurs d'eau horaires sur **708 h** (un cycle complet vive-eau / morte-eau) ; leur **moyenne** est le niveau moyen au-dessus du zéro des cartes, la même grandeur que le « niveau moyen de la référence » du recalage. Le navigateur traite les ports par lots de 5 (le quota d'api-maree.fr est de 360 requêtes par heure, `API_MAREE_KEY` requise) et affiche les échecs : série lacunaire, hauteurs sous −1,5 m (autre référentiel) ou niveau hors de 0,3–20 m.

La valeur est une **estimation** (quelques centimètres d'écart avec le Shom, davantage en estuaire) : le port porte l'étiquette « estimé » (`ports.offset_estimated`, migration 24) jusqu'à ce qu'un niveau soit saisi à la main. Le recalage signale déjà un écart de plus de 15 cm entre ce niveau et celui de la référence. L'API accepte aussi `port_id` pour ré-estimer un port précis, même renseigné.

Source officielle : colonne « NM » des Références Altimétriques Maritimes (RAM) du Shom, sur [data.shom.fr](https://data.shom.fr) ou [data.gouv.fr](https://www.data.gouv.fr).

### Étales parasites (estuaires)

En estuaire (Rochefort sur la Charente, pont de Térénez sur l'Aulne) ou sur les côtes à « tenue du plein », la courbe calculée peut onduler de quelques centimètres autour d'une pleine mer et faire naître une fausse paire PM/BM. `tide_model.drop_minor_swings` les retire après la détection : une paire d'étales voisines est supprimée si son écart de hauteur est inférieur à 30 cm (`MIN_SWING_M`, le même seuil que le contrôle d'amplitude) ou si elle tient en moins de 3 h 30 (`MIN_SWING_GAP`, le seuil du contrôle de cadence) ; deux PM qui se suivent alors gardent la plus haute (deux BM, la plus basse). Une marée normale n'est pas touchée.

### Vacances scolaires par académie

Les vacances viennent de l'open data de l'Éducation nationale (jeu « fr-en-calendrier-scolaire »), **par académie** (le découpage en zones A, B, C change, pas l'académie ; la zone est gardée pour l'affichage).

- **Port** : académie déduite de sa position (`app/academies.py`, sans réseau, points en mer compris) sur la côte Manche-Atlantique — Lille jusqu'à l'Authie, Amiens jusqu'à la Bresle, Normandie jusqu'au Couesnon (îles Chausey comprises), Rennes jusqu'à la Vilaine (Houat, Hoëdic, Belle-Île comprises), Nantes jusqu'à la baie de l'Aiguillon (pointe de l'Aiguillon comprise), Poitiers (Charente-Maritime, rive droite de la Gironde jusqu'à 45,33°), Bordeaux (Médoc, Gironde, Landes, Pyrénées-Atlantiques). Ailleurs (Méditerranée…), ou pour corriger : onglet Ports → Modifier → *Académie des vacances scolaires* (colonne `ports.academy`, vide = d'après la position). L'académie s'affiche sous les coordonnées (✎ : choisie à la main).
- **Structure** : *Créneaux → Vacances scolaires du calendrier* — par défaut celle de son port d'attache, ou une autre académie (`structures.school_academy`, migration 40).
- **Affichage** : recherche par étale et par hauteur d'eau → académie **du port choisi** (indiquée dans la légende, avec sa zone) ; calendrier des créneaux choisis → académie **de la structure** ; visiteur sans structure → `SCHOOL_ACADEMY` (Rennes par défaut), qui sert aussi aux ports hors Manche-Atlantique sans académie choisie.
- **Synchronisation** : chaque mois et par le bouton de l'administration (`python -m app.calendar_fr`, ou `--academy X` pour une seule), pour **toutes les académies utilisées** (ports, structures, valeur par défaut) ; un échec sur l'une n'empêche pas les autres. Le précalcul d'un port met à jour son académie, et le choix d'une nouvelle académie pour une structure la télécharge aussitôt. L'administration (Données et tâches) et le contrôle de santé donnent l'état par académie.

### Coefficients

Le coefficient (échelle 20–120) est une notion française définie à Brest. Il n'est pas fourni par pyTMD : il est estimé à partir de la hauteur de chaque PM de Brest au-dessus du niveau moyen, divisée par l'unité de hauteur (`U_BREST = 3,05 m`), **sans** offset. Chaque PM d'un autre port reçoit le coefficient de la PM de Brest la plus proche ; dans l'API, une BM reçoit celui de la PM voisine. Ces coefficients sont **indicatifs**.

## Recalage sur api-maree.fr

[api-maree.fr](https://api-maree.fr) calcule ses hauteurs à partir de l'atlas régional **Ifremer/PREVIMER** (licence CC BY), plus précis près des côtes que FES, mais seulement sur une fenêtre glissante **J−30 / J+30**. Pour chaque port doté d'un identifiant api-maree.fr :

- **court terme** : les horaires du mois glissant sont **ceux d'api-maree.fr**, repris chaque jour ;
- **long terme** : au-delà, le calcul FES, **recalé** chaque mois sur api-maree.fr.

### Mois glissant (court terme)

Chaque jour à 05:10, la tâche **Mois glissant** (`app/short_term.py`) enregistre, de J−1 à J+29, les hauteurs (pas de 10 min), les pleines / basses mers et les coefficients d'api-maree.fr, **à côté** du calcul FES (qui reste en base) (`/water-levels` et `/tide-extrema` : 6 requêtes par port). Les étales sont déduites de la série api-maree.fr et affinées par interpolation parabolique ; elles coïncident à la minute avec celles d'api-maree.fr. Les jours passés gardent les valeurs api-maree.fr.

- **Coefficients** : ceux d'api-maree.fr (`/tide-extrema`), pris sur la PM api-maree.fr la plus proche (à 30 min près). À défaut, la PM garde le coefficient du calcul FES qu'elle remplace, et le journal le signale.
- **Créneaux déjà choisis** : recalés sur la nouvelle heure de l'étale, comme lors d'un recalcul.
- **Années** : seules les années déjà précalculées sont concernées ; un nouveau précalcul ne touche pas aux horaires api-maree.fr.
- **Contrôle du référentiel** : les hauteurs api-maree.fr et les hauteurs stockées (FES + `offset_zh_m`) sont au-dessus du zéro des cartes. Si leurs moyennes diffèrent de plus de 50 cm (niveau moyen du port erroné, ou site d'un autre port), rien n'est écrit ; au-delà de 15 cm, un avertissement est journalisé.
- Dans l'onglet Ports, l'étiquette **30 j → date** indique la fin de la fenêtre reprise (signalée si elle n'a pas été rafraîchie depuis 2 jours pour un port utilisé, 8 jours sinon ; l'info-bulle donne le rythme), et le bouton **30 jours** la rafraîchit tout de suite.

#### Quota d'api-maree.fr (360 requêtes par heure)

- **Ports utilisés seulement, chaque jour** : du lundi au samedi, la tâche ne passe que sur les ports **utilisés** — port d'attache d'une structure active, créneau à venir, ou recherche (par étale ou par hauteur d'eau) depuis 14 jours (`ports.last_viewed_at`, migration 41). Le dimanche, tous les ports dotés d'un site api-maree.fr (`enqueue short-term --used` / `--all`).
- **Jours nouveaux seulement** : les prédictions d'api-maree.fr ne changent pas d'un jour à l'autre ; un passage ne demande que la fin de la fenêtre (depuis la fin précédente moins un jour de recouvrement) : environ **2 requêtes par port au lieu de 6**. La fenêtre entière est retéléchargée chaque semaine (`short_term_windows.full_refreshed_at`), pour un nouveau site, ou avec `python -m app.short_term --port-id N --full`.
- **Budget et attente** : l'application compte ses requêtes de l'heure (`API_MAREE_HOURLY_BUDGET`, 330 par défaut, marge pour les actions manuelles). Budget épuisé ou réponse 429 d'api-maree.fr : plus aucune requête jusqu'à l'heure de reprise (celle qu'annonce api-maree.fr, sinon l'heure pleine suivante) ; les tâches **Mois glissant** et **Recalage** en cours sont **remises en attente** (« En attente du quota (HH:MM) » dans la liste des tâches) au lieu d'échouer, et le worker passe aux autres tâches. L'administration (Données et tâches → api-maree.fr) affiche les requêtes de l'heure et l'éventuel blocage.

### Recalage du calcul FES (long terme)

**Pourquoi une correction onde par onde.** L'erreur de FES dans un port n'est pas un simple décalage horaire : elle varie d'une marée à l'autre, entre vives-eaux et mortes-eaux, car chaque onde (M2, S2, N2…) a sa propre erreur. De plus, les ondes de petits fonds (M4, MS4, MN4…), fortes en Manche, sont mal rendues par une grille globale, et M6, 2MS6… ne sont pas calculées. Un décalage et un facteur d'amplitude uniques, ajustés sur deux mois, ne corrigeaient donc que l'erreur moyenne, souvent proche de zéro.

**Méthode** (`app/calibration.py`) :

1. la tâche **Recalage** récupère les hauteurs api-maree.fr de J−29 à J+29 au pas de 10 min (6 requêtes par port, sous le quota de 360 requêtes/heure) et calcule FES aux mêmes instants ;
2. l'écart référence − FES est lui-même une marée : il est ajusté par moindres carrés sur M2, S2, N2, K1, O1, M4, MS4, MN4, L2, Q1, M6 et 2MS6, toutes séparables sur deux mois. K2 et P1, trop proches de S2 et K1 pour être séparées sur cette durée, sont **inférées** : elles reçoivent la même correction relative que S2 et K1, dans leur rapport astronomique (0,272 et 0,331). Sans cela, l'erreur sur K2 reviendrait en sens inverse trois mois plus tard ;
3. le précalcul ajoute cette correction à FES pour **toute l'année** : `hauteur = FES(t) + correction(t) + offset_zh_m`.

Sur une marée synthétique de type Saint-Quay-Portrieux (FES sans ondes de petits fonds, erreurs de quelques degrés par onde), l'écart moyen des heures de PM/BM passe de 11 min à moins d'une minute (2 min au pire), dans la fenêtre comme 14 mois plus tard. Sur un vrai port, le résultat dépend de la qualité de la référence ; le journal de la tâche et l'info-bulle de l'administration donnent les écarts mesurés.

Le niveau moyen de la référence n'est pas appliqué, mais un écart de plus de 15 cm avec `offset_zh_m` est signalé dans le journal : c'est une bonne façon de contrôler le niveau moyen saisi.

Mise en place :

- renseigner `API_MAREE_KEY` dans `.env` (clé gratuite sur api-maree.fr) ;
- dans l'administration (onglet **Ports**, **Modifier**), saisir l'**identifiant du site api-maree.fr** du port (ex. `saint-quay-portrieux`, voir la liste des sites sur api-maree.fr), puis cliquer sur **Recaler**.

Le recalage est refait le 2 de chaque mois. S'il change sensiblement (correction modifiée d'au moins 3 cm), les années déjà calculées, à partir de l'année en cours, sont remises en file. Un recalage établi pour FES2014 n'est pas appliqué aux calculs FES2022 (et inversement) : relancer le recalage après un changement de modèle. Un résultat invraisemblable (correction de plus d'1 m sur une onde, écart résiduel de plus de 25 cm, moins de 15 jours de données) est refusé et l'ancien recalage est conservé. Dans l'onglet Ports, la colonne **Recalage** affiche l'écart moyen des heures de PM/BM avant → après, avec la correction de chaque onde en info-bulle. **Modifier → Abandonner le recalage** : les prochains calculs du port n'ont plus de version corrigée (tout le monde voit le calcul brut).

**Recalages faits avec la version précédente** (décalage et amplitude uniques) : ils restent appliqués et sont signalés dans l'administration. Cliquer sur **Recaler** (ou attendre le recalage mensuel) les remplace et relance le précalcul des années à venir.

### Recherche par hauteur d'eau

En plus de la recherche par étale, une page **publique** **`/hauteurs.html`** (visiteurs compris) donne les **plages horaires où l'eau est à la bonne hauteur** : au moins X m pour mettre un bateau à l'eau ou passer une porte de bassin, au plus X m pour un site accessible à marée basse.

- **Hauteurs d'eau** : saisies par les super administrateurs, port par port (`/admin.html` → **Ports** → **Hauteurs d'eau**) : libellé, hauteur au-dessus du zéro des cartes (comme l'annuaire des marées) et sens (« au moins » / « au plus »). Un port peut en avoir plusieurs.
- **Recherche proposée** : réglée par les super administrateurs, structure par structure (`/admin.html` → **Structures**, colonne *Recherche*) : par étale (défaut), par hauteur d'eau, ou les deux. Les liens de l'en-tête des membres suivent, ainsi que le droit de **choisir une plage** comme créneau ; une structure réglée sur la seule hauteur d'eau arrive sur `/hauteurs.html` depuis la recherche. La page elle-même reste ouverte à tous : un visiteur y voit tous les horaires (api-maree.fr et correction), un membre ceux de sa structure et ses indisponibilités. Un super administrateur et un visiteur ont les deux liens.
- **Calcul** (`app/water_windows.py`) : sur la série de hauteurs au pas de 10 min, dans les horaires de la structure (sources de marée), chaque franchissement de la hauteur est interpolé entre deux points ; début arrondi à la minute supérieure, fin à la minute inférieure. Filtres : période, **lumière du jour** (il faut au moins la durée minimale de jour dans la plage ; la colonne *De jour* donne la partie de jour), **durée minimale**. Les plages qui commencent dans la période sont listées, avec leur hauteur maximale (ou minimale), les jours fériés, vacances et indisponibilités.
- **Plage « limite »** : quand l'eau ne dépasse la hauteur que de moins de 20 cm, quelques centimètres d'erreur (niveau moyen du port, modèle) décalent beaucoup les heures : la plage est signalée.
- **Choisir une plage** : comme une étale (type, intitulé, plusieurs créneaux sur la même plage, places, inscriptions) : c'est un **créneau de hauteur d'eau**. **RDV** : début de la plage, arrondi aux 5 minutes inférieures. La hauteur est recopiée : la modifier ou la supprimer ne touche pas les créneaux déjà choisis. Seuls le type et l'intitulé se modifient.
- **Recalage** : quand les horaires changent (précalcul, mois glissant, changement de sources de la structure), le créneau suit sa plage (celle qui la recouvre le plus, sinon la plus proche à 1 h près) ; une plage disparue laisse le créneau tel quel.
- Dans la page **Créneaux**, l'export Excel et les newsletters, le créneau affiche sa hauteur d'eau et sa plage (« ≥ 7,00 m · 09:56 → 14:54 »).
- API : `GET /api/water-thresholds`, `GET /api/water-windows?threshold_id&start&end&daylight&min_minutes` (publiques), `POST /api/selections/height` ; super administrateurs : `/api/admin/water-thresholds`, `POST /api/admin/ports/{id}/water-thresholds`.
- **Mise à jour d'une base existante** (migration n° 6) : toutes les structures restent sur la recherche par étale.

### Horaires de marée par structure

Chaque structure choisit les horaires qu'elle voit, dans `/admin.html` → **Créneaux** → *Horaires de marée* (ses administrateurs) :

- **Mois glissant api-maree.fr** (coché par défaut) : sur J−1 / J+29, les horaires d'api-maree.fr ;
- **Correction du calcul FES** (cochée par défaut) : ailleurs, le calcul FES recalé sur api-maree.fr ;
- tout décocher : le **calcul FES brut** partout.

Pour cela, la base garde jusqu'à trois séries par port (colonne `source` de `tide_extrema` et `tide_heights`) : `fes` (calcul brut), `cal` (calcul corrigé, pour un port recalé, ou dont Brest l'est : coefficients corrigés) et `api` (mois glissant). La table `tide_coverage` dit quelle période chaque série couvre. La lecture compose les séries dans l'ordre de préférence de la structure (`db.tide_sources`), les autres servant en dernier recours pour ne jamais laisser de trou. Le précalcul d'un port recalé écrit les deux calculs (un seul calcul FES : la correction s'ajoute) ; le mois glissant n'écrase plus le calcul FES.

- Les **visiteurs** et les comptes sans structure voient les réglages par défaut.
- Une structure ne **choisit** que des étales de ses horaires ; la recherche rappelle les réglages s'ils ne sont pas ceux par défaut.
- La **note de source** en bas des pages de recherche (étales et hauteurs d'eau) décrit les horaires réellement vus par la structure du compte (`structure.tide_sources` de `/api/auth/me`).
- **Changer de réglage** recale les créneaux choisis **à venir** de la structure sur l'étale correspondante de ses nouveaux horaires (même marée, à 2 h près) : heure, hauteur, coefficient et RDV sont mis à jour. Les autres structures ne sont pas touchées.
- Un recalcul (précalcul, mois glissant) recale les créneaux de chaque structure dans **ses** horaires.
- **Mise à jour d'une base existante** (migration n° 5) : la série unique devient `cal` pour un port recalé, `fes` sinon, et `api` sur la dernière fenêtre du mois glissant. Le calcul brut d'un port recalé n'existe pas encore : les années à venir concernées sont **remises en file de précalcul** automatiquement (onglet *Données et tâches*). D'ici là, une structure qui désactive la correction voit encore le calcul corrigé, et une structure qui désactive api-maree.fr voit encore ses horaires sur la dernière fenêtre.

## Courants de marée aux sites de plongée

Le courant change beaucoup d'un point à l'autre : il est donné **site par site**, à partir des **atlas de courants de marée 2D du SHOM** ([Licence Ouverte 2.0](https://www.etalab.gouv.fr/licence-ouverte-open-licence/), citation obligatoire : « Shom, 2026. Atlas de courants de marée 2D au format netcdf, https://dx.doi.org/10.17183/ATLASCOURANTS2D_NETCDF »).

- **Sites de plongée** : propres à chaque **structure**, saisis par ses administrateurs (`/admin.html` → onglet **Sites de plongée** : carte et liste des sites, placés d'un clic sur la carte) ou par un super administrateur pour la structure choisie : nom et position GPS précise. Seuls les membres de la structure les voient (page Carte, fenêtre Courants). Déplacer un site efface le courant extrait à l'ancienne position et le recalcule.
- **Mise à jour d'une base existante** (migration n° 8) : les sites, jusque-là rattachés aux ports, sont rattachés aux structures dont ce port est le port par défaut (copiés avec leur courant s'il y en a plusieurs) ; un site dont le port n'est le port par défaut d'aucune structure est supprimé.
- **Atlas** : `/admin.html` → **Ports** → *Courants de marée (atlas du SHOM)* : un bouton par zone (Bretagne Nord, Golfe normand-breton, Finistère, Gascogne, Manche, Baie de Seine, Pas-de-Calais) met en file une tâche `currents_atlas` qui télécharge l'archive .7z du SHOM, en extrait les fichiers netCDF dans `data/currents/<ZONE>/` (à côté de la base) puis met à jour les sites. La zone Finistère pèse 780 Mo.
- **Extraction** (`app/shom_currents.py`) : pour chaque site, le fichier le plus fin qui le couvre, puis la maille en mer la plus proche (1,5 km au plus) ; sa série (u, v toutes les heures ou demi-heures, de PM−6 h à PM+6 h, coefficients 45 et 95) est recopiée en base (`site_currents`). Les fichiers ne sont plus lus ensuite.
- **Port de référence** : chaque atlas suit la pleine mer (parfois la basse mer) d'un port de référence (Saint-Malo pour le Golfe normand-breton, Roscoff pour la Bretagne Nord, Brest…). Ce port **doit exister dans l'application avec ses marées calculées** ; sinon le site l'indique (« port de référence Saint-Malo absent… ») : ajoutez-le, calculez-le, puis **Recalculer le courant des sites**.
- **Calcul** (`app/current_calc.py`, méthode des atlas du SHOM) : pleine mer de référence la plus proche et son coefficient, interpolation dans le temps puis entre les coefficients 45 et 95 (extrapolée au-delà) ; vitesse en nœuds, direction vers laquelle porte le courant.
- **Créneaux choisis** : quand la structure a au moins un site avec courant, un bouton **Courants** sur chaque créneau ouvre une fenêtre avec, pour **chaque site de la structure**, la courbe de vitesse toutes les 15 minutes, la direction où porte le courant (flèches toutes les demi-heures), l'**étale de courant** (courant le plus faible, souvent décalée de l'étale de hauteur) et le **courant le plus fort**. Période : étale ± 3 h, plage de hauteur d'eau ± 1 h, ou 6 h à partir du RDV d'un créneau personnalisé (au port ou dans un lieu libre, heure de Paris) ; pas de courant pour un séjour de plusieurs jours.
- Indicatif : courant de surface d'un modèle, hors vent et houle ; à n'utiliser qu'en complément des documents nautiques officiels.
- **Cartes** ([Leaflet](https://leafletjs.com) 1.9.4, licence BSD, hébergé dans `static/vendor/leaflet/` : la CSP n'autorise que les scripts du site) : page **`/carte.html`** (tous les ports de la recherche ; pour un membre, les sites de sa structure classés pour le jour choisi, avec la clarté attendue et leur créneau, et **Proposer** pour en créer un à une étale du jour ; `?jour=AAAA-MM-JJ&site=<id>` garde le choix), carte des ports et de tous les sites dans l'administration (onglet **Ports**, super administrateurs), **saisie d'un site d'un clic** sur la carte (onglet **Sites de plongée** : latitude et longitude remplies, marqueur déplaçable) et petite carte des sites dans la fenêtre **Courants**. Trois fonds au choix, retenus dans le navigateur : plan [OpenStreetMap](https://www.openstreetmap.org/copyright), **carte marine** (« Carte littorale » de la Géoplateforme de l'IGN : cartes marines du SHOM et cartes terrestres de l'IGN, sans clé, niveaux de zoom 6 à 16, non destinée à la navigation) ou photo aérienne de l'IGN, utile pour repérer roches et épaves ; plus le **balisage** [OpenSeaMap](https://www.openseamap.org/) (bouées, feux, épaves) à superposer. Le service de cartes marines de data.shom.fr, lui, est soumis à abonnement. Les tuiles sont chargées depuis ces services (CSP `img-src https:`), ce que signalent les mentions légales.

```bash
python -m app.shom_currents --download GOLFE_NORMAND_BRETON   # télécharge, extrait, met à jour les sites
python -m app.shom_currents --sites                            # recalcule le courant de tous les sites
```

API : `GET /api/dive-sites` (sites de la structure active du compte), `GET /api/dive-sites/{id}/currents?start&end` (courant toutes les 15 min, 3 jours au plus), `GET /api/selections/{id}/currents` (tous les sites de la structure autour d'un créneau choisi) ; administrateurs de la structure (super administrateurs : `?structure_id=`) : `GET` / `POST /api/admin/dive-sites`, `PUT` / `DELETE /api/admin/dive-sites/{id}` ; super administrateurs : `GET /api/admin/currents`, `POST /api/admin/currents/sites`.

## Page d'accueil

`/` (route `home` de `app/main.py`) dépend de qui arrive :

- un **adhérent connecté** (compte rattaché à une structure) est envoyé directement sur **`/mes-creneaux.html`** (les créneaux choisis de sa structure) : c'est son accueil, inchangé ;
- **tout le monde d'autre** (visiteurs, compte sans structure, super administrateur sans structure) voit la **page de présentation** `static/accueil.html` (`accueil.css`, `accueil.js`), faite pour faire connaître Calendive : ce que fait le site, pour qui (sans compte, clubs, adhérents), comment ça marche, ce qui fonde la confiance, et deux appels à l'action (**Chercher des créneaux**, **Créer l'espace de mon club** → `demande-structure.html`). Elle montre aussi les **marées du jour** d'un port au choix, lues dans l'API publique (`/api/ports`, `/api/ports/{id}/tides`), le port choisi étant retenu dans le navigateur ;
- la **recherche de créneaux** n'a pas changé d'adresse : `/index.html` (lien « Recherche » du menu, pour tous).

Le logo de toutes les pages et les liens « Accueil » des pieds de page mènent à `./` : un adhérent revient ainsi à ses créneaux choisis, un visiteur à la présentation. Une connexion depuis la présentation envoie un adhérent à ses créneaux choisis, comme depuis la recherche. La page n'affirme que ce que fait l'application ; à tenir à jour avec les fonctions (`tests/test_home.py` vérifie ses liens et ressources).

## Référencement (SEO)

Tout est dans `app/seo.py` (routeur) et dans les `<head>` des pages statiques :

- **`/robots.txt`** et **`/sitemap.xml`** générés ; les URL absolues (sitemap, `canonical`, Open Graph, JSON-LD) viennent de **`APP_BASE_URL`**, qui doit valoir `https://calendive.fr` en production. Dans `accueil.html`, `__BASE__` est remplacé par cette valeur au service.
- Pages publiques : `canonical`, titre et description uniques, Open Graph / Twitter card (`static/og-image.png`), données structurées JSON-LD (WebSite, WebApplication, Place, BreadcrumbList).
- Pages privées (admin, créneaux choisis, newsletters, plongeurs, rejoindre) : `<meta name="robots" content="noindex">`. `robots.txt` ne les interdit pas, pour que les robots lisent le noindex. Les réponses `/api/` portent `X-Robots-Tag: noindex`.
- **Pages de marées par port**, rendues côté serveur (lisibles sans JavaScript) : `/marees` (liste des ports) et `/marees/{slug}` (horaires de la semaine, PM/BM, hauteurs, coefficients), avec ETag / 304. Un slug inconnu renvoie une 404 HTML en noindex. Ces pages sont dans le sitemap.
- `index.html?port=<nom>` présélectionne un port (liens depuis les pages de marées).

Hors code : déclarer le site dans Google Search Console et Bing Webmaster Tools, y soumettre `/sitemap.xml`, obtenir des liens depuis les sites de clubs et comités. Tests : `tests/test_seo.py`.

## Administration des données

La page `/admin.html` (administrateurs) comporte plusieurs onglets ; ceux des données (Tableau de bord, Structures, Ports, Données et tâches) sont réservés aux super administrateurs.

**Tableau de bord** (`app/dashboard.py`, `GET /api/admin/dashboard`) : chiffres clés (structures, comptes, comptes actifs sur 30 jours, invitations en attente, créneaux à venir, inscriptions sur 30 jours, santé), tableau des structures avec leurs points d'attention (aucun administrateur, aucun type de créneau proposé, pas de port par défaut, aucun administrateur connecté depuis 90 jours, aucun créneau choisi), années calculées par port (l'année en cours manquante est signalée), problèmes de santé et dernières actions du journal.

**Journal** (`app/audit.py`, `GET /api/admin/audit?structure_id&q&before_id&limit`) : chaque requête qui modifie quelque chose (POST, PUT, PATCH, DELETE réussis d'un compte connecté) est enregistrée avec son auteur, sa date, un libellé lisible (« Inscription au créneau », « Modification d'un compte »…), sa cible (nom du créneau, du membre, du port…) et la structure concernée. Les actions personnelles sans intérêt pour l'administration (connexion, préférences, choix de la structure active…) ne le sont pas. Un administrateur de structure voit le journal de sa structure, le super administrateur tout le journal (filtre par structure, recherche, pagination). Conservation : deux ans (purge automatique).

**Ports** : ajout depuis le catalogue (`app/ports_catalog.py`) ou en saisie libre, modification, suppression (avec toutes les données calculées du port), case « recalcul annuel », années calculées (le modèle utilisé en info-bulle ; une année calculée avec un autre modèle que le modèle actuel est signalée), et bouton **Calculer** par port et par année, ou pour tous les ports annuels d'un coup. Un port sans niveau moyen au-dessus du zéro des cartes peut être enregistré mais pas calculé. La page de recherche ne propose que les ports ayant au moins une année calculée.

**Données et tâches** : choix du modèle utilisé pour les calculs (FES2014 ou FES2022, avec l'état de téléchargement de chacun), état du modèle FES (taille, date de mise à jour), téléchargement / mise à jour depuis AVISO+, synchronisation des vacances scolaires, et liste des tâches avec statut, durée, journal en direct et annulation.

**Utilisateurs** : voir [Comptes et préférences](#comptes-et-préférences).

### File de tâches

L'API ne lance jamais de calcul : elle enregistre une tâche dans la table `jobs`, et le service `worker` (`python -m app.jobs worker`) les exécute **une par une** en sous-processus, en recopiant leur sortie dans le journal. Un précalcul peut donc occuper toute sa mémoire (`WORKER_MEM_LIMIT`, 1 Go par défaut) sans toucher au serveur web, et deux calculs ne se marchent pas dessus. Une tâche identique déjà en attente ou en cours n'est pas dupliquée. Chaque tâche de calcul retient le modèle choisi au moment de sa mise en file (visible dans son libellé) : changer de modèle ne modifie pas les tâches déjà prévues.

- Si le worker est arrêté, un bandeau le signale dans l'administration et les tâches restent en attente.
- Sans identifiants AVISO+, le téléchargement est refusé avec un message clair (le script de pyTMD attendrait sinon une saisie au clavier).
- Une tâche tuée par manque de mémoire est signalée comme telle dans son journal.
- Historique : les tâches et leurs journaux sont gardés **30 jours, 1 000 au plus** (`JOBS_KEPT_DAYS`, `JOBS_KEPT` dans `db_jobs.py` ; les 20 plus récentes restent toujours), de quoi garder un calcul groupé de tous les ports. L'administration en affiche 50 (« Afficher plus de tâches »), filtrables par statut (échecs, en cours…) ; « Journal » l'ouvre juste sous la tâche, suivi en direct.
- **Marées dans un fichier à part** : hauteurs, étales, couverture, soleil et années calculées sont dans `data/plongee-marees.db` (à côté de `plongee.db`, rattaché à chaque connexion sous le nom `tides`, tables lisibles sans préfixe). Un précalcul n'y bloque que les autres écritures de marées, jamais les connexions, inscriptions ou journaux de tâches. L'année s'écrit par morceaux de 5 000 hauteurs (un verrou bref à chaque fois), puis une dernière transaction courte remplace étales, soleil et couverture et recale les créneaux. Si la base reste malgré tout occupée, le worker garde le journal en mémoire et réessaie (il ne s'arrête plus sur « database is locked »). La migration 39 déplace les marées d'une base existante (une à quelques minutes selon sa taille : Traefik répond 404 pendant ce temps) puis compacte la base principale. Les sauvegardes quotidiennes ne portent que sur la base principale : les marées se recalculent (onglet Ports). Un seul processus applique les migrations (verrou `data/.migrations.lock`) : le worker et le planificateur attendent que l'API ait fini, sans sauvegarder la base chacun de leur côté. Sur un petit serveur, une grosse migration peut aussi se lancer à part, sans limite de processeur, conteneurs arrêtés : `docker compose down`, puis `docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/data:/srv/maree/data" maree:latest python -m app.migrations run` (`--no-backup` si une sauvegarde récente existe déjà, `MIGRATION_BACKUP=0` a le même effet), puis `docker compose up -d`. Pour la migration 39 sur une grosse base et un disque lent, `python -m app.split_tides` (même commande `docker run`, application arrêtée) fait la même séparation en copiant le fichier d'un bloc au lieu des lignes une à une : quelques minutes au lieu de plusieurs heures.

### Mémoire du conteneur `api` (256 Mo)

Mesures du processus de l'API (uvicorn) : ~75 Mo après l'import de l'application, ~85 Mo au repos avec une base, ~90 Mo après quelques recherches et pages d'administration. Trois choses doivent rester vraies pour qu'il ne grossisse pas :

- **L'API n'importe jamais pyTMD** (avec xarray, pandas, scipy et dask : +100 Mo). Elle lit seulement `database.json` de pyTMD pour la liste des fichiers du modèle (`tide_model._model_database`) ; seul le calcul (worker) importe la bibliothèque. Un test le vérifie.
- **Vérifications de mot de passe plafonnées** : scrypt réserve 16 Mo par calcul, `SCRYPT_CONCURRENCY` (2) en limite le nombre simultané.
- **`MALLOC_MMAP_THRESHOLD_=1048576`** (dans le `Dockerfile`) : les blocs de plus de 1 Mo sont rendus au système dès leur libération. Sans lui, glibc les garde dans chaque thread : 8 connexions simultanées laissaient le processus à plus de 200 Mo.

Pour mesurer : `docker stats` (la mémoire du cache de fichiers, dont la base SQLite, y est comptée et se libère à la demande) ou `docker compose exec api sh -c 'grep VmRSS /proc/1/status'` pour le seul processus.
- Si le worker redémarre pendant une tâche, celle-ci est marquée en échec : il suffit de la relancer.

La base passe en mode WAL pour que l'API continue de répondre pendant qu'un précalcul écrit une année entière.

```bash
# Mettre des tâches en file depuis un terminal
python -m app.jobs enqueue fetch-models --model FES2022
python -m app.jobs enqueue precompute --port-id 3 --year 2027
python -m app.jobs enqueue precompute --auto          # tous les ports annuels, année suivante
python -m app.jobs enqueue calibrate --port-id 3      # recalage api-maree.fr (--all : tous les ports dotés d'un site)
python -m app.jobs enqueue short-term --port-id 3     # mois glissant depuis api-maree.fr (--all : idem)
python -m app.jobs enqueue school-holidays
```

**Mise à jour d'une installation existante** : les ports déjà en base reçoivent automatiquement leur niveau moyen depuis le catalogue quand il y est connu, et sont cochés « annuel ». La variable `MAREE_PORTS` n'est plus utilisée : c'est la case de l'administration qui décide.

## Comptes, structures et préférences

L'application reste utilisable sans compte. Un compte permet d'accéder aux créneaux choisis par sa **structure** et d'**enregistrer ses préférences** : critères du formulaire (port, durée de la période, phase, coefficient max, marge, lumière) et filtres des résultats (bouton **Filtrer**). Elles sont réappliquées à la connexion, puis une recherche est lancée automatiquement. La période est enregistrée comme une **durée** (« 13 jours à partir d'aujourd'hui »), pas comme des dates fixes. La recherche par hauteur d'eau a ses **propres préférences** (port, hauteur d'eau, durée de la période, lumière, durée minimale et filtres du tableau ; `GET`/`PUT /api/me/water-preferences`, table `user_water_preferences`). Sans préférence de port, la recherche propose le **port par défaut de la structure**, choisi par ses administrateurs dans **`/admin.html` → Créneaux**.

### Structures et rôles

Une **structure** (club, groupe…) regroupe des comptes, sa liste de **types de créneaux** et sa liste de **créneaux choisis**. Chaque compte appartient à une ou **plusieurs** structures ([voir plus bas](#plusieurs-structures-par-compte)), avec l'un de ces rôles dans chacune :

| Rôle | Peut |
|---|---|
| **Visualisation** | voir la liste des créneaux choisis par sa structure (et les voir en vert dans la recherche) |
| **Administration** | en plus : choisir et retirer les créneaux de la structure, gérer ses membres (création, rôle, mot de passe, suppression), ses types de créneaux, sa fiche et ses demandes d'adhésion, voir son activité et ses statistiques |
| **Super administrateur** | tout : structures, ports, données et tâches, comptes et types de toutes les structures. Peut aussi appartenir à une structure (il y a alors les droits d'administration) |

Il n'y a pas d'inscription libre (une personne peut seulement demander à rejoindre une structure par son [lien d'adhésion](#fiche-de-la-structure-et-demandes-dadhésion)) : les comptes sont créés sur **`/admin.html` → Utilisateurs**, par un super administrateur (dans n'importe quelle structure) ou par un administrateur de structure (dans la sienne, sans pouvoir créer de super administrateur). Garde-fous : on ne peut ni supprimer son propre compte, ni se retirer ses droits de super administrateur, ni changer son propre rôle de structure ; il reste toujours au moins un super administrateur ; une structure n'est supprimable qu'une fois vide de membres (ses types et créneaux choisis partent avec elle).

### Fonctions, archivage et transfert (super administrateur)

Dans **Administration → Structures**, pour chaque structure :

- **Fonctions…** : courants et sites de plongée, carte, newsletters, fiches plongeurs et CACI peuvent être désactivés (`structures.disabled_features`, `accounts.FEATURES`). Une fonction désactivée disparaît des menus, des pages et de l'API pour les membres et les administrateurs de la structure (le contrôle du CACI à l'inscription aussi) ; ses données sont gardées. La recherche par hauteur d'eau garde son réglage (colonne « Recherche »).
- **Archiver / Réactiver** : une structure archivée n'est plus accessible à ses membres (ni créneaux, ni administration ; un bandeau le leur dit), n'apparaît plus dans les envois aux administrateurs, mais garde toutes ses données. Le super administrateur y garde accès.
- **Transférer…** : rattache des membres choisis à une autre structure, avec leur rôle et leurs profils (le rôle le plus élevé l'emporte s'ils en sont déjà membres), en les gardant dans la structure d'origine ou en les **déplaçant** (retirés de l'origine avec leurs inscriptions à ses créneaux).

### Communication (super administrateur)

**Administration → Communication** (`app/communication.py`) :

- **Bandeaux d'annonce** : un message (information, ou « important » en jaune) affiché en haut de toutes les pages entre deux dates, pour tout le monde (visiteurs compris) ou pour les membres de certaines structures. Chacun peut le masquer (retenu par son navigateur). Supprimé un an après sa fin.
- **E-mail aux administrateurs de structure** : un message envoyé à tous les comptes en administration (avec une adresse, non suspendus) des structures actives, ou de certaines ; la liste des destinataires s'affiche avant l'envoi. Nécessite l'envoi d'e-mails du serveur (`MAIL_BACKEND`).

### Plusieurs structures par compte

Un compte peut appartenir à **plusieurs structures**, avec un **rôle et des profils propres à chacune** (administrateur d'un club, simple membre d'un autre). Un **sélecteur dans l'en-tête** permet de passer de l'une à l'autre. La structure choisie est celle de **la session** : deux navigateurs peuvent être sur deux structures, et la dernière utilisée est reprise à la connexion suivante. Un super administrateur choisit parmi toutes les structures (ou aucune) et y est en administration, sans en être membre.

**Rejoindre une deuxième structure : par invitation.** Un administrateur de structure saisit l'adresse e-mail d'un compte existant dans **Utilisateurs → Inviter un compte existant**, avec le rôle et les profils proposés. Le titulaire du compte voit un bouton **Invitations** dans l'en-tête (et reçoit un e-mail si l'envoi d'e-mails est configuré) ; il rejoint la structure **s'il accepte**, rien ne change s'il refuse. Une invitation vaut 30 jours et peut être annulée par l'administrateur. Un super administrateur peut aussi rattacher directement un compte (Utilisateurs → **Modifier**, choix de la structure).

Garde-fous :

- l'invitation est liée au **compte** qui porte l'adresse au moment de l'invitation, pas à l'adresse (modifiable sans vérification) : changer d'adresse ne permet pas de réclamer l'invitation d'un autre ;
- l'administrateur reçoit **la même réponse** qu'un compte existe ou non à cette adresse, et le nombre d'invitations est limité (30 par heure) : il ne peut pas sonder les comptes des autres structures ;
- le **profil et le mot de passe d'un compte partagé** ne sont modifiables que par son titulaire ou un super administrateur : sinon l'administrateur d'une structure prendrait la main sur un compte qui en administre une autre. Il reste maître du rôle et des profils **dans sa structure** ;
- **retirer** un compte partagé de sa structure ne supprime pas le compte (il reste dans ses autres structures, ses inscriptions à ses créneaux sont retirées) ; supprimer un compte qui n'a qu'une structure le supprime, comme avant ;
- la liste des membres, les newsletters (audiences, désinscriptions, groupes) et les inscriptions se font **par structure**.

Techniquement : table `memberships` (compte, structure, rôle), `user_profiles` par structure, `sessions.structure_id` pour la structure active, `structure_invitations`. `users.structure_id` n'est plus que la structure par défaut (la dernière utilisée). Migration de schéma n° 2 (`app/migrations.py`), reprise automatique des comptes existants.

### Profils

En plus de son rôle (visualisation ou administration), un compte peut recevoir un ou plusieurs **profils**, cumulables, qui ouvrent des fonctions particulières. Un administrateur de structure les attribue aux comptes de sa structure (y compris le sien), un super administrateur à ceux de toutes les structures, dans **Utilisateurs** (création ou **Modifier**). Un profil exige une structure et vaut **dans cette structure seulement**.

| Profil | Ouvre |
|---|---|
| **Gestionnaire** | les [newsletters](#newsletters) de la structure : rédaction, envoi et suivi des envois ; la [validation des certificats médicaux](#fiche-plongeur-et-certificat-médical-caci) (page **Plongeurs**). Un administrateur n'y a pas accès d'office : il se l'attribue s'il en a besoin |
| **Inscriptions** | [inscrire d'autres membres](#inscrire-dautres-membres) de la structure sur les créneaux, et retirer leur inscription (un encadrant qui inscrit ses élèves, par exemple). Un administrateur de structure a ce droit d'office |
| **Créneaux** | organiser les créneaux comme un administrateur (choisir, ajouter, modifier, dupliquer, retirer, places), inscrire des membres et [pointer les présences](#feuille-de-présence), **sans** l'administration (membres, réglages) : un directeur de plongée, par exemple |

Le catalogue des profils est dans `app/accounts.py` (`PROFILES`) ; les profils d'un compte, dans la table `user_profiles` (par structure).

### Fiche plongeur et certificat médical (CACI)

Chaque compte a une **fiche plongeur** (`app/diver.py`), qu'il remplit dans le menu du compte → **Ma fiche plongeur** : niveau de plongeur et d'encadrement (catalogues FFESSM `DIVER_LEVELS`, `INSTRUCTOR_LEVELS`), autres qualifications, numéro de licence et **lien du QR code** de la licence numérique (adresse `https://`, affichée en QR code dans l'application grâce à [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator), licence MIT, hébergé dans `static/vendor/qrcode/`, chargé à la demande).

- **CACI** : le membre saisit la **date** de son certificat (jamais le document). Elle est **en attente** jusqu'à sa validation par un compte au profil **Gestionnaire** de la structure (ou un super administrateur) ; une date saisie par un gestionnaire est validée d'office, une date changée redevient en attente.
- **Validité** : `caci_validity_months` mois à compter de la date (12 par défaut), réglable par structure.
- **Vérification** (`/admin.html` → **Créneaux** → *Certificat médical*, désactivée par défaut) : l'inscription à un créneau est **refusée** sans CACI, ou si le CACI n'est plus valable **le jour de la plongée** (dernier jour pour un séjour), validé ou non ; une date **en attente** et valable ne bloque pas. Le contrôle vaut aussi quand un administrateur ou le profil Inscriptions inscrit un membre (tous ou aucun, avec le motif par membre). Le membre est prévenu par un bandeau dans « Créneaux choisis ».
- **Page Plongeurs** (`/plongeurs.html`, administrateurs et gestionnaires de la structure) : niveaux, licences (QR code), état des CACI, filtre « à valider » / « absent ou expiré », bouton **Valider** (gestionnaires), modification d'une fiche.
- API : `PATCH /api/me/profile` (champs de la fiche et `caci_date`), `GET /api/divers/levels`, `GET /api/divers`, `PUT /api/divers/{id}`, `POST /api/divers/{id}/caci/validate`.
- **Mise à jour d'une base existante** (migration n° 9) : fiches vides, vérification désactivée dans toutes les structures.

### Mode super administrateur (éviter les fausses manœuvres)

Un compte de super administrateur **se connecte sans ses droits** : tant que le **mode super administrateur** n'est pas activé, il voit les mêmes écrans et a les mêmes droits qu'un **membre de sa structure** (son rôle et ses profils dans celle-ci, comme `GET /api/auth/me` le montre : `is_admin: false`, `super_account: true`). Sans structure, il est vu comme un compte sans structure. Il ne peut pas non plus se mettre dans une structure dont il n'est pas membre.

- **Activer** : bouton **Mode super admin** de l'en-tête (ou *Activer le mode super admin* dans le menu du compte). Un bandeau rouge rappelle sur toutes les pages que le mode est actif, avec **Quitter le mode super admin**. En le quittant, la session revient à une structure dont le compte est membre, et un éventuel aperçu s'arrête.
- **Menus séparés** : sur `/admin.html`, les onglets de **Super administration** (Tableau de bord, Structures, Ports, Données et tâches, Communication, Exploitation ; toute la plateforme, filet rouge) forment un groupe distinct de ceux de l'**administration d'une structure** en trois groupes : **Suivi** (Activité, Journal), **Le club** (Ma structure, Sites de plongée, Créneaux, Paiements, Mailjet) et **Les membres** (Utilisateurs, Pilotes et DP). Le menu est à gauche ; sous 1200 px, il occupe son propre écran et « ‹ Menu » y ramène. Sans le mode, seul ce dernier groupe est visible, avec les droits du rôle du compte dans sa structure.
- **Structure retrouvée** : hors mode, un super administrateur de passage dans une structure dont il n'est pas membre retrouve, à la connexion suivante, sa première structure de membre (avec son rôle et ses profils, dont Gestionnaire pour les newsletters). Le rôle dont il dispose hors mode est celui de son appartenance : à modifier dans Utilisateurs si besoin.
- **Par session** : chaque connexion repart désactivée (changer son mot de passe ou se reconnecter aussi) ; un autre navigateur n'est pas affecté (`sessions.super_mode`, migration 25).
- **Double authentification** : quand elle est obligatoire (`TOTP_SUPER_ADMINS`), le compte doit la mettre en place dès la connexion, et le mode ne peut pas être activé sans elle.
- **Journal** : chaque activation ou sortie du mode figure dans le journal d'activité.
- **API** : `PUT /api/me/super-mode` `{"enabled": true|false}` (comptes de super administrateur) ; l'aperçu ci-dessous exige le mode activé. Les jetons d'API restent refusés aux comptes de super administrateur, mode ou non. Le mode maintenance (écritures bloquées) laisse passer le compte de super administrateur même sans le mode, pour qu'il puisse l'activer.

### Voir comme un autre rôle (super administrateur)

Un super administrateur (mode activé) peut afficher l'application **comme un autre rôle**, pour vérifier ce que chacun voit : bouton **Voir comme…** de l'en-tête, puis le rôle (**administrateur de structure**, **membre en visualisation** ou **compte sans structure**), la structure et, éventuellement, des profils (Gestionnaire, Inscriptions). Un bandeau rappelle l'aperçu sur toutes les pages, avec **Changer** et **Quitter l'aperçu**.

- **Fidèle** : l'API applique les droits du rôle choisi (pages, menus, données visibles), comme pour un vrai compte de ce rôle ; le compte n'est plus super administrateur pendant l'aperçu.
- **Lecture seule** : toute modification est refusée (403) pendant l'aperçu, sauf le changer, le quitter ou se déconnecter. Rien n'est créé ni modifié dans la structure.
- **Propre à la session** : seul ce navigateur est en aperçu ; une nouvelle connexion repart sans aperçu.

`PUT /api/me/preview` (`{"role": "manager" | "viewer" | "none", "structure_id": …, "profiles": […]}`) le démarre, `DELETE /api/me/preview` le quitte ; colonnes `sessions.preview_role` et `preview_profiles` (migration n° 7). Pour voir l'application **sans être connecté**, une fenêtre de navigation privée suffit.

### Connexion Mailjet

Les newsletters partent par [Mailjet](https://www.mailjet.com), avec le compte Mailjet **de chaque structure**. Un administrateur de la structure (ou un super administrateur) le connecte dans **`/admin.html` → Mailjet** :

1. clé API et clé secrète (compte Mailjet → Paramètres du compte → Gestion des clés API) ;
2. adresse et nom d'expéditeur : l'adresse doit être **validée chez Mailjet** (Adresses et domaines d'expéditeur), seule ou par son domaine ;
3. **Enregistrer et tester** vérifie que les clés sont acceptées et que l'adresse est validée ; **M'envoyer un e-mail de test** écrit à l'adresse du compte connecté.

Les clés sont **chiffrées** en base (Fernet, bibliothèque `cryptography`) avec `SECRETS_KEY`, et ne sont plus jamais renvoyées par l'API : l'interface n'en montre que les 4 derniers caractères. Pour en changer, on saisit les deux de nouveau.

```bash
# Générer SECRETS_KEY (une fois), puis la mettre dans .env et la sauvegarder à part
docker compose run --rm --entrypoint python api -m app.secrets_store generate
```

Perdre ou changer `SECRETS_KEY` rend les clés enregistrées illisibles : le test de connexion le signale, et il suffit de les ressaisir. Les e-mails de service (invitations, mot de passe oublié) restent envoyés par le SMTP de l'application (`MAIL_BACKEND`).

**Suivi des envois** : **Activer le suivi** (même onglet) donne à la structure une adresse de suivi secrète (`/api/mailjet/events/<jeton>`) et la déclare chez Mailjet pour les événements remis, ouvert, cliqué, rebond, bloqué, indésirable et désinscription. Sans suivi, les rapports ne montrent que les envois et les refus. Changer de clés désactive le suivi (autre compte Mailjet possible) : il suffit de le réactiver. En cas d'échec de l'activation automatique, l'adresse à déclarer à la main est affichée.

### Newsletters

Page **`/newsletters.html`** (lien « Newsletters » de l'en-tête), réservée au profil **Gestionnaire** de la structure.

- **Rédaction** : objet, pré-en-tête facultatif, destinataires, contenu dans un format simple (titres `##`, `**gras**`, `*italique*`, liens `[texte](https://…)`, listes `- `, bouton `[[Texte|https://…]]`, image `![description](https://…)`, séparateur `---`, et `{{prenom}}`, `{{nom}}`, `{{structure}}` remplacés pour chaque destinataire). Barre de mise en forme et **aperçu en direct**, en HTML et en texte, rendu par le serveur exactement comme à l'envoi (`app/newsletter_render.py` ; tout le texte saisi est échappé, liens et images limités à `http(s)` et `mailto:`).
- **Pièces jointes** (`app/attachments.py`) : sous le contenu, **+ Joindre un fichier** (brouillon seulement). **Formats** : PDF, images (PNG, JPEG, WebP, GIF), Word `.docx`, Excel `.xlsx`, OpenDocument `.odt` et `.ods`, reconnus à leur **signature** et non à leur nom (un exécutable renommé en `.pdf` est refusé ; macros `.docm` / `.xlsm`, anciens `.doc` / `.xls` et archives refusés) ; le nom enregistré prend l'extension du format reconnu. **Limites** : 5 fichiers et **8 Mo au total** par newsletter, 413 / 422 au-delà. Chaque destinataire reçoit les fichiers avec son e-mail (`Attachments` de l'API Mailjet v3.1, test `[TEST]` compris). Mailjet plafonne un appel d'envoi à 15 Mo, pièces jointes en base64 (+ 33 %) répétées dans chaque message : l'envoi passe de 50 messages par appel à moins selon le poids des fichiers (**un seul message par appel à 8 Mo**), donc plus lentement. Les fichiers sont stockés **dans la base** (`newsletter_attachments`, migration 27) avec la newsletter : copiés par *Dupliquer*, supprimés avec elle, sauvegardés avec la base ; ils se téléchargent depuis l'éditeur et sont listés dans le rapport d'envoi. Ils ne se modifient plus une fois la newsletter programmée ou envoyée. API : `POST /api/newsletters/{id}/attachments?filename=` (corps : le fichier), `GET` / `DELETE /api/newsletters/{id}/attachments/{attachment_id}` ; les newsletters détaillées portent `attachments` et `attachment_limits`.
- **Destinataires** : tous les membres, les administrateurs, les membres en visualisation, un **groupe d'envoi**, ou les inscrits à un créneau à venir ; comptes ayant une adresse e-mail, moins les désinscrits. Le nombre est affiché ; la liste est **figée au moment de l'envoi**.
- **Groupes d'envoi** : listes nommées de membres de la structure (« Encadrants », « Préparants N1 »…), créées et modifiées par les gestionnaires depuis la page Newsletters (recherche, tout cocher / décocher). Un membre peut être dans plusieurs groupes ; un compte qui quitte la structure n'est plus visé. Supprimer un groupe ne change pas les newsletters déjà envoyées.
- **Créneaux choisis automatiques** : le bouton **Créneaux…** insère un bloc `[[creneaux:30]]` (les 30 prochains jours à partir du jour de l'envoi) ou `[[creneaux:2026-11-01:2026-11-30]]` (entre deux dates). Il devient la liste des créneaux choisis par la structure sur la période (date, RDV, lieu, intitulé, étale et coefficient, type), suivie d'un lien « Voir les créneaux et s'inscrire ». Elle est **calculée au moment de l'envoi** : une newsletter programmée montre les créneaux à jour.
- **M'envoyer un test** (objet préfixé « [TEST] »), **Envoyer…** (confirmation avec le nombre de destinataires), **Programmer…** (à 5 minutes près, annulable tant que l'heure n'est pas venue), **Dupliquer**, **Supprimer**. Seul un brouillon se modifie.
- **Envoi** par le worker (`app/newsletter_send.py`, tâche « Envoi de la newsletter #N »), par lots de 50 (Send API v3.1). Chaque e-mail porte le suivi des ouvertures et des clics, un lien de désinscription personnel et l'en-tête `List-Unsubscribe` (désinscription en un clic des messageries). Une panne de Mailjet arrête l'envoi en « Échec » : **Reprendre l'envoi** vise seulement les destinataires restants. Une même newsletter ne peut pas partir deux fois.
- **Rapport** : destinataires, envoyés, délivrés, ouverts, cliqués (avec les taux), rebonds, bloqués, indésirables, désinscrits, refusés ; liens cliqués ; détail par destinataire avec filtres et recherche ; export Excel. Suivi de l'envoi en cours. Les ouvertures sont sous-estimées (images bloquées par certaines messageries).
- **Désinscription** : le lien mène à `/desinscription.html`, qui demande confirmation (les messageries ouvrent les liens toutes seules). Elle vaut pour toutes les newsletters de la structure. Un signalement comme indésirable désinscrit aussi. La personne peut se réinscrire dans **Mon compte** (« Recevoir les newsletters de ma structure »), où elle peut aussi se désinscrire. La liste des désinscrits est visible des gestionnaires.

### Paiement HelloAsso : sorties et cotisation

Chaque structure peut brancher **son compte HelloAsso** (`app/helloasso.py`, `app/payments.py`, `app/payments_core.py`) : le membre paie sur la page HelloAsso, l'argent va **directement à l'association** (HelloAsso est gratuit pour elle, financé par les contributions volontaires des payeurs) et Calendive ne voit jamais de coordonnées bancaires.

- **Rien d'affiché sans réglages** : tant que la connexion n'est pas enregistrée et qu'un usage n'est pas activé, l'interface des membres ne montre aucun prix, bouton ni menu de paiement (`GET /api/auth/me` : `payments: null`).
- **Réglages** (Administration → **Paiements**, administrateurs de la structure) : identifiant de l'association, `client_id` / `client_secret` (HelloAsso : Mon compte → Intégrations et API ; **chiffrés** par `SECRETS_KEY`, jamais renvoyés), **mode test** (bac à sable `api.helloasso-sandbox.com`), **usages** à activer séparément (*paiement des sorties*, *cotisation*), bouton de test de connexion. `APP_BASE_URL` doit être en **https** (HelloAsso n'accepte que des adresses de retour sécurisées).
- **Sorties** : prix **par type de créneau** (Administration → Créneaux → Modifier, une fois l'usage activé), avec **« gratuit pour les encadrants »** (membres dont la fiche plongeur porte un niveau d'encadrant). Le paiement est **facultatif** : un membre inscrit (place confirmée) voit **Payer 25,00 €** sur son créneau, puis **✓ Payé** ; l'inscription n'en dépend jamais. L'administration (et le profil Inscriptions) voit qui a payé (`€` dans la liste des inscrits) ; chacun ne voit que son propre paiement.
- **Cotisation** : montant unique, **début de saison réglable** (`MM-JJ`, 1er septembre par défaut ; un paiement vaut jusqu'à la veille du début de la saison suivante). Le membre la règle depuis **Ma cotisation** (menu du compte) ; un administrateur enregistre à la main une cotisation reçue par chèque ou en espèces (Paiements → Cotisation des membres). Case **« cotisation obligatoire »** : sans cotisation à jour **aujourd'hui**, l'inscription à une sortie est refusée (409), pour le membre comme pour un tiers qui l'inscrit.
- **Licence FFESSM** (facultative) : un montant à part, à renseigner dans Paiements ; il suppose la cotisation activée. Le membre la règle avec la cotisation en **un seul paiement** (case « Ajouter la licence ») ou seule, plus tard, depuis **Ma cotisation et licence** ; l'administrateur peut aussi l'enregistrer à la main. Elle vaut pour la saison comme la cotisation, mais ne la remplace pas et ne débloque pas l'inscription : seul le montant est encaissé par le club, qui règle la licence à la fédération. Migration 29.
- **Réduction sur la cotisation** : un administrateur applique un pourcentage (0 à 100 %) à la cotisation d'un adhérent (Paiements → Cotisation et licence des membres, colonne *Réduction* ; `PUT /api/admin/helloasso/members/{id}/discount`). Le membre voit le prix réduit dans **Ma cotisation**, l'enregistrement à la main utilise lui aussi le montant réduit, et la réduction est recopiée sur le paiement (libellé « réduction 50 % »). Elle ne s'applique qu'aux paiements à venir, jamais à la licence FFESSM. À **100 %** la cotisation est offerte : le membre la valide d'un clic sans passer par HelloAsso, et elle compte comme payée pour la saison. Migration 31.
- **Confirmation** : jamais d'après l'adresse de retour du navigateur. Au retour (`mes-creneaux.html?paiement=<id>`) ou à la réception d'une notification, Calendive **relit la demande chez HelloAsso** (`GET /v5/organizations/{slug}/checkout-intents/{id}` : une commande n'existe que si le paiement a abouti). Une demande sans paiement après 45 minutes est considérée abandonnée. **Notifications (facultatives)** : l'adresse affichée dans l'onglet (`/api/helloasso/notifications/<jeton secret>`) se déclare dans HelloAsso (Mon compte → Intégrations et API → URL de notification) ; elle ne fait que déclencher la relecture, et n'accepte que l'adresse IP d'envoi de HelloAsso (`HELLOASSO_IP_CHECK=0` pour désactiver ce contrôle derrière un proxy). La signature des notifications est réservée aux partenaires HelloAsso.
- **Remboursements** : manuels. Un paiement reçu pour une sortie **annulée**, ou dont l'inscription a été retirée, est signalé **« à rembourser »** ; l'administrateur rembourse dans HelloAsso puis clique **Marquer remboursé**. Liste des paiements filtrable, totaux et **export Excel** dans l'onglet.
- Tables `helloasso_settings` et `payments` (migration 28), colonnes `slot_types.price_cents` / `free_for_instructors`. Les paiements restent après une déconnexion. Tests sans réseau (`tests/test_helloasso.py`) ; l'essai réel se fait sur le **bac à sable** HelloAsso (association de test sur helloasso-sandbox.com, mode test coché).
- API : `GET` / `PUT` / `DELETE /api/admin/helloasso`, `POST /api/admin/helloasso/test`, `GET /api/admin/payments`, `GET /api/admin/helloasso/members`, `POST /api/admin/helloasso/members/{id}/membership`, `POST /api/admin/payments/{id}/refunded`, `DELETE /api/admin/payments/{id}` (paiement manuel) ; membres : `POST /api/selections/{id}/pay`, `POST /api/me/membership/pay`, `GET /api/me/payments/{id}`.

### Demande de création de structure

Un club qui n'a pas encore de structure peut la demander depuis la page publique **`/demande-structure.html`** (lien en bas de la page de recherche et dans la fenêtre de connexion) : nom de la structure, ville ou port d'attache, nom, e-mail, téléphone et message facultatifs, et accord sur le traitement des données.

- La demande est enregistrée, et les super administrateurs qui ont une adresse e-mail sont prévenus (si l'envoi d'e-mails est configuré ; un échec d'envoi n'empêche pas l'enregistrement). Aucun e-mail n'est envoyé à l'adresse saisie, pour que le formulaire ne puisse pas servir à écrire à un tiers.
- Anti-abus : champ piège invisible pour les robots (la demande est ignorée sans le dire), 3 demandes par adresse e-mail et 30 au total par 24 h.
- **`/admin.html` → Structures → Demandes de création** : **Créer la structure** (nom modifiable), puis **Préparer le compte**, qui ouvre « Ajouter un utilisateur » prérempli avec le contact, en administration de la nouvelle structure ; ou **Classer sans suite**, **Remettre en attente**, **Supprimer**.
- Une demande traitée est supprimée au bout d'un an ; une demande en attente reste jusqu'à son traitement.

**Mise à jour d'une base existante** : au premier démarrage, les comptes, types et créneaux existants sont rattachés à une structure « Structure principale » ; les super administrateurs y sont en administration, **les autres comptes en visualisation** (à promouvoir si besoin). Si plusieurs comptes avaient choisi le même créneau, seul le premier choix est conservé.

### Activité et statistiques de la structure

**`/admin.html` → Activité** (premier onglet d'un administrateur de structure ; un super administrateur choisit la structure) :

- **À faire** : réglages manquants (aucun type de créneau proposé, pas de port par défaut, aucun administrateur), certificats médicaux à valider, membres sans CACI valable quand la vérification est active, CACI qui expirent dans les 30 jours, créneaux des 30 derniers jours sans présences pointées, invitations et comptes en attente ;
- **Créneaux à surveiller** : peu remplis dans les 14 prochains jours (aucun inscrit, ou moins de la moitié des places), complets avec une file d'attente, présences à pointer ;
- **Statistiques** sur 3, 6, 12 ou 24 mois (créneaux du jour et passés) : par type (créneaux, inscriptions confirmées, taux de remplissage des créneaux à places limitées, présents, taux de présence parmi les inscrits pointés), par mois, et par membre (inscriptions, présent, absent, excusé, dernier créneau) avec export Excel.

API : `GET /api/admin/structure-dashboard`, `GET /api/admin/structure-stats?months=12` (`app/structure_home.py`).

### Fiche de la structure et demandes d'adhésion

**`/admin.html` → Ma structure**, pour les administrateurs de la structure (`app/structure_profile.py`) :

- **Fiche** : nom (un administrateur de structure peut désormais renommer la sienne), adresse ou port d'attache, e-mail et téléphone de contact, site web, **logo** (PNG, JPEG ou WebP reconnus à leur contenu, 200 Ko au plus, jamais de SVG ; table `structure_logos`, servi par `GET /api/structures/{id}/logo`). Les membres la voient en bas de « Créneaux choisis » (`GET /api/me/structure-card`).
- **Lien d'adhésion** : jeton aléatoire, à activer, remplacer ou désactiver. La page publique `/rejoindre.html#<jeton>` (jeton dans le fragment) montre la fiche et un formulaire (prénom, nom, e-mail, téléphone, message, consentement). La demande est enregistrée (table `join_requests`) et signalée par e-mail aux administrateurs ; **aucun compte n'est créé d'office**, aucun e-mail n'est envoyé à l'adresse saisie. Anti-abus : champ piège, 3 demandes par adresse et 30 par structure sur 24 h, limitation par adresse IP.
- **Utilisateurs → Demandes d'adhésion** : **Créer le compte** (formulaire prérempli), **Inviter son compte** (compte existant dans une autre structure), **Classer sans suite**, **Remettre en attente**, **Supprimer**. Une demande est classée dès que le compte est créé ou l'invitation envoyée ; les demandes traitées sont supprimées au bout d'un an.

### Pilotes et directeurs de plongée (planning)

**Administration → Pilotes et DP** :

- **Rôles** : pour chaque membre, cases **Pilote**, **DP** et **Pilote et DP sur le même créneau** (cumul, possible seulement s'il a les deux rôles). Sans cumul, un créneau a toujours deux personnes différentes.
- **Planning automatique** : sur une période (aujourd'hui → 3 mois par défaut, un an au plus) et pour les types de créneaux choisis (une fosse n'a pas besoin de pilote), chaque créneau non annulé reçoit un DP et un pilote. Les tours sont répartis **au plus juste** : on prend toujours la personne qui en a le moins, donc **chacun est de service au moins une fois** avant que quiconque le soit deux fois, s'il y a assez de créneaux (sinon le résumé liste qui n'a pas de tour). À égalité : on garde pour le rôle le plus rare ceux qui peuvent le tenir (les DP font d'abord les tours de DP), puis un membre **inscrit** au créneau est préféré, puis celui dont le dernier tour est le plus ancien. Personne n'encadre deux créneaux le même jour si on peut l'éviter. Les affectations déjà enregistrées sont gardées et comptées (case à décocher pour tout refaire) ; le passé n'est jamais modifié.
- La proposition est **modifiable** (listes par créneau, tours par personne recalculés en direct) puis **enregistrée** ; le serveur vérifie que chacun a bien le rôle et le cumul.
- Le pilote et le DP s'affichent sur chaque créneau (`pilot`, `dp` dans la liste des créneaux) et dans l'export Excel.
- **Planning enregistré** : tableau récapitulatif par date (date, RDV, créneau, pilote, DP) sur la période choisie, avec les tours par personne, où le pilote et le DP de chaque créneau se **changent à la main** (listes des membres qui ont le rôle, enregistré aussitôt, mêmes contrôles que le planning), et bouton **Exporter en PDF** (A4, généré par le serveur sans dépendance : `app/pdf_table.py`, polices standard Helvetica, en-têtes répétés et pagination). `GET /api/admin/duty-planning` et `GET /api/admin/duty-planning.pdf?start=&end=`.
- API : `GET /api/admin/duty-roles`, `PUT /api/admin/duty-roles/{user_id}`, `POST /api/admin/duty-planning/proposal`, `PUT /api/admin/duty-planning`. Migration 36.

### Page vitrine de la structure

Chaque structure peut publier une **page vitrine** publique, à l'adresse `/club/<adresse>` (par exemple `/club/club-subaquatique-de-binic`), composée par blocs dans l'éditeur **Vitrine** (`/vitrine.html`, menu du compte et Administration → Ma structure).

- **Qui la modifie** : les administrateurs de la structure et le profil **Vitrine** (Administration → Utilisateurs), qui ne donne aucun autre droit d'administration.
- **Blocs** (ajout, ordre, masquer, supprimer) : *bandeau d'accueil* (titre, accroche, photo de fond, bouton vers les plongées, l'adhésion ou le contact), *texte* (mise en forme simple comme les newsletters : **gras**, *italique*, liens https, listes « - », intertitres « ## »), *galerie photos*, *prochaines plongées* (tirées des créneaux de la structure, mises à jour toutes seules, places restantes, bouton d'inscription des personnes extérieures si la structure l'autorise), *activités et tarifs*, *nous rejoindre* (lien d'adhésion), *contact et accès* (coordonnées de la fiche, lien vers la carte du port d'attache, réseaux sociaux), *bloc personnalisé* (titre, texte, photo à gauche, à droite, au-dessus ou en fond, texte aligné ou centré, jusqu'à 2 boutons), *cartes en colonnes* (2 à 4 colonnes, 12 cartes : photo, titre, texte, lien — formations, activités, équipe…), *questions fréquentes* (dépliables), *chiffres clés*, *vidéo YouTube* (adresse watch, youtu.be, shorts ou live ; vignette d'abord, lecteur `youtube-nocookie.com` chargé seulement au clic — la page autorise ce seul domaine en `frame-src`). Aucun HTML n'est saisi : tout est validé puis échappé par le serveur, qui rend la page (rapide, référencée ; un petit script facultatif referme seulement le menu mobile).
- **Menu** : chaque bloc peut recevoir un *libellé dans le menu* ; la page affiche alors un menu fixe en haut (menu déroulant sur mobile) qui mène à ses sections. **Fond** de chaque bloc : blanc, teinté ou couleur du club (l'ancien fond `plain` s'affiche comme le blanc). **Boutons** (bandeau d'accueil et bloc personnalisé, 2 au plus) : texte, cible — lien d'adhésion, inscription des personnes extérieures, une section de la page, une adresse https, un e-mail ou un téléphone (`javascript:` et autres schémas refusés) —, apparence (plein, contour, ou automatique : le premier plein, le second en contour) et ouverture dans un nouvel onglet ; texte personnalisable aussi pour les boutons des blocs *prochaines plongées* et *nous rejoindre*, nouvel onglet pour les liens des cartes. Les bandeaux enregistrés avec l'ancien bouton unique sont repris automatiquement. Les blocs se dupliquent et se replient dans l'éditeur.
- **Brouillon, aperçu, publication** : l'éditeur enregistre un brouillon ; l'aperçu (`?apercu=1`, `noindex`) n'est visible que des éditeurs ; « Publier » remplace la page publique, « Dépublier » la retire (le brouillon reste). Les pages publiées figurent dans le plan du site.
- **Couleurs et logo** : ceux de la structure. **Photos** : PNG, JPEG ou WebP, 1 Mo et 12 au plus par structure, servies par une clé aléatoire ; une photo encore utilisée ne se supprime pas.
- API : `GET` / `PUT /api/site`, `POST` / `DELETE /api/site/publish`, `GET` / `POST /api/site/images`, `DELETE /api/site/images/{clé}` ; publiques : `GET /club/{adresse}`, `GET /api/sites/images/{clé}`. Tables `structure_sites`, `site_images` (migration 37).
- **Nom de domaine du club** : voir ci-dessous.

#### Nom de domaine d'une page vitrine

Une structure peut faire servir sa page vitrine sur son propre domaine (`www.club-plongee.fr`), depuis le panneau **Nom de domaine** de l'éditeur (3 domaines au plus) :

1. elle **déclare** le domaine ; Calendive lui indique les enregistrements DNS à créer : un `CNAME` vers le domaine de Calendive (`APP_BASE_URL`) — ou, pour un domaine sans « www », des `A` / `AAAA` vers les adresses du serveur — et un `TXT` `_calendive.<domaine>` = `calendive-verify=<jeton>` (preuve que le domaine est à elle) ;
2. **« Vérifier »** contrôle les deux (résolution DNS côté serveur, `dnspython`) ; un domaine n'est servi qu'une fois vérifié et la page publiée. Une vérification qui échoue plus tard (DNS modifié) le désactive ;
3. Traefik interroge l'application (**fournisseur HTTP**) et crée un routeur par domaine actif, avec son certificat Let's Encrypt.

Sur un domaine de structure, l'application ne sert que la page (`/`), sa feuille de style, ses photos et le logo ; toute autre adresse est redirigée vers Calendive (connexion, inscriptions…) : aucune session ni cookie n'existe sur ces domaines.

**Mise en place côté serveur** (une fois) :

- dans `.env` de Calendive : `TRAEFIK_PROVIDER_TOKEN` (long secret, `openssl rand -hex 32`) et `APP_BASE_URL` ; sans jeton, l'adresse `/api/internal/traefik` n'existe pas (404) ;
- le service `api` est joignable sur le réseau `proxy` sous l'alias `calendive-api` (déjà dans `docker-compose.yml`) ;
- dans la configuration **statique** de Traefik (stack `traefik-proxy`), ajouter le fournisseur HTTP, avec le même jeton :

```yaml
providers:
  http:
    endpoint: "http://calendive-api:8000/api/internal/traefik"
    pollInterval: "30s"
    headers:
      X-Calendive-Token: "<TRAEFIK_PROVIDER_TOKEN>"
```

  (ou en arguments : `--providers.http.endpoint=http://calendive-api:8000/api/internal/traefik`, `--providers.http.pollInterval=30s`, `--providers.http.headers.X-Calendive-Token=<jeton>`), puis redémarrer Traefik.

Les routeurs générés (`calendive-site-<n>`) visent le service `maree@docker` sur l'entrée `websecure`, avec le résolveur `letsencrypt` et le middleware `default@file` ; à adapter si besoin par `TRAEFIK_SERVICE`, `TRAEFIK_ENTRYPOINT`, `TRAEFIK_CERTRESOLVER`, `TRAEFIK_MIDDLEWARES` (liste séparée par des virgules). Le certificat de chaque domaine est obtenu par challenge HTTP/TLS : le domaine doit donc pointer vers le serveur avant (c'est ce que vérifie Calendive).

API : `GET` / `POST /api/site/domains`, `POST /api/site/domains/{id}/verify`, `DELETE /api/site/domains/{id}` ; table `site_domains` (migration 38).

### Couleurs et logo de la structure

**Administration → Ma structure → Couleurs de la structure** : une **couleur principale** (en-tête des pages, titres de tableaux, texte des boutons principaux) et une **couleur d'accent** (boutons principaux, onglet actif, mises en avant). Elles s'appliquent à tous les **membres connectés** à la structure (structure active) et à ses **pages publiques** (lien d'adhésion `/rejoindre.html`, inscription des personnes extérieures `/sortie.html`), qui affichent aussi le **logo du club** dans l'en-tête. Les membres connectés voient eux aussi le logo de leur structure active dans l'en-tête de toutes les pages, à côté de celui de Calendive (`logo_url` dans `structure` de `GET /api/auth/me`). « Couleurs de Calendive » revient aux couleurs d'origine.

- **Propositions automatiques** : sous les couleurs, des jeux tout faits et lisibles à essayer d'un clic (aperçu immédiat de l'en-tête et d'un bouton, puis *Enregistrer*) : **d'après votre logo** (sa couleur dominante, lue dans le navigateur), **d'après la couleur principale choisie** (accents de teintes associées : ton sur ton, complémentaire, analogues, triadiques) et des **palettes prêtes à l'emploi** (Marine et soleil, Lagon, Récif…). La couleur principale proposée est assombrie pour porter du texte blanc ; chaque accent est vérifié avec la même règle que l'enregistrement (`GET /api/admin/theme-suggestions?base=%23RRGGBB`).
- **Lisibilité garantie** (`app/theme.py`) : texte blanc sur la couleur principale et couleur principale sur l'accent doivent atteindre un contraste de 4,5:1 (WCAG AA) ; sinon l'enregistrement est refusé avec le contraste obtenu.
- Le mode sombre garde ses propres fonds et textes ; seules la couleur principale et l'accent changent. Les couleurs sont gardées sur l'appareil pour s'appliquer dès l'ouverture de la page suivante.
- API : `theme_primary` / `theme_accent` (`#RRGGBB`, vide pour les couleurs de Calendive) dans `PATCH /api/admin/structures/{id}/profile` ; `theme` (`{primary, accent}` ou `null`) dans la fiche publique et dans `structure` de `GET /api/auth/me`. Migration 34.

### Inscription de personnes extérieures aux plongées

Une structure peut accepter des plongeurs **sans compte** (club voisin, vacanciers, essais) : **Administration → Ma structure → Personnes extérieures**, case *Autoriser l'inscription aux plongées de personnes extérieures*. Elle reçoit alors un lien public `/sortie.html#<jeton>` à diffuser ; décocher la case désactive le lien (les personnes déjà inscrites restent), la recocher en crée un nouveau.

- **Page publique** : la fiche de la structure et ses prochaines plongées ouvertes (4 mois ; ni passées, ni annulées, inscriptions pas encore closes par le délai de la structure), avec les places restantes mais **sans le nom des inscrits**. Formulaire : **prénom, nom, adresse e-mail et téléphone** (tous obligatoires) et accord pour leur traitement. Anti-abus : champ piège, 10 inscriptions par heure et par adresse IP, une seule inscription par adresse e-mail et par plongée.
- **Places et file d'attente** : une personne extérieure compte comme un membre, dans l'ordre d'inscription. Complet : elle est en file d'attente et prévenue par e-mail quand une place se libère.
- **Côté club** : dans la liste des inscrits, elle apparaît marquée **« extérieur »** ; l'administration et le profil *Inscriptions* voient aussi son e-mail et son téléphone, peuvent la retirer et pointer sa présence. Les autres membres ne voient que son nom.
- **Confirmation de l'adresse** (si l'envoi d'e-mails est configuré) : l'inscription reste **en attente** et ne prend aucune place tant que la personne n'a pas cliqué sur le lien `/sortie.html#confirmer=<jeton>` reçu par e-mail (24 h ; passé ce délai elle est effacée). Personne ne peut donc remplir une plongée avec des adresses inventées, et l'e-mail ne reprend pas le nom saisi (formulaire public). Sans envoi d'e-mails, l'inscription compte tout de suite.
- **E-mail de confirmation** avec un lien d'annulation `/sortie.html#annuler=<jeton>` (seule son empreinte est en base), valable jusqu'au délai de désinscription de la structure, toujours pour une place en file d'attente. La place libérée profite au suivant, qui est prévenu.
- **Données personnelles** : effacées un an après la plongée. Aucun compte n'est créé ; l'adhésion et la cotisation ne concernent que les membres.
- Routes : `POST` / `DELETE /api/admin/structures/{id}/guest-link` ; publiques : `GET /api/guest/{jeton}`, `POST /api/guest/{jeton}/selections/{id}`, `POST /api/guest/confirm`, `POST /api/guest/cancel`. Dans les inscrits d'un créneau, une personne extérieure a un `user_id` **négatif** (`guest: true`, `contact` pour l'administration) : il sert à la retirer (`DELETE /api/selections/{id}/registrations/{user_id}`) ou à pointer sa présence. Table `guest_registrations` (migration 33).

Migration de schéma n° 16.

### Liste des comptes : filtres, export, actions groupées

Dans **Utilisateurs**, la liste se filtre par rôle, profil, certificat médical (valable, à valider, absent ou expiré) et état (invitation ou mot de passe provisoire, jamais connecté, profil incomplet, suspendu). **Exporter en Excel** télécharge les comptes affichés (contact, rôle, profils, niveaux, licence, CACI, dernière connexion). Les cases à cocher ouvrent les **actions groupées** : passer en administration ou en visualisation, attribuer ou retirer un profil, retirer de la structure (`POST /api/admin/users/bulk`, `app/user_bulk.py`) ; chaque compte passe par les mêmes contrôles que l'action unitaire, les refus sont listés avec leur motif. Un super administrateur choisit d'abord une structure. La page **Plongeurs** a aussi son export Excel.

### Rappels et alertes par e-mail

Réglés par chaque structure dans **`/admin.html` → Créneaux → Rappels et alertes** ; **tous désactivés par défaut** (migration n° 15) :

| Réglage | Envoi |
|---|---|
| Rappel aux inscrits, N jours avant (1 à 14) | chaque inscrit **confirmé** d'un créneau |
| Créneau peu rempli, N jours avant (1 à 30) | les administrateurs : créneaux sans inscrit ou à moins de la moitié des places |
| Désinscription tardive, moins de N jours avant (1 à 14) | les administrateurs, au moment où un membre confirmé se désinscrit |
| Certificat médical qui expire dans N jours (1 à 90) | le membre, une fois par certificat |

`python -m app.reminders` (planificateur, chaque jour à 07:20 ; `--dry-run` pour voir ce qui partirait) envoie les rappels dus, **une seule fois chacun** (table `reminders_sent`) ; un envoi en échec est retenté au passage suivant. Sans envoi d'e-mails configuré, rien ne part.

### Côté membres

- **Accueil** (page « Créneaux ») : *Ma prochaine plongée* en grand, avec la marée du jour ; sans inscription, la prochaine qui a de la place. Le filtre *Places libres* ne garde que les créneaux où il en reste.
- **Mes notifications** (menu du compte) : e-mails quand un de ses créneaux est annulé ou modifié, rappels (créneau, certificat médical), **récapitulatif hebdomadaire des nouveaux créneaux** de la structure, de tous les types ou de certains (désactivé par défaut ; `memberships.digest_types`), et [notifications push](#notifications-push) sur l'appareil. Une place libérée qui confirme le membre lui est toujours annoncée. Migration n° 17 (`users.mail_reminders`, `users.mail_changes`).
- **Niveau minimal** d'un type de créneau (administration → Créneaux → types) ou d'un créneau (bouton *Places…*) : l'inscription d'un membre dont la fiche plongeur n'a pas ce niveau est refusée, avec le motif ; un encadrant qui inscrit le membre n'est pas bloqué. Rangs : `diver.LEVEL_RANK` (PE et PA d'une même profondeur se valent ; un encadrant compte pour le niveau que son brevet suppose). Migration n° 18.
- **Commentaire, covoiturage…** : commentaire (200 caractères) et **covoiturage** (« je propose N places », « je cherche une place ») sur son inscription, visibles des membres dans la liste des inscrits, résumés sur le créneau (« 🚗 3 places · 1 cherche ») et repris dans l'export Excel (`PATCH /api/selections/{id}/registration`). Migration n° 19.
- **Mon carnet de plongées** (menu du compte, ou accueil) : ses créneaux passés dans toutes ses structures, avec la présence pointée ; nombre de plongées, par année, dernière plongée, lieux fréquents, export Excel (`GET /api/me/logbook`).
- **Partager** un créneau : lien `mes-creneaux.html#creneau-<id>` (copié, ou partage du téléphone) qui ouvre la fiche de ce créneau.
- **Deux plongées dans la journée** : un jour qui a plusieurs créneaux ouverts propose *S'inscrire aux N créneaux du jour* ; dans la recherche, le filtre de jour *Deux plongées* garde les jours où au moins deux étales restent affichées avec les autres filtres.
- **Météo marine** indicative sur les créneaux des 7 prochains jours dans un port : vent (nœuds, rafales, direction) et houle à l'heure de l'étale (sinon du RDV), en orange quand elle est forte. Source [Open-Meteo](https://open-meteo.com) (CC BY 4.0, citée dans l'info-bulle), mise en cache 3 h par port (table `weather_cache`, migration n° 21) ; une panne n'affiche simplement rien ; `WEATHER=0` la coupe (`GET /api/weather/selections`).
- **Clarté de l'eau attendue** aux sites de plongée sur 7 jours (page Carte, créneaux avec un site) : favorable, incertain ou risque d'eau trouble, d'après la houle récente comparée à sa normale de saison (Open-Meteo Marine, historique de 3 ans) et la marée ; formule calée sur les mesures de turbidité REPHY (Ifremer), limites dans `app/clarity.py`. Chaque site a une clarté habituelle et une exposition à la houle (migration n° 43). Manche et Atlantique français seulement ; `WEATHER=0` la coupe (`GET /api/site-clarity`).
- **Navigation** (`mountAccount` dans `session.js`) : les membres connectés ont le même menu sur toutes les pages, limité à leurs droits : colonne à gauche sur ordinateur, barre de 5 pages au plus en bas de l'écran jusqu'à 1000 px de large (les autres pages passent dans le menu du compte). Ordre : `NAV_ORDER` et `TAB_PRIORITY`. Les visiteurs gardent un en-tête avec les pages publiques (`public: true` dans `LINKS`).
- **Mode sombre** : suit le réglage du système, ou le choix *Thème : Auto / Clair / Sombre* du menu du compte (mémorisé sur l'appareil). Les couleurs de `style.css` sont des variables (`--surface`, `--line`, `--muted`…) redéfinies en mode sombre.

### Notifications push

Sur chaque appareil (téléphone, ordinateur ; sur iPhone, l'application doit être installée sur l'écran d'accueil), **Mes notifications → Activer sur cet appareil** demande l'autorisation du navigateur et enregistre l'abonnement (table `push_subscriptions`, migration n° 20). Envois (`app/push.py`), selon les mêmes choix que les e-mails : place libérée qui confirme le membre, créneau annulé ou modifié, rappel avant le créneau (tâche `app.reminders`). Un clic ouvre le créneau.

- Protocole Web Push sans dépendance supplémentaire : chiffrement RFC 8291 (aes128gcm) et authentification VAPID (RFC 8292, ES256) avec `cryptography`.
- Clé VAPID : `VAPID_PRIVATE_KEY`, sinon générée au premier usage et gardée en base ; en changer oblige à réactiver les notifications sur chaque appareil.
- Seuls les services push des navigateurs (Google, Mozilla, Apple, Microsoft) sont acceptés comme adresse d'abonnement ; un abonnement expiré (404/410) est supprimé.
- `POST /api/me/push` (abonnement), `DELETE /api/me/push`, `POST /api/me/push/test`, `GET /api/push/key`.

### Aide en ligne

Des pages d'aide, publiques, expliquent l'application selon le rôle : **`/aide.html`** (lien « Aide » dans l'en-tête et en bas de la recherche) mène aux guides **Membre** (`aide-membre.html`), **Administrateur de structure** (`aide-administrateur.html`), **Profil Gestionnaire** (`aide-gestionnaire.html`), **Profil Inscriptions** (`aide-inscriptions.html`) et **Profil Créneaux** (`aide-creneaux.html`). Les guides qui concernent le compte connecté sont signalés « Pour vous ». Pages statiques, à tenir à jour avec les fonctions ; un test vérifie que chaque profil du catalogue (`PROFILES`) a son guide et que les liens internes sont valides.

### Application installable (PWA)

Calendive s'installe sur l'écran d'accueil (Android, iPhone, ordinateur) et s'ouvre alors en plein écran avec son icône : manifeste **`static/manifest.webmanifest`**, icônes `icon-192.png`, `icon-512.png` et `icon-maskable-512.png` (générées depuis `logo-sombre.svg`), service worker **`static/sw.js`** enregistré par `session.js`. Le guide Membre explique l'installation (section « Installer l'application », avec un bouton quand le navigateur le propose).

- **Données jamais en cache** : `/api/…` (et `/healthz`, la documentation de l'API) ne passent pas par le service worker ; comptes, créneaux, inscriptions et marées viennent toujours du serveur.
- **Interface « réseau d'abord »** : pages, scripts, styles et images sont pris sur le serveur et gardés en cache seulement pour le secours hors connexion ; une mise à jour du serveur est donc visible tout de suite. Les clés de cache ne gardent pas les paramètres d'URL (jetons de désinscription ou de mot de passe).
- **Hors connexion** : les pages de l'application sont remplacées par `hors-ligne.html` (« Pas de connexion ») ; les pages d'aide et les mentions légales déjà ouvertes restent lisibles. Les appels à l'API échouent avec un message lisible.
- **HTTPS obligatoire** (sauf `localhost`) : un service worker ne s'enregistre pas sur un site en HTTP.
- Changer `VERSION` dans `sw.js` vide les caches des appareils (utile seulement si la liste préchargée change).

### Profil

Chaque compte a un **identifiant**, un **prénom**, un **nom**, une **adresse e-mail** (unique) et un **téléphone** facultatif (numéros français mis en forme : `06 12 34 56 78`, `+33 6 12 34 56 78`). On se connecte avec l'identifiant **ou** l'adresse e-mail. Laissé vide à la création, l'identifiant est proposé sous la forme `prenom.nom` (suffixe 2, 3… s'il est pris).

Chacun modifie son profil via **Mon compte** dans l'en-tête ; changer d'adresse e-mail demande le mot de passe actuel (l'adresse permet de réinitialiser le mot de passe). Les comptes antérieurs à ces champs sont conservés tels quels, marqués « profil incomplet » dans la liste et signalés par une pastille sur « Mon compte ».

### Mots de passe

Politique appliquée à tout nouveau mot de passe (recommandation CNIL pour un mot de passe seul) : **au moins 12 caractères** (`PASSWORD_MIN_LENGTH`), avec **une minuscule, une majuscule, un chiffre et un caractère spécial** ; ne contenant ni l'identifiant, ni le prénom, le nom ou l'adresse e-mail ; ni mot de passe courant (« Motdepasse2026! »), ni caractère répété 4 fois. Les règles s'affichent et se cochent pendant la saisie ; le serveur les revérifie. Un compte existant garde son mot de passe jusqu'au prochain changement.

À la création d'un compte, l'administrateur choisit :

- **Invitation par e-mail** : la personne reçoit un lien (valable `INVITE_DAYS`, 7 jours) pour choisir elle-même son mot de passe ;
- **Mot de passe provisoire** (bouton « Générer ») : à lui transmettre ; coché par défaut, il devra être changé à la première connexion. Tant que ce n'est pas fait, l'API refuse tout le reste et l'interface impose le changement.

Depuis la liste, **Gérer → Mot de passe…** renvoie l'invitation, envoie un lien de réinitialisation ou définit un nouveau mot de passe provisoire. Des étiquettes signalent les invitations en attente ou expirées et les mots de passe provisoires.

**Mot de passe oublié** : lien dans la fenêtre de connexion. L'utilisateur saisit son identifiant ou son adresse e-mail et reçoit un **mot de passe provisoire** valable `RESET_TOKEN_MINUTES` (60 min). Il s'ajoute au mot de passe actuel sans le remplacer (une demande faite par quelqu'un d'autre ne bloque pas le compte) ; à la première connexion avec lui, il devient le mot de passe du compte et l'utilisateur doit immédiatement en choisir un nouveau. Se connecter avec l'ancien mot de passe annule le provisoire. La réponse est la même que le compte existe ou non, la recherche et l'envoi ont lieu après la réponse, et un compte ne reçoit pas plus d'un envoi toutes les 2 minutes. Un administrateur peut aussi déclencher cet envoi depuis la liste des comptes.

Les liens pointent vers `/mot-de-passe.html#token=…` : le jeton est dans le fragment, donc jamais envoyé au serveur dans l'URL (absent des logs du reverse proxy et de l'en-tête Referer). Seule son empreinte SHA-256 est stockée ; il est invalidé dès que le mot de passe change. Choisir un mot de passe par ce lien ferme toutes les sessions du compte et connecte le navigateur.

### Connexion avec Google

Un compte Calendive peut se connecter avec un compte Google (Gmail ou Google Workspace) : bouton **Se connecter avec Google** sur la fenêtre de connexion. Facultatif, désactivé tant que les variables ne sont pas renseignées (aucun bouton n'est alors affiché).

- **Mise en place** (une fois par installation) : console Google Cloud → API et services → Identifiants → *ID client OAuth*, type **Application Web**. Adresse de redirection autorisée : `<APP_BASE_URL>/api/auth/google/callback` (en https). Renseigner `GOOGLE_CLIENT_ID` et `GOOGLE_CLIENT_SECRET` (`.env`). Écran de consentement : portées `openid` et `email` seulement.
- **Pas d'inscription libre** : Google ne crée jamais de compte. Il faut d'abord **lier** son compte Google, connecté avec son mot de passe : **Mon compte → lier mon compte Google**, qui **redemande le mot de passe actuel** (`POST /api/me/google/link`). Changer de mot de passe retire le lien (comme les jetons d'API) : un accès obtenu par une session volée ne survit pas. Ensuite « Se connecter avec Google » ouvre la session ; **Délier** (même fenêtre) retire le lien, le mot de passe reste valable. Le lien porte sur l'identifiant stable de Google (`sub`) et **jamais sur l'adresse e-mail**, qui n'est pas vérifiée dans Calendive : un compte ne peut donc pas en recevoir un autre en saisissant son adresse.
- **Sûretés** : flux « code d'autorisation » avec PKCE, entièrement côté serveur (aucun script de Google dans les pages) ; état à usage unique, lié au navigateur par un cookie, et nonce ; le jeton d'identité reçu de Google est contrôlé (émetteur, audience, expiration, nonce, adresse vérifiée). Un compte **suspendu** ou protégé par la **double authentification** de Calendive ne se connecte pas par Google (mot de passe et code, comme avant).
- Routes : `GET /api/auth/google/start` (connexion), `POST /api/me/google/link` (liaison), `GET /api/auth/google/callback`, `GET` et `DELETE /api/me/google`. La liaison (`mode=link`) refuse un jeton d'API. Tables `user_identities` et `oauth_states` (migration 32).

### Double authentification, suspension et données des comptes

**Double authentification (TOTP)** (`app/totp.py`, `app/account_security.py`) : en plus du mot de passe, un code à 6 chiffres donné par une application d'authentification (Google Authenticator, Microsoft Authenticator, FreeOTP, Aegis, 2FAS…) est demandé à chaque connexion. Mise en place depuis **Sécurité et données** (menu du compte) : QR code (ou clé à saisir), premier code pour l'activer, puis **10 codes de secours** à usage unique, affichés une seule fois (téléchargeables) et renouvelables. Un code accepté ne peut pas resservir ; une dérive d'horloge de 30 s est tolérée. La seconde étape de la connexion dure 5 minutes et accepte 5 essais.

- **Obligatoire pour les super administrateurs** (`TOTP_SUPER_ADMINS=0` pour la rendre facultative) : tant qu'elle n'est pas activée, l'API leur refuse tout le reste (403, en-tête `X-Totp-Setup-Required: 1`) et l'interface impose sa mise en place à la connexion (le compte n'a de toute façon ses droits de super administrateur qu'une fois le [mode super administrateur](#mode-super-administrateur-éviter-les-fausses-manœuvres) activé).
- **Proposée à tous les autres comptes**, recommandée aux administrateurs de structure.
- Activer la double authentification ferme les autres sessions du compte. La désactiver demande le mot de passe.
- Le secret est chiffré en base par `SECRETS_KEY` quand elle est définie (sinon stocké tel quel), les codes de secours sont hachés (SHA-256).
- Téléphone perdu : un super administrateur la retire depuis la liste des comptes (**Gérer → Sécurité**), ou en ligne de commande `python -m app.auth reset-totp <identifiant>`.

**Sessions** : chacun voit le nombre de ses sessions ouvertes et peut déconnecter ses autres appareils.

**Super administrateur** (**Gérer → Sécurité** dans la liste des comptes) : **suspendre** un compte (motif facultatif ; connexion refusée — le message ne s'affiche qu'avec le bon mot de passe —, toutes ses sessions et ses liens en cours fermés, données conservées) puis le **réactiver** (`python -m app.auth unsuspend <identifiant>` en dépannage), **fermer toutes ses sessions**, réinitialiser sa double authentification, exporter ses données.

**Doublons et fusion** : le panneau **Doublons probables** (super administrateur) regroupe les comptes de même prénom et nom (accents et casse ignorés), de même numéro de licence ou de même téléphone. **Fusionner** garde le compte coché : il reçoit les structures de l'autre (le rôle le plus élevé l'emporte), ses profils, inscriptions, préférences, abonnements calendrier, groupes d'envoi et son historique, et complète ses champs vides (téléphone, fiche plongeur, CACI le plus récent…) ; l'autre compte est supprimé. La recherche de la liste des comptes (« Toutes les structures ») porte aussi sur le numéro de licence.

**RGPD** :

- **Export** : chacun télécharge ses données (« Sécurité et données » → **Télécharger mes données**, JSON : compte, structures, profils, fiche plongeur, inscriptions, préférences, abonnements, groupes, newsletters reçues, historique de ses actions ; jamais de mot de passe, jeton ou secret). L'administrateur de la structure (bouton **Exporter**) et le super administrateur peuvent faire de même pour répondre à une demande d'accès.
- **Effacement** : supprimer un compte efface ses données et son nom du journal d'activité (auteur et cible deviennent « compte supprimé »).
- **Comptes inactifs** : le panneau **Comptes inactifs** (super administrateur) liste les comptes sans connexion depuis 1, 2 ou 3 ans (jamais connectés : créés avant), hors super administrateurs, à supprimer en lot après vérification.

### Import CSV

**`/admin.html` → Utilisateurs → Importer** crée des comptes en masse. Un [modèle](static/modele-import-utilisateurs.csv) est téléchargeable depuis la page.

| Colonne | | Contenu |
|---|---|---|
| `nom`, `prenom`, `email` | obligatoires | |
| `telephone` | facultatif | |
| `role` | facultatif | `visualisation` ou `administration` ; vide : rôle par défaut choisi à l'import |
| `identifiant` | facultatif | vide : `prenom.nom` |
| `structure` | facultatif | nom d'une structure existante, super administrateur uniquement ; vide : structure par défaut choisie à l'import |

Séparateur point-virgule, virgule ou tabulation ; UTF-8 ou export Excel (Windows-1252) ; en-têtes insensibles à la casse et aux accents (`Prénom`, `E-mail`, `Téléphone`, `mail`, `courriel`, `tel`… sont reconnus), colonnes inconnues ignorées. 500 comptes et 512 Ko au plus par fichier.

L'import se fait en deux temps : **analyse** (chaque ligne affichée avec l'identifiant qui sera créé, ou ses erreurs : e-mail invalide, doublon dans le fichier ou avec un compte existant, rôle ou structure inconnus), puis **confirmation**, qui crée les lignes valides en une transaction (les lignes en erreur sont ignorées). Mots de passe : invitation par e-mail pour chacun, ou mots de passe provisoires générés, proposés **une seule fois** en téléchargement CSV (à transmettre individuellement puis à supprimer). Un administrateur de structure n'importe que dans la sienne ; l'import ne crée jamais de super administrateur.

### E-mails

Invitations et mot de passe oublié nécessitent l'envoi d'e-mails. Sans configuration (`MAIL_BACKEND=none`), ils sont masqués dans l'interface : seul le mot de passe provisoire est proposé.

| Variable | Défaut | Description |
|---|---|---|
| `MAIL_BACKEND` | `none` | `none`, `console` (messages écrits dans les logs du conteneur `api`, pour tester) ou `smtp` |
| `APP_BASE_URL` | — | URL publique, ex. `https://calendive.fr` (**obligatoire** : les liens ne sont jamais construits à partir de l'en-tête `Host`, falsifiable) |
| `APP_NAME` | `Calendive` | Nom affiché dans les e-mails |
| `SMTP_HOST`, `SMTP_PORT` | —, `587` | Serveur d'envoi |
| `SMTP_SECURITY` | `starttls` | `starttls` (587), `ssl` (465) ou `none` |
| `SMTP_USER`, `SMTP_PASSWORD` | — | Authentification (facultative) |
| `MAIL_FROM` | `SMTP_USER` | Expéditeur, ex. `Calendive <no-reply@calendive.fr>` |
| `INVITE_DAYS` | `7` | Validité d'un lien d'invitation |
| `RESET_TOKEN_MINUTES` | `60` | Validité d'un lien de réinitialisation |

Pour essayer sans serveur SMTP : `MAIL_BACKEND=console` et `APP_BASE_URL=http://localhost:8000`, puis `docker compose logs -f api` pour lire les e-mails et leurs liens.

Pour les voir comme dans une vraie boîte de réception, le service **MailDev** (profil `dev`) capture tout ce que l'application envoie, sans rien délivrer :

```bash
# .env : MAIL_BACKEND=smtp, APP_BASE_URL=http://localhost:8000,
#        SMTP_HOST=maildev, SMTP_PORT=1025, SMTP_SECURITY=none, SMTP_USER= , SMTP_PASSWORD=
docker compose --profile dev up -d
# puis http://localhost:1080 (MAILDEV_WEB_PORT)
```

### Ligne de commande

Premier super administrateur (sans structure) et dépannage :

```bash
# Docker
docker compose run --rm --entrypoint python api -m app.auth create-admin jerome \
    --email jerome@example.fr --first-name Jérôme --last-name "Le Goff"
# Sans Docker
python -m app.auth create-admin jerome --email jerome@example.fr --first-name Jérôme --last-name "Le Goff"

# Changer un mot de passe (identifiant ou e-mail), lister les comptes
python -m app.auth set-password jerome
python -m app.auth list
# Téléphone perdu : retirer la double authentification ; réactiver un compte suspendu
python -m app.auth reset-totp jerome
python -m app.auth unsuspend jerome
```

Sécurité : mots de passe hachés avec scrypt (bibliothèque standard), session dans un cookie `HttpOnly` / `SameSite=Lax` dont seule l'empreinte SHA-256 est stockée en base. Changer un mot de passe ferme les sessions ouvertes du compte et invalide ses liens en cours. **Derrière HTTPS, mettre `COOKIE_SECURE=1`.**

| Variable | Défaut | Description |
|---|---|---|
| `COOKIE_SECURE` | `0` | `1` : cookie de session envoyé uniquement en HTTPS |
| `SESSION_DAYS` | `30` | Durée de validité d'une connexion |
| `SCRYPT_CONCURRENCY` | `2` | Vérifications de mot de passe simultanées au plus (scrypt réserve 16 Mo chacune : au-delà, elles attendent leur tour, quelques dizaines de ms) |
| `TOTP_SUPER_ADMINS` | `1` | Double authentification obligatoire pour les super administrateurs (`0` : facultative) |
| `PASSWORD_MIN_LENGTH` | `12` | Longueur minimale des nouveaux mots de passe (8 au minimum) |

## Créneaux choisis

Un administrateur de structure peut **choisir des créneaux** pour sa structure dans le tableau de recherche : la colonne « Choix » propose une liste déroulante de **types** (ex. « Sortie bateau », « Formation N2 »). Le créneau choisi est aussitôt **en vert** dans le tableau, avec son type ; la croix annule le choix. Le filtre « Choix » permet de n'afficher que les créneaux choisis ou non choisis.

Les membres en visualisation voient les créneaux déjà choisis en vert, avec leur type, sans pouvoir les modifier.

La page **`/mes-creneaux.html`** (« Créneaux » dans le menu) montre la prochaine plongée du membre, la semaine ou le mois, puis la liste à venir ; filtres (type, mes inscriptions, places libres, créneaux passés) et export Excel derrière **Filtrer**. Chaque créneau s'ouvre dans sa **fiche** : courbe de marée du jour (étales de `GET /api/ports/{id}/tides`, reliées par une sinusoïde ; pas de courbe s'il manque une étale), météo, inscrits, et les actions selon les droits ; en administration, changement de type et retrait (le créneau redevient disponible dans la recherche).

Le **calendrier** de cette page montre aussi les **jours fériés** (numéro et nom en corail ; nom masqué sur petit écran) et les **vacances scolaires** de l'académie de la structure (voir « Vacances scolaires par académie », filet violet horizontal en haut de la case, sans changer sa couleur), avec une légende ; le détail du jour les nomme. Ils viennent de `GET /api/calendar-days?start=…&end=…[&port_id=…]` (62 jours au plus, sans connexion).

### Indisponibilités

Les administrateurs d'une structure déclarent des **plages d'indisponibilité** (bateau au carénage, congés du club…) dans `/admin.html` → **Créneaux** → *Indisponibilités*. La plage vaut pour **tous les lieux** de la structure. Pendant une plage, **aucun créneau ne peut être choisi** dans la recherche, ni créé ou déplacé (créneau personnalisé) : l'API refuse avec le motif.

- **Plage** : du jour… (« au » facultatif : un seul jour), avec des heures facultatives : sans heure, journées entières ; « à partir de 14:00 » le premier jour, « jusqu'à 12:00 » le dernier (heure de fin exclue : un RDV à 12:00 reste possible). Motif facultatif (80 caractères). Durée : un an au plus.
- **Règle** : un créneau est bloqué si sa période **touche** la plage : du rendez-vous à l'étale pour une étale (un RDV pris pendant la plage suffit), l'heure de RDV pour un créneau personnalisé, tout le séjour pour un créneau sur plusieurs jours.
- **Créneaux déjà choisis** dans une nouvelle plage : ils sont **conservés**, inscrits compris. L'administration les liste à l'enregistrement de la plage ; à l'administrateur de les retirer s'il le souhaite.
- **Affichage** : dans la recherche, les étales concernées sont hachurées et marquées « Indisponible · motif », sans liste de choix. Dans « Créneaux choisis », un bandeau rappelle les plages à venir et les jours concernés sont hachurés dans le calendrier.
- Modification et suppression depuis la même liste ; les plages passées sont masquées (case « Afficher les plages passées »).

### Annuler un créneau, avec un motif

Le bouton **Annuler** de chaque créneau à venir (page *Créneaux choisis* ; administrateurs de la structure et profil **Créneaux**, comme « Retirer ») le garde dans la liste, **marqué annulé** (rayé, avec son motif et une éventuelle précision), au lieu de le supprimer. **Rétablir** le remet en place.

- **Motif obligatoire**, choisi dans la liste de la structure, plus une précision facultative (300 caractères). Cette liste se gère dans **Administration → Créneaux → Motifs d'annulation** (ajout, renommage, « Proposé », suppression) par les administrateurs de la structure ; des motifs d'usage (météo défavorable, mer trop agitée, pas assez d'inscrits, bateau ou matériel indisponible, encadrement indisponible, autre) sont créés avec la structure (migration 26 pour les existantes). Le libellé est **recopié** sur le créneau : renommer ou supprimer un motif ne change pas l'historique. Une structure sans aucun motif actif annule sans motif choisi.
- **Inscrits** : leurs inscriptions sont conservées (elles reviennent si le créneau est rétabli), mais plus aucune inscription, modification ni pointage de présence n'est possible ; ils peuvent se désinscrire. Ils sont **prévenus** (e-mail et notification, case décochable) avec le motif, comme au rétablissement.
- **Ailleurs** : un créneau annulé quitte les rappels, les alertes de remplissage, le carnet de plongées, les newsletters, la météo, les conflits d'indisponibilité et les comptes « créneaux à venir » ; les agendas l'indiquent (`STATUS:CANCELLED`, titre « ANNULÉ — »).
- **Statistiques** (Administration → Activité) : les créneaux annulés ne comptent plus parmi les créneaux tenus ; un bloc **Annulations** donne leur nombre et leur part, les inscriptions concernées, le détail par motif et par type, et une colonne *Annulés* par mois (comptés à la date de l'annulation). Le tableau de bord général affiche aussi les annulations des 30 derniers jours par structure.
- Seul un créneau **à venir** peut être annulé ou rétabli. API : `GET /api/cancellation-reasons`, `POST /api/selections/{id}/cancel` `{reason_id?, note?, notify?}`, `POST /api/selections/{id}/reinstate` `{notify?}` ; administration : `GET` / `POST /api/admin/cancellation-reasons`, `PATCH` / `DELETE /api/admin/cancellation-reasons/{id}`. Chaque action est au journal d'activité.

### Créneau retiré ou modifié : les inscrits sont prévenus

- **Retirer** un créneau à venir qui a des inscrits ouvre une fenêtre : case **Prévenir les inscrits par e-mail** (cochée) et **motif** facultatif, repris dans l'e-mail. Inscrits confirmés et file d'attente sont prévenus (`DELETE /api/selections/{id}?notify=true&reason=…` ; `notify=false` pour ne prévenir personne).
- **Modifier** le jour, l'heure ou le lieu d'un créneau personnalisé prévient ses inscrits, avec l'ancien et le nouvel horaire (case décochable ; champ `notify` de `PATCH /api/selections/{id}`). Changer seulement l'intitulé ne prévient personne.
- **Nouveau délai de rendez-vous** de la structure : un seul e-mail par membre liste ses créneaux à venir dont le RDV change.
- Rien n'est envoyé pour un créneau passé, ni sans envoi d'e-mails configuré.

### Feuille de présence

À partir du jour du créneau, l'administration, le profil Inscriptions ou le profil Créneaux pointe chaque inscrit **présent**, **absent** ou **excusé** (bouton **Présences**, « Tous présents » coche les confirmés) : `PUT /api/selections/{id}/attendance`. Le pointage s'affiche dans la liste des inscrits, l'export Excel (colonnes *Présents*, *Absents / excusés*) et les [statistiques](#activité-et-statistiques-de-la-structure). Migration n° 14 (colonnes `attendance`, `attendance_at` de `slot_registrations`).

### Séries et duplication de créneaux personnalisés

- **Série** : case **Répéter** du créneau personnalisé, chaque semaine ou toutes les 2 à 4 semaines jusqu'à une date (60 créneaux au plus, pas de séjour). Les jours d'une plage d'indisponibilité sont sautés et signalés (`POST /api/selections/custom/series`).
- **Dupliquer…** un créneau personnalisé à un autre jour : lieu, heure, type, intitulé et places repris, sans les inscrits ; un séjour garde sa durée (`POST /api/selections/{id}/duplicate`).
- **Site de plongée** (facultatif) : un créneau peut porter un des sites de plongée de la structure (Administration → Sites). Liste « Site de plongée » à la création d'un créneau personnalisé (et de sa série), dans le choix groupé d'étales, et dans **Modifier** (tout créneau, étale ou plage comprise ; `site_id` de `POST /api/selections*` et `PATCH /api/selections/{id}`, `null` pour l'enlever). Il s'affiche sur la fiche du créneau, dans `site` de l'API et dans le lieu des agendas `.ics`. Le site doit appartenir à la structure ; supprimé, il disparaît des créneaux sans les supprimer. Migration 30.

### Choisir tous les créneaux affichés

Dans la recherche, un administrateur de la structure peut **choisir d'un coup tous les créneaux affichés** : bouton **« Choisir les N créneaux affichés… »** au-dessus du tableau. Les **filtres comptent** : on filtre d'abord (ex. étale PM, coefficient ≤ 80, RDV après 9 h), puis on choisit ce qui reste.

- Une fenêtre récapitule la période et le nombre de créneaux, puis demande le **type** (le même pour tous) et un **intitulé** facultatif commun.
- Sont **ignorées** : les étales déjà choisies par la structure (pas de doublon) et celles d'une plage d'indisponibilité. La fenêtre les compte, le serveur les écarte de toute façon.
- Après le choix, **« Annuler ce choix groupé »** retire d'un clic les créneaux qui viennent d'être créés.
- 500 créneaux au plus d'un coup (`POST /api/selections/bulk`) ; au-delà, réduire la période ou filtrer.

### Plusieurs créneaux sur une même étale

Une même étale peut porter **plusieurs créneaux choisis** (deux bateaux, une sortie et une formation…). Chacun a son type, son **intitulé** facultatif (80 caractères, ex. « Bateau 1 », « Bateau 2 »), ses inscrits et ses places.

- **Recherche** : une fois un créneau choisi, la cellule « Choix » liste les créneaux de l'étale (type, intitulé, croix pour retirer) et propose **« + Autre… »**. Ajouter un créneau à une étale déjà choisie ouvre une fenêtre pour saisir l'intitulé, conseillé quand le type est le même.
- **Créneaux choisis** : le bouton **« Modifier »** d'un créneau d'étale change son intitulé (la fenêtre rappelle les autres créneaux de la même étale) ; l'heure et le lieu restent ceux de l'étale.
- Quand une étale est recalculée (mois glissant api-maree.fr, nouveau calcul), **tous** ses créneaux suivent la nouvelle heure.
- **Mise à jour d'une base existante** : la migration n° 4 retire la contrainte « un seul choix par étale » ; créneaux et inscriptions sont conservés.

### Places limitées et file d'attente

Le nombre d'inscrits d'un créneau peut être **limité**. Au-delà, les inscriptions passent en **file d'attente**.

- **Par défaut : illimité.** Les administrateurs de la structure renseignent un **nombre de places par défaut** dans `/admin.html` → **Créneaux** → *Places*. Il est **copié sur chaque nouveau créneau** à sa création : le modifier ne touche pas les créneaux existants, et aucun inscrit ne change de statut à son insu.
- **Par créneau** : bouton **« Places… »** d'un créneau à venir (administration). Vide : illimité. Le nombre se règle aussi à la création d'un créneau personnalisé (champ prérempli avec la valeur par défaut) ; un créneau choisi depuis la recherche reprend la valeur par défaut.
- **Ordre d'inscription.** Les *N* premiers inscrits sont confirmés, les suivants attendent dans l'ordre. Le statut est **calculé à chaque lecture**, jamais stocké : il ne peut pas se désynchroniser. Se réinscrire après s'être désinscrit remet en fin de file.
- **Une place se libère** (désinscription, retrait par un administrateur, ou places ajoutées) : le premier de la file est confirmé et **prévenu par e-mail**, si l'envoi d'e-mails est configuré. Si le membre qui part est **retiré de la structure ou son compte supprimé**, le suivant est bien confirmé, mais **sans e-mail** : il le voit à sa prochaine visite. **Réduire** le nombre de places remet en file d'attente les derniers inscrits, sans e-mail (la boîte de dialogue annonce l'effet avant d'enregistrer).
- **Inscrire d'autres membres** respecte aussi les places : au-delà, ils sont placés en file d'attente (leur e-mail le dit, avec leur rang).
- **Affichage** : « 3/8 » (confirmés / places), « +2 » pour la file, « complet » ; le bouton devient « Rejoindre la file d'attente » ; l'info-bulle des inscrits sépare confirmés et file. L'export Excel ajoute les colonnes *Places* et *File d'attente*.
- **Newsletters** : l'audience « inscrits au créneau » ne contient que les inscrits **confirmés**.
- **Délais** : ils s'appliquent comme avant aux places confirmées. **Quitter la file d'attente reste possible après le délai de désinscription**, puisqu'on n'y occupe aucune place. Un membre promu après ce délai ne peut plus se désinscrire lui-même : son e-mail l'invite à prévenir un administrateur.
- Aucun e-mail n'est envoyé pour un créneau **passé** (inscription retirée ou places changées après coup).
- Limites : de 1 à 500 places.

### Inscrire d'autres membres

Les membres s'inscrivent eux-mêmes sur les créneaux à venir, dans les délais fixés par la structure. Un administrateur de la structure, ou un compte ayant le profil **Inscriptions**, peut aussi **inscrire d'autres membres** : bouton **« + Inscrire… »** de chaque créneau à venir, qui ouvre la liste des membres pas encore inscrits (recherche, plusieurs à la fois). Il peut aussi retirer une inscription (croix dans la liste des inscrits, au clic sur leur nombre).

- Les délais d'inscription et de désinscription ne s'appliquent pas à ces opérations.
- La liste des inscrits et l'export Excel indiquent **« inscrit par … »** quand ce n'est pas le membre lui-même (le nom est conservé même si ce compte est supprimé ensuite).
- Le membre inscrit reçoit un **e-mail** (créneau, RDV, lien vers ses créneaux), s'il a une adresse et si l'envoi d'e-mails est configuré. Il peut ensuite se désinscrire dans les délais habituels.

### Créneaux personnalisés

Un administrateur de structure peut aussi ajouter un créneau **en dehors des étales proposées** par la recherche (plongée de l'après-midi, sortie de nuit, épave à heure fixe…) : bouton **« + Créneau personnalisé »** de la page des créneaux choisis. Il saisit le lieu, le jour, l'**heure de rendez-vous**, le type et un **intitulé** facultatif (80 caractères, ex. « Épave du Pélican »). Le lieu est un port de la liste, ou **« Autre lieu… »** pour une sortie ailleurs (carrière, fosse, ville à l'étranger…) : un champ libre de 80 caractères apparaît alors, et ce lieu s'affiche partout à la place du port.

Pour un **séjour de plusieurs jours** (voyage, stage), le champ facultatif **« Jusqu'au »** fixe le dernier jour (60 jours au plus). Le séjour figure sur chacun de ses jours dans le calendrier (l'heure de RDV le premier jour, une flèche les suivants), avec la mention « Du … au … · N jours » ; dans la liste et l'export Excel (colonne « Date de fin »), il apparaît à son premier jour. Les délais d'inscription et de désinscription comptent depuis le premier jour, et le séjour reste parmi les créneaux à venir jusqu'à son dernier jour.

Le créneau apparaît avec les autres, marqué **Perso**, sans étale, hauteur ni coefficient ; l'intitulé s'affiche sous le port (et à la place du port dans le calendrier). Les membres s'y inscrivent comme sur tout créneau, avec les mêmes délais. Les administrateurs peuvent le **modifier** (lieu, jour ou plage de jours, heure, intitulé ; le type se change dans la liste comme pour les autres) ou le retirer. Son heure de RDV est celle saisie : un changement du délai de rendez-vous de la structure ne la modifie pas. Rien n'empêche deux créneaux personnalisés identiques (deux palanquées, deux sorties le même jour).

### Export Excel

La recherche et la page des créneaux choisis ont un bouton **« Exporter en Excel »** : il télécharge un fichier `.xlsx` des créneaux **affichés**, filtres compris (bouton « Filtrer » dans la recherche ; type, « mes inscriptions » et créneaux passés dans les créneaux choisis). Dates, heures, hauteurs et coefficients y sont de vraies valeurs Excel, triables et filtrables ; l'en-tête est figé et porte un filtre automatique. Le fichier est généré dans le navigateur (`static/xlsx-export.js`, sans dépendance ni appel serveur).

### Agenda du téléphone (Android, iPhone)

Les créneaux choisis peuvent aller dans le calendrier du téléphone ou de l'ordinateur :

- **Un créneau** : bouton **« Agenda »** sur chaque créneau (page des créneaux choisis) : fichier `.ics` de ce seul créneau (`GET /api/selections/{id}.ics`). Sur iPhone, Safari propose directement de l'ajouter ; sur Android, le fichier s'ouvre dans l'appli d'agenda.
- **Abonnement** : **« Mon agenda »** dans le menu du compte, une section par structure du compte. Au choix : **ses inscriptions** (confirmées ou en file d'attente) ou **tous les créneaux**, éventuellement d'un seul type ; créneaux passés depuis deux mois et tous ceux à venir. Un **lien personnel et secret** (`/api/calendar/<jeton>.ics`, lu sans session) que le calendrier relit tout seul : les créneaux ajoutés, déplacés ou retirés suivent. iPhone / Mac : « Ouvrir dans le calendrier » (`webcal://`) ; Android : Google Agenda → « Autres agendas » → « À partir de l'URL ». Un lien par compte et par structure (`GET /api/me/calendar-feeds`, `POST` / `DELETE /api/me/calendar-feeds/{structure_id}`) ; le recréer remplace l'ancien, qui cesse de marcher ; le lien ne marche plus si le compte quitte la structure. Seul le SHA-256 du jeton est stocké (table `calendar_feeds`) : le lien n'est affiché qu'à sa création. La même section propose aussi un **fichier `.ics`** de la structure, mêmes choix (`GET /api/selections.ics?structure_id=…&mine=…&type_id=…`).
- Événements : du RDV à une heure après l'étale ; du RDV à la fin de la plage (hauteur d'eau) ; RDV + 3 h (créneau personnalisé), journées entières pour un séjour. Heures en UTC, titre « type — intitulé · lieu », description avec l'étale ou la plage, les places et l'inscription du membre.
- Les liens utilisent **`APP_BASE_URL`** (à renseigner en production, en `https://`) ; à défaut, l'adresse de la requête.

Règles :

- les choix sont **propres à chaque structure** et communs à ses membres : deux structures peuvent choisir le même créneau, mais une structure ne peut pas le choisir deux fois (contrainte `UNIQUE (structure_id, port_id, ts_utc)` en base) ; supprimer un compte ne supprime pas les créneaux qu'il a choisis ;
- un créneau est identifié par son port et l'horodatage UTC de l'étale (un créneau personnalisé n'en a pas : `ts_utc` est vide) ; heure, hauteur, coefficient et RDV sont **recalculés par le serveur** au moment du choix puis figés (seule exception : un changement du délai de rendez-vous de la structure recalcule le RDV de ses créneaux à venir) ;
- chaque structure a sa liste de types, gérée dans **`/admin.html` → Types de créneaux** : libellé, couleur, ordre, « proposé » ou non. Un type non proposé reste affiché sur les choix existants ; un type utilisé ne peut pas être supprimé.

Tant qu'aucun type n'existe, la colonne « Choix » affiche « aucun type ».

## API

### Documentation interactive et outils tiers

- **Documentation Swagger** : **`/api-docs.html`** (raccourci `/docs`), sur le site lui-même : [Swagger UI](https://github.com/swagger-api/swagger-ui) 5.32.15 (licence Apache 2.0) est hébergé dans `static/vendor/swagger-ui/`, aucun script n'est chargé chez un tiers et la page reste sous la CSP stricte. Description OpenAPI 3.1 brute : **`/api/openapi.json`** (Postman, Insomnia, générateurs de clients). `API_DOCS=0` coupe les deux (l'API reste utilisable).
- Les ~150 routes ouvertes aux comptes de structure sont rangées en **catégories** d'après leur chemin (`app/openapi_doc.py`, `TAGS`) : Connexion, Mon compte, Agenda, Marées et recherche, Créneaux et inscriptions, Sites et courants, Plongeurs, Communication, Structures, Administration de la structure, Jetons d'API. Les routes **réservées aux super administrateurs** (ports, précalculs, tâches, sauvegardes, santé…, celles qui dépendent de `auth.current_super_admin`) ne sont pas documentées : un jeton ne peut pas être celui d'un super administrateur ; elles restent servies à l'application. Résumés en français : libellé du journal d'activité, sinon première phrase de la description de la route, sinon `SUMMARIES`.
- **Jetons d'API** (`app/api_tokens.py`, table `api_tokens`, migration n° 23) : chaque membre en crée dans le menu du compte → **Jetons d'API** (nom de l'outil, portée **lecture seule** ou **lecture et écriture**, durée 30 jours à 1 an ou sans expiration ; 20 au plus). Le jeton (`cdv_…`, 256 bits) n'est montré qu'à sa création ; seul son SHA-256 est gardé ; il se révoque à tout moment. L'outil l'envoie dans l'en-tête `Authorization: Bearer cdv_…` :
  - il agit avec les **droits du compte**, dans la structure où il a été créé (rôle et profils du moment : un changement de rôle s'applique aussitôt, un départ de la structure ou une suspension coupe l'accès) ;
  - lecture seule : `GET` uniquement (403 « Jeton d'API en lecture seule » sinon) ;
  - jamais avec un jeton : le compte lui-même (mot de passe, double authentification, sessions, jetons, export de ses données, liens d'agenda) ni aucune modification sous `/api/me` et `/api/auth` ;
  - **pas de jeton pour un super administrateur** : son accès exige la double authentification, qu'un jeton contournerait ;
  - au plus `API_TOKEN_RATE_PER_MIN` requêtes par minute et par jeton (120 par défaut, puis 429 avec `Retry-After`) ; dernière utilisation affichée dans la liste ;
  - les modifications faites avec un jeton entrent au journal d'activité au nom du compte, avec le numéro du jeton.
- **Liens vers la documentation** : pied de la page de recherche (« API »), page d'aide (rubrique **Brancher un outil (API)**, `aide.html#api`), administration → **Ma structure** → **API et outils tiers** (avec un accès direct aux jetons du compte), et fenêtre **Jetons d'API**.
- Sur la page Swagger, **Authorize** accepte un jeton pour essayer les routes (« Try it out ») ; connecté à l'application dans le même navigateur, le cookie de session suffit. Le jeton collé n'est pas gardé par le navigateur.

```bash
curl -H "Authorization: Bearer cdv_…" "https://<site>/api/selections?upcoming=true"
```

### `GET /api/ports`

Liste des ports présents en base : `id`, `name`, `latitude`, `longitude` (publique).

### Données de marée publiques : `GET /api/ports/{id}/tides` et `GET /api/ports/{id}/heights`

Sans compte (`app/tide_data.py`), pour les outils tiers et les sites des clubs :

- **`/tides?start&end[&kind=PM|BM]`** : étales du port, 366 jours au plus : `time_utc`, `date` et `time` (heure locale du port), `kind` (PM / BM), `height_m`, `coefficient` (une BM prend celui de la PM la plus proche), `source`.
- **`/heights?start&end[&step=10|20|30|60]`** : hauteurs d'eau (la courbe de marée), 31 jours au plus : `time_utc`, `local`, `height_m`, `source`.
- Hauteurs en mètres au-dessus du **zéro des cartes** ; `port` rappelle nom, coordonnées, fuseau et sources utilisées. Un visiteur voit tous les horaires (mois glissant api-maree.fr, calcul FES recalé au-delà) ; un compte connecté (session ou jeton d'API), ceux de sa structure. `source` : `api` (api-maree.fr), `cal` (FES recalé), `fes` (FES brut).
- Dans la documentation Swagger, ces routes et les recherches publiques (`/api/dive-windows`, `/api/water-windows`) sont déclarées **sans identification** (`openapi_extra=PUBLIC` : pas de cadenas, mention « Accès public », « Try it out » direct) ; un compte connecté (session ou jeton) obtient en plus les résultats de sa structure, mais le bouton Authorize de Swagger ne s'applique pas à elles.

```bash
curl "https://<site>/api/ports/1/tides?start=2026-10-10&end=2026-10-16&kind=PM"
```

### `GET /api/dive-windows`

| Paramètre | Défaut | Valeurs |
|---|---|---|
| `port_id` | — | obligatoire |
| `start`, `end` | — | `YYYY-MM-DD`, bornes incluses |
| `max_coefficient` | `100` | 0–120 |
| `tide_phase` | `both` | `PM`, `BM`, `both` |
| `daylight` | `nautical` | `nautical`, `civil`, `none` |
| `margin_minutes` | `45` | 0–240, demi-largeur de la fenêtre autour de l'étale |

Un créneau n'est retenu que si toute la fenêtre `[étale − marge, étale + marge]` tient dans la plage de lumière demandée.

```bash
curl "http://localhost:8000/api/dive-windows?port_id=1&start=2026-10-01&end=2026-10-31&max_coefficient=70&tide_phase=PM"
```

Chaque résultat contient la date, le type d'étale, l'heure locale, la hauteur (m, zéro des cartes), le coefficient, l'heure de rendez-vous, la fenêtre de plongée et les horaires solaires du jour. La documentation interactive est disponible sur `/docs`.

### Comptes

| Méthode et route | Accès | Rôle |
|---|---|---|
| `POST /api/auth/login` | public | `{username, password}` (`username` : identifiant ou e-mail) → cookie de session |
| `POST /api/auth/login/totp` | public | seconde étape si la réponse de `/login` est `{totp_required: true, challenge}` : `{challenge, code}` (code de l'application ou code de secours) → cookie de session |
| `POST /api/auth/logout` | public | ferme la session |
| `GET /api/auth/me` | public | `{user}` ou `{user: null}` |
| `GET /api/auth/config` | public | `{password_reset, password_policy}` : mot de passe oublié disponible, règles des mots de passe |
| `POST /api/auth/forgot-password` | public | `{login}` → 202 dans tous les cas ; 404 si l'envoi d'e-mails n'est pas configuré |
| `POST /api/auth/token-info` | public | `{token}` → compte et usage (`invite` / `reset`) du lien ; 400 s'il est expiré ou utilisé |
| `POST /api/auth/reset-password` | public | `{token, new_password}` → mot de passe changé, session ouverte |
| `PATCH /api/me/profile` | connecté | `{first_name?, last_name?, email?, phone?, current_password?}` (mot de passe requis pour changer d'e-mail) |
| `POST /api/me/password` | connecté | `{current_password, new_password}` |
| `GET` / `PUT` / `DELETE /api/me/preferences` | connecté | `{form, filters}` |
| `GET /api/me/totp` | connecté | état de la double authentification `{enabled, enabled_at, recovery_left, required}` |
| `POST /api/me/totp/setup`, `/enable`, `/recovery-codes`, `/disable` | connecté | nouveau secret `{secret, uri}` / activation `{code}` → codes de secours / nouveaux codes `{code}` / désactivation `{password}` |
| `GET /api/me/sessions`, `POST /api/me/sessions/close-others` | connecté | nombre de sessions ouvertes / fermeture des autres |
| `GET /api/me/export` | connecté | ses données (RGPD), fichier JSON |
| `POST` / `DELETE /api/admin/users/{id}/suspend` | super admin | suspension `{reason?}` / réactivation |
| `POST /api/admin/users/{id}/sessions/close` | super admin | ferme toutes les sessions du compte |
| `DELETE /api/admin/users/{id}/totp` | super admin | retire la double authentification du compte |
| `GET /api/admin/users/{id}/export` | admin. structure / super admin | données du compte (RGPD), fichier JSON |
| `GET /api/admin/accounts/search?q=` | super admin | recherche dans tous les comptes (nom, identifiant, e-mail, téléphone, licence) avec leurs structures |
| `GET /api/admin/accounts/duplicates` | super admin | doublons probables `[{reason, accounts}]` |
| `POST /api/admin/accounts/merge` | super admin | `{keep_id, remove_id}` : fusion |
| `GET /api/admin/accounts/inactive?months=` | super admin | comptes sans connexion depuis `months` mois (6 à 120) |
| `POST /api/admin/accounts/purge-inactive` | super admin | `{months, ids}` : suppression des comptes encore inactifs |
| `GET` / `PUT /api/me/water-preferences` | connecté | préférences de la recherche par hauteur d'eau `{form, filters}` |
| `PUT /api/me/super-mode` | compte super admin | `{enabled}` : active / quitte le mode super administrateur de la session |
| `PUT` / `DELETE /api/me/preview` | super admin | aperçu d'un autre rôle `{role, structure_id?, profiles?}` (lecture seule) / fin de l'aperçu |
| `GET /api/me/calendar-feeds` | connecté | « Mon agenda » : pour chaque structure du compte, son abonnement calendrier et ses types |
| `POST` / `DELETE /api/me/calendar-feeds/{structure_id}` | membre de la structure | crée (ou remplace) le lien d'abonnement `{mine, type_id?}` : réponse `url` et `webcal_url`, montrés une seule fois / désactive |
| `GET` / `POST /api/admin/users` | admin. structure / super admin | liste (`?structure_id=` pour le super admin) / création `{first_name, last_name, email, phone?, username?, send_invite, password?, must_change_password?, role, structure_id?, is_admin?}` |
| `PATCH` / `DELETE /api/admin/users/{id}` | admin. structure / super admin | `{first_name?, last_name?, email?, phone?, password?, must_change_password?, role?, structure_id?, is_admin?}` / suppression |
| `POST /api/admin/users/{id}/send-link` | admin. structure / super admin | renvoie l'invitation, ou envoie un lien de réinitialisation |
| `POST /api/admin/users/import` | admin. structure / super admin | `{content_b64, dry_run, mode: invite\|password, role, structure_id?}` : analyse ou création depuis un CSV |
| `GET /api/admin/structures` | admin. structure / super admin | structures avec effectifs (la sienne seulement pour un admin. de structure) |
| `POST /api/admin/structures` | super admin | `{name}` |
| `PATCH` / `DELETE /api/admin/structures/{id}` | super admin | `{name}` / suppression (409 s'il reste des membres) |
| `POST /api/structure-requests` | public | demande de création `{structure_name, city?, contact_name, email, phone?, message?, consent, website?}` (`website` : champ piège, à laisser vide) ; 429 au-delà des plafonds |
| `GET /api/admin/structure-requests` | super admin | demandes, en attente d'abord |
| `POST /api/admin/structure-requests/{id}/create-structure` | super admin | `{name?}` : crée la structure et classe la demande (409 si le nom existe) |
| `PATCH` / `DELETE /api/admin/structure-requests/{id}` | super admin | `{status: new \| done \| rejected}` / suppression |
| `GET /api/admin/profiles` | admin. structure / super admin | catalogue des profils `[{id, label, description}]` ; `profiles: [...]` dans la création et la modification de compte |
| `GET` / `PUT` / `DELETE /api/admin/mailjet` | admin. structure / super admin (`?structure_id=`) | état de la connexion (jamais les clés) / `{api_key?, api_secret?, sender_email, sender_name}` (clés : les deux, ou aucune pour les garder) / déconnexion |
| `POST /api/admin/mailjet/test` | idem | vérifie les clés et la validation de l'adresse d'expédition ; résultat enregistré |
| `POST /api/admin/mailjet/test-email` | idem | e-mail de test à l'adresse du compte connecté |
| `POST /api/admin/mailjet/events` | idem | active le suivi : adresse de suivi déclarée chez Mailjet |
| `GET` / `POST /api/newsletters` | gestionnaire | liste (avec statistiques) / création d'un brouillon `{subject, preheader?, body, audience: {kind: all \| managers \| viewers \| selection \| group, selection_id?, group_id?}}` |
| `GET` / `PATCH` / `DELETE /api/newsletters/{id}` | gestionnaire | détail / modification d'un brouillon / suppression (409 pendant l'envoi) |
| `GET /api/newsletters/settings`, `/audiences`, `/unsubscribes`, `/members` | gestionnaire | état de Mailjet et du suivi / audiences avec leurs effectifs / désinscrits / comptes de la structure |
| `GET` / `POST /api/newsletters/groups`, `PUT` / `DELETE /api/newsletters/groups/{id}` | gestionnaire | groupes d'envoi `{name, description?, member_ids}` (`member_ids` absent en modification : membres inchangés) ; audience `{kind: "group", group_id}` |
| `POST /api/newsletters/preview` | gestionnaire | rendu `{subject, html, text}` personnalisé avec le compte connecté |
| `POST /api/newsletters/{id}/test`, `/send`, `/schedule`, `/unschedule`, `/resume`, `/duplicate` | gestionnaire | test à soi / envoi / programmation `{at}` (ISO avec fuseau, ou heure de Paris) / annulation / reprise après échec / copie |
| `GET /api/newsletters/{id}/report` | gestionnaire | statistiques, destinataires, liens cliqués |
| `GET` / `POST /api/newsletters/unsubscribe/{jeton}` | public | désinscription par lien personnel (POST : aussi « en un clic », RFC 8058) |
| `GET` / `PUT /api/me/newsletters` | connecté | abonnement aux newsletters de sa structure `{subscribed}` |
| `POST /api/mailjet/events/{jeton}` | Mailjet | événements de suivi (lot ou événement seul) ; 200 même pour un événement ignoré, 404 si le jeton est inconnu |

Tant qu'un compte a un mot de passe provisoire (`must_change_password`), toutes les routes connectées répondent 403 (en-tête `X-Password-Change-Required: 1`) sauf `/api/auth/me`, `/api/auth/config`, `/api/auth/logout` et `/api/me/password`.

`GET /api/auth/me` renvoie aussi `structure`, `role` et `can` (`super_admin`, `admin_area`, `manage_structure`, `pick`, `view_selections`). `structure_id` et `is_admin` ne sont modifiables que par un super administrateur ; un administrateur de structure agit toujours sur la sienne.

### Créneaux choisis

| Route | Accès | Description |
|---|---|---|
| `GET /api/slot-types` | connecté | types proposés (actifs) de sa structure, dans l'ordre |
| `GET /api/selections` | membre d'une structure | créneaux de la structure ; `?upcoming=true` : à partir d'aujourd'hui |
| `POST /api/selections` | admin. structure | `{port_id, ts_utc, type_id}` ; 409 si déjà choisi par la structure |
| `POST /api/selections/custom` | admin. structure | créneau personnalisé `{port_id \| location, date, end_date?, time, type_id, note?}` : un port **ou** un lieu libre (`location`, 80 caractères), jamais les deux ; `end_date` : dernier jour d'un séjour (après `date`, 60 jours au plus) ; `time` : heure de RDV `HH:MM` du premier jour |
| `PATCH` / `DELETE /api/selections/{id}` | admin. structure | `{type_id?, port_id?, location?, date?, end_date?, time?, note?}` (`end_date: null` : un seul jour) (lieu, jour, heure et intitulé : créneau personnalisé uniquement, 422 sinon ; un `port_id` remplace le lieu libre et inversement) / retrait |
| `POST /api/selections/{id}/cancel` / `…/reinstate` | admin. structure ou profil Créneaux | annuler un créneau à venir avec un motif de la structure (`{reason_id, note?, notify?}`, 422 sans motif) / le rétablir |
| `GET /api/cancellation-reasons` | admin. structure ou profil Créneaux | motifs d'annulation proposés par la structure |
| `GET` / `POST /api/admin/cancellation-reasons`, `PATCH` / `DELETE …/{id}` | admin. structure | gérer les motifs d'annulation de la structure |
| `POST` / `DELETE /api/selections/{id}/registration` | membre d'une structure | s'inscrire / se désinscrire, dans les délais de la structure (409 sinon) |
| `GET /api/selections/{id}.ics` | membre d'une structure | un créneau au format iCalendar (bouton « Agenda ») |
| `GET /api/selections.ics` | membre de la structure | créneaux d'une structure du compte `?structure_id=&mine=&type_id=` au format iCalendar |
| `GET /api/calendar/{jeton}.ics` | lien d'abonnement | créneaux suivis par l'abonnement, lus sans session (404 si le lien est remplacé, désactivé, ou si le compte a quitté la structure) |
| `GET /api/selections/members` | admin. structure ou profil Inscriptions | membres de la structure `{id, username, display_name, role}` |
| `POST /api/selections/{id}/registrations` | admin. structure ou profil Inscriptions | inscrire des membres `{user_ids}` sur un créneau à venir, délais non compris (déjà inscrits ignorés ; 422 hors structure) ; réponse : le créneau, plus `added` |
| `DELETE /api/selections/{id}/registrations/{user_id}` | admin. structure ou profil Inscriptions | retirer l'inscription d'un membre, même sur un créneau passé |
| `GET` / `POST /api/admin/slot-types` | admin. structure / super admin | liste (avec nombre d'usages) / création `{label, color, active}` |
| `PATCH` / `DELETE /api/admin/slot-types/{id}` | admin. structure / super admin | modification / suppression (409 si utilisé) |
| `PUT /api/admin/slot-types/order` | admin. structure / super admin | `{ids}` : nouvel ordre complet |

Routes `/api/admin/slot-types` : un super administrateur précise la structure par `?structure_id=` (à défaut, la sienne).

Chaque résultat de `/api/dive-windows` contient `port_id` et `ts_utc`, la clé à envoyer pour choisir le créneau. Dans `/api/selections`, `custom: true` signale un créneau personnalisé : `ts_utc`, `kind`, `time`, `height_m` et `coefficient` y valent `null`, `note` porte l'intitulé. Pour un créneau dans un autre lieu, `port_id` vaut `null` et `location` porte le lieu ; `port` contient toujours le lieu à afficher (nom du port, ou lieu libre). `end_date` porte le dernier jour d'un séjour, sinon `null`.

### Administration des données

Réservée au super administrateur.

| Méthode et route | Rôle |
|---|---|
| `GET /api/admin/status` | modèle FES, worker, vacances scolaires |
| `GET` / `POST /api/admin/ports` | liste (avec années calculées) / création |
| `GET /api/admin/ports/catalog` | ports du catalogue pas encore en base |
| `PATCH` / `DELETE /api/admin/ports/{id}` | modification / suppression avec ses données |
| `DELETE /api/admin/ports/{id}/calibration` | abandon du recalage api-maree.fr du port |
| `GET` / `POST /api/admin/jobs` | liste / mise en file `{kind, params}` ; `kind` : `precompute` (`port_id`, `year`), `calibrate` (`port_id`), `short_term` (`port_id`), `fetch_models` (`model`), `school_holidays`, `currents_atlas` (`zone`) |
| `POST /api/admin/jobs/annual` | `{year}` : un précalcul par port annuel |
| `GET /api/admin/jobs/{id}` | détail avec journal |
| `GET /api/admin/dashboard` | tableau de bord (super administrateurs) |
| `PATCH /api/admin/structures/{id}/settings` | `features: [...]` : fonctions activées (super administrateurs) |
| `POST` / `DELETE /api/admin/structures/{id}/archive` | archive / réactive une structure |
| `POST /api/admin/structures/{id}/transfer` | `{to_structure_id, user_ids, move}` : transfert de membres |
| `GET /api/announcements` | bandeaux en cours pour le visiteur (public) |
| `GET` / `POST /api/admin/announcements`, `PUT` / `DELETE /api/admin/announcements/{id}` | bandeaux `{message, level: info\|warning, starts_at, ends_at, structure_ids?}` |
| `GET /api/admin/broadcast/recipients?structure_ids=` / `POST /api/admin/broadcast` | destinataires / envoi `{subject, body, structure_ids?}` d'un e-mail aux administrateurs de structure |
| `GET /api/admin/audit` | journal d'activité `?structure_id&q&before_id&limit` (administrateur de structure : sa structure) |
| `POST /api/admin/jobs/{id}/cancel` | annulation |

## Exploitation : sauvegarde, surveillance, sécurité

### Sauvegarde et restauration

Le planificateur sauvegarde la base **chaque jour à 03:30** (`python -m app.backup`) dans `data/backups/`, avec l'API de sauvegarde de SQLite : la copie est cohérente même pendant une écriture (une copie brute du fichier en mode WAL ne l'est pas). Chaque sauvegarde est vérifiée (`integrity_check`, clés étrangères) avant d'être compressée ; une sauvegarde invalide n'est jamais conservée. `BACKUP_KEEP` (défaut 14) règle le nombre d'exemplaires.

```bash
docker compose exec scheduler python -m app.backup                  # sauvegarde immédiate
docker compose exec scheduler python -m app.backup verify           # tester la dernière sauvegarde
# Restauration : arrêter ce qui écrit, restaurer, relancer (l'ancienne base est gardée à côté)
docker compose stop api worker scheduler
docker compose run --rm --no-deps --entrypoint python api -m app.backup restore data/backups/plongee-AAAAMMJJ-HHMMSS.db.gz
docker compose up -d
```

> **`data/backups/` est sur le même disque que la base** : il protège d'une fausse manipulation ou d'une corruption, pas de la perte du serveur. À copier **hors du serveur** (cron `rsync`/`rclone` sur l'hôte, snapshot du VPS…). Sauvegarder aussi **`SECRETS_KEY` à part** : sans elle, les clés Mailjet stockées en base sont illisibles. **Testez une restauration** sur une copie de temps en temps.

### Onglet « Exploitation » (super administrateur)

`app/ops.py`, `app/quality.py` :

- **Mode maintenance** : l'application passe en lecture seule pour tous sauf les super administrateurs (toute requête qui modifie répond 503 avec le message choisi ; connexion, désinscriptions des newsletters et événements Mailjet restent permis). Le message s'affiche en bandeau sur toutes les pages. À activer avant une restauration ou une opération délicate.
- **Tâches automatiques** : le planning de `docker/crontab` (copié dans `ops.SCHEDULE`, un test vérifie qu'ils concordent) avec la prochaine exécution, la dernière tâche de chaque type, et **Lancer maintenant** (mise en file, comme le planificateur). La sauvegarde et le contrôle de santé sont aussi des types de tâches (`backup`, `health`) pour pouvoir être lancés d'ici.
- **Sauvegardes** : liste (date, taille), téléchargement, **vérification** (décompression et `integrity_check`, avec le nombre de comptes, structures, ports et créneaux), sauvegarde immédiate. La restauration reste en ligne de commande (ci-dessus).
- **E-mails de service** : configuration, historique des envois du serveur (table `mail_log`, 90 jours : date, destinataire, objet, succès ou erreur), filtre « échecs seulement », e-mail de test à sa propre adresse.
- **Qualité des données**, par port : niveau moyen manquant, ou faux quand les basses mers calculées passent nettement sous le zéro des cartes (ex. 0,01 m saisi au lieu de 5,4 m à Roscoff) ; niveau moyen d'api-maree.fr (recalage) comparé au niveau moyen saisi ; calcul FES brut comparé aux pleines et basses mers d'api-maree.fr du mois glissant (écart moyen des heures et des hauteurs). Puis les **sites de plongée sans courant**, avec la raison. L'état des atlas du SHOM est dans « Données et tâches ».

API (super administrateurs) : `GET` / `POST /api/admin/backups`, `GET /api/admin/backups/{nom}`, `POST /api/admin/backups/{nom}/verify` ; `GET /api/admin/schedule`, `POST /api/admin/schedule/{clé}/run` ; `GET` / `PUT /api/admin/maintenance` `{enabled, message?}` ; `GET /api/admin/mail-log?limit&failed`, `POST /api/admin/mail-test` ; `GET /api/admin/quality`.

### Surveillance et alertes

`python -m app.health` (lancé chaque jour à 07:05 avec `--notify`) contrôle :

- l'année en cours et, à partir du 20 décembre, l'année suivante pour chaque port à précalcul automatique ; dès le 1er octobre, les **prérequis** du précalcul du 15 décembre (modèle FES complet, niveau moyen des ports) pour apprendre tôt qu'il échouera ;
- la cohérence des données stockées (mêmes contrôles que le précalcul) ;
- les tâches en échec des 3 derniers jours, la fraîcheur du mois glissant api-maree.fr et du recalage, la couverture des vacances scolaires ;
- le worker, la dernière sauvegarde (moins de 36 h) et l'espace disque.

Le résultat s'affiche en haut de l'administration (`GET /api/admin/health`) ; la cohérence des marées, longue à vérifier, y vient du contrôle de la nuit (pour la refaire tout de suite : `docker compose exec scheduler python -m app.health`). Un **e-mail** part aux administrateurs (`ALERT_EMAIL`, sinon les super administrateurs ; nécessite `MAIL_BACKEND=smtp`) quand une erreur **nouvelle** apparaît, avec un rappel hebdomadaire tant qu'elle dure et un message quand tout est rentré dans l'ordre. Une tâche en échec déclenche aussi un e-mail immédiat (au plus un par type de tâche et par jour). Sans e-mail configuré, tout est écrit dans les logs. `python -m app.health` seul sort avec le code 1 s'il y a une erreur, utilisable par une supervision externe ; `GET /healthz` répond 200 si la base est lisible (sonde du conteneur).

### Sécurité

- **Double authentification** obligatoire pour les super administrateurs, proposée à tous (voir [Double authentification, suspension et données des comptes](#double-authentification-suspension-et-données-des-comptes)).
- **Tentatives de connexion limitées** : 8 échecs par identifiant et 30 par adresse IP sur 15 minutes, puis erreur 429 avec `Retry-After` (même avec le bon mot de passe, pendant le blocage). Mot de passe oublié, liens de réinitialisation, demande de structure et désinscription ont aussi leurs limites. Compteurs en mémoire (remis à zéro au redémarrage) ; `RATE_LIMIT=0` les désactive. L'adresse IP vient de `X-Forwarded-For` côté Traefik : `TRUSTED_PROXY_HOPS` (1 par défaut, 0 sans proxy).
- **CORS fermé** : le site est servi par l'API elle-même. `CORS_ORIGINS` ouvre l'API à d'autres origines au cas par cas.
- **Origine contrôlée** : une requête `POST/PUT/PATCH/DELETE` d'un navigateur venant d'une autre origine est refusée (403), en plus du cookie `SameSite=Lax`.
- **Jetons d'API** : seul leur SHA-256 est en base ; portée lecture ou écriture ; jamais pour un super administrateur ni pour toucher au compte lui-même ; limite par minute (voir [Documentation interactive et outils tiers](#documentation-interactive-et-outils-tiers)).
- **En-têtes** : `Content-Security-Policy` stricte (aucun script en ligne n'est autorisé), `X-Frame-Options: DENY`, `X-Content-Type-Options`, `Referrer-Policy`. Pas de HSTS côté application : à poser sur Traefik.
- **Chaîne d'approvisionnement** : supercronic est vérifié par empreinte dans le `Dockerfile` ; Dependabot et `pip-audit` (CI) surveillent les dépendances.

### Migrations de schéma

La base est versionnée (`PRAGMA user_version`, `python -m app.migrations status`). Les anciens `ALTER TABLE` conditionnels de `db_schema.py` amènent toute base à la version 1 ; **toute nouvelle évolution** s'ajoute à `app/migrations.py` (une transaction par migration, sauvegarde automatique dans `data/backups/avant-migration/` avant la première en attente). Mode d'emploi en tête de ce fichier.

### Tests et intégration continue

```bash
pip install -r requirements-dev.txt
python -m pytest        # marées, créneaux, soleil, calendrier, sauvegarde, sécurité, santé, migrations, API
ruff check app tests
```

La CI (`.github/workflows/ci.yml`) lance lint, tests, `pip-audit` (informatif) et le build Docker à chaque pull request. Les tests n'ont besoin d'aucun fichier FES : les marées sont synthétiques (`tests/synthetic.py`).

## Précision et limites

FES est un modèle **océanique global** : il est moins précis dans les ports, baies et zones à géométrie complexe qu'un atlas régional (Ifremer/PREVIMER) ou que les constantes harmoniques du SHOM.

**Avant toute sortie réelle, vérifier les horaires contre une source officielle** : [maree.shom.fr](https://maree.shom.fr) ou [maree.info](https://maree.info). Pour les ports dotés d'un site [api-maree.fr](#recalage-sur-api-mareefr), le mois à venir en reprend les horaires, et le calcul FES y est recalé au-delà.

Choix techniques à connaître :

- **Pourquoi pas une API ?** api-maree.fr limite ses horaires à une fenêtre glissante J−30 / J+30, et les API SHOM ne permettent pas de récupération multi-mois gratuite. Un précalcul annuel exige un calcul local ; api-maree.fr sert seulement à le recaler.
- **Mémoire** : seules 12 ondes sont chargées — les 8 principales, 2N2 (requise pour l'inférence des ondes secondaires) et les ondes de petits fonds M4, MS4, MN4 — sur une fenêtre de grille de ±0,5° autour du port. Charger tout FES provoque des OOM.
- **Ondes de petits fonds** (M4, MS4, MN4, présentes dans FES2014 et FES2022, téléchargées avec le modèle) : quart-diurnes, fortes en Manche, elles rendent la courbe dissymétrique (montée rapide, descente lente) et décalent les heures de PM/BM de plusieurs minutes. Ajoutées au calcul par la migration n° 22 : un recalage établi avant elles n'est plus appliqué (colonne `tide_calibration.constituents`) ; la mise à jour remet en file le recalage des ports dotés d'un site api-maree.fr (qui relance leurs précalculs) et le précalcul des années à venir des autres ports. Sans clé api-maree.fr, un port recalé garde ses horaires d'avant jusqu'au prochain recalage réussi.
- **Courants FES2014 non requis** : seul le groupe « z » (hauteurs) est utilisé ; la définition pyTMD est réduite en conséquence.
- **Heure des étales** : la série est calculée au pas de 10 min, mais chaque PM/BM est affinée par interpolation parabolique sur les trois points qui l'entourent, puis arrondie à la minute. Un pas d'une minute donnerait le même résultat pour ~10 fois plus de calcul et de place en base. Un recalcul qui décale une étale de quelques minutes (≤ 20 min) y recale automatiquement les créneaux choisis.
- **pyTMD** : l'API bas niveau est utilisée plutôt que `tide_elevations()`, dont le comportement s'est révélé instable.

## Structure du projet

```
app/
  main.py           API FastAPI + service du frontend
  precompute.py     précalcul annuel (CLI)
  tide_model.py     hauteurs d'eau, extrema, coefficient (pyTMD)
  calibration.py    recalage de FES sur api-maree.fr, onde par onde (+ CLI)
  short_term.py     mois glissant repris chaque jour d'api-maree.fr (+ CLI)
  tide_reference.py client api-maree.fr
  checks.py         contrôles de cohérence des données d'une année (avant écriture et en surveillance)
  health.py         surveillance : données, tâches, sauvegarde, disque (+ CLI)
  alerts.py         alertes e-mail aux administrateurs
  backup.py         sauvegarde / vérification / restauration de la base (+ CLI)
  migrations.py     migrations de schéma versionnées (+ CLI)
  security.py       limitation des tentatives, en-têtes de sécurité, contrôle d'origine
  twilight.py       lever/coucher civil, crépuscule nautique (astral)
  ports_catalog.py  ports préréglés et leurs offset_zh_m
  db.py             accès SQLite : façade (le code écrit `db.fonction()`), DB_PATH
  db_core.py        connexion (get_conn) et réglages de l'application
  db_schema.py      schéma SQL, migrations historiques, init_db
  db_tides.py       ports, recalage, marées, soleil, vacances scolaires
  db_structures.py  structures
  db_users.py       comptes, sessions, jetons, préférences
  db_memberships.py appartenances à plusieurs structures, structure active, invitations
  db_jobs.py        file de tâches, worker
  db_selections.py  types de créneaux, créneaux choisis, inscriptions
  db_unavailabilities.py  plages d'indisponibilité des structures
  db_water.py       hauteurs d'eau des ports (seuils)
  db_currents.py    sites de plongée, courant de marée à chaque site (atlas du SHOM)
  db_requests.py    demandes de création de structure
  db_structure_profile.py fiche de la structure, logo, lien et demandes d'adhésion
  db_newsletters.py connexion Mailjet, newsletters, groupes d'envoi
  db_api_tokens.py  jetons d'API des comptes
  auth.py           comptes, sessions, rôles, profil, préférences, administration des comptes (+ CLI)
  accounts.py       profil (normalisation), identifiant proposé, jetons et e-mails de compte
  passwords.py      politique de mots de passe et génération
  recovery.py       mot de passe oublié (provisoire par e-mail), invitations (liens à usage unique)
  user_import.py    import CSV de comptes
  diver.py          fiche plongeur : niveaux, licence, CACI (validité, vérification à l'inscription)
  divers.py         page Plongeurs : fiches des membres, validation des CACI
  calendar_feed.py  créneaux dans l'agenda du téléphone : fichier .ics d'un créneau ou d'une structure, abonnements « Mon agenda »
  ical.py           mise en forme iCalendar (RFC 5545) des créneaux
  mailer.py         envoi d'e-mails (SMTP ou console)
  structures.py     API des structures (super administrateur)
  memberships.py    invitations à rejoindre une structure (administrateurs et titulaire du compte)
  contact.py        demandes de création de structure : formulaire public, notification, administration
  structure_home.py activité d'une structure : à faire, créneaux à surveiller, statistiques
  structure_profile.py fiche de la structure, logo, lien et demandes d'adhésion
  user_bulk.py      actions groupées sur les comptes d'une structure
  reminders.py      rappels et alertes par e-mail (planificateur)
  member_prefs.py   préférences de notification des membres (e-mails, récapitulatif des nouveaux créneaux)
  logbook.py        carnet de plongées d'un membre
  push.py           notifications push (Web Push : VAPID, chiffrement aes128gcm)
  clarity.py        tendance de clarté de l'eau aux sites de plongée (houle, marée)
  weather.py        météo marine indicative des créneaux (Open-Meteo, en cache)
  api_tokens.py     jetons d'API des comptes (outils tiers : Authorization: Bearer)
  tide_data.py      données de marée publiques d'un port : étales et hauteurs d'eau
  openapi_doc.py    description OpenAPI (catégories, résumés, authentification), page Swagger
  mailjet.py        client de l'API Mailjet (clés, expéditeurs, Send API v3.1)
  mailjet_admin.py  connexion Mailjet d'une structure : saisie, test, e-mail de test, activation du suivi
  newsletters.py    newsletters : brouillons, audiences, test, envoi, programmation, rapport, désinscription, événements Mailjet
  newsletter_render.py  format de rédaction → e-mail HTML et texte
  newsletter_send.py    envoi par le worker (lots de 50, reprise) (+ CLI)
  secrets_store.py  chiffrement des secrets en base (SECRETS_KEY) (+ CLI generate)
  admin.py          API d'administration : ports, tâches, état des données
  selections.py     types de créneaux et créneaux choisis, par structure
  unavailability.py plages d'indisponibilité : API d'administration, contrôle au choix des créneaux
  water.py          recherche par hauteur d'eau : seuils (administration), plages, choix
  water_windows.py  calcul des plages de hauteur d'eau (fonctions pures)
  currents.py       sites de plongée des structures (administration, consultation), courant autour d'un créneau choisi
  current_calc.py   courant à un instant, étale de courant (fonctions pures)
  shom_currents.py  atlas de courants du SHOM : téléchargement, lecture netCDF, extraction par site (+ CLI)
  slots.py          description d'une étale (coefficient, RDV), partagée
  jobs.py           file de tâches et worker (+ CLI enqueue)
  calendar_fr.py    jours fériés et vacances scolaires
static/             frontend (accueil.html, index.html, app.js, style.css)
  admin.html/.js    administration (structures, ports, données, types de créneaux, comptes)
  mes-creneaux.*    créneaux choisis par la structure de l'utilisateur connecté
  xlsx-export.js    export Excel (.xlsx) des tableaux, généré dans le navigateur
  carte.js          cartes Leaflet partagées (fonds OpenStreetMap / photo IGN, marqueurs des ports et des sites)
  carte.*           page publique « Carte » des ports et des sites de plongée
  plongeurs.*       fiches plongeurs des membres (administrateurs, gestionnaires), validation des CACI
  vendor/leaflet/   bibliothèque Leaflet 1.9.4 (licence BSD), hébergée localement
  vendor/qrcode/    qrcode-generator 1.4.4 (licence MIT) : QR code de la licence
  vendor/swagger-ui/ Swagger UI 5.32.15 (licence Apache 2.0) : documentation de l'API (api-docs.html)
  session.js        connexion, profil, mots de passe, droits et appels API, partagé par les pages
  mot-de-passe.*    choix du mot de passe depuis un lien d'invitation ou de réinitialisation
  demande-structure.*  formulaire public de demande de création de structure
  newsletters.*     newsletters (profil Gestionnaire) : liste, édition avec aperçu, rapport d'envoi
  desinscription.*  désinscription des newsletters par lien personnel
  modele-import-utilisateurs.csv  modèle d'import CSV
  logo.svg, logo-sombre.svg  logo Calendive (page d'agenda dont le bas est la mer ; point sable : l'étale)
  favicon.svg, favicon-32.png, apple-touch-icon.png  icônes (onglet, écran d'accueil)
  manifest.webmanifest, icon-*.png, sw.js, hors-ligne.html  application installable (PWA), page hors connexion
  fonts/            police Sora (logo et titres), SIL OFL, hébergée localement
docker/crontab      tâches périodiques mises en file par le scheduler
tests/              suite pytest (voir « Tests et intégration continue »)
.github/workflows/  CI
Dockerfile
docker-compose.yml
.env.example
data/plongee.db     base générée (non versionnée)
data/plongee-marees.db  marées précalculées (hauteurs, étales, soleil), rattachées à la base ; recalculables, non sauvegardées
models/             fichiers FES (non versionnés, licence AVISO+)
```

Les fichiers FES sont soumis à la licence AVISO+ (indépendante de la licence de ce projet) : ne pas les redistribuer ni les versionner.

## Pistes

- Valider les sorties sur une année complète contre maree.info / l'annuaire SHOM.
- Renseigner les `offset_zh_m` manquants depuis les RAM du Shom.
- Intégrer l'atlas régional Ifremer/PREVIMER ([accès sur demande](https://marc.ifremer.fr/produits/atlas_de_composantes_harmoniques)) : format non lu nativement par pyTMD, seul `tide_model.py` serait à adapter.
- Courant des sites dans les newsletters et la recherche.

## Contribuer

Voir [CONTRIBUTING.md](CONTRIBUTING.md). Pour signaler une faille de sécurité : [SECURITY.md](SECURITY.md).

## Licence

Copyright © Jérôme Sourdin et contributeurs.

Ce programme est un logiciel libre : vous pouvez le redistribuer et/ou le modifier selon les termes de la [GNU General Public License](LICENSE) telle que publiée par la Free Software Foundation, version 3 de la licence ou (à votre choix) toute version ultérieure.

Il est distribué dans l'espoir qu'il sera utile, mais **sans aucune garantie** ; voir le fichier [LICENSE](LICENSE) pour plus de détails.
