"""
API web de l'application d'aide au choix de plongées.

Ne fait AUCUN calcul de marée ou d'astronomie à la volée : elle lit
uniquement les tables précalculées par `precompute.py`. Le classement des
créneaux (bon/moyen/mauvais) se fait ici, à partir de critères réglables
envoyés par le front (coefficient max, phase de marée préférée, marge
autour de l'étale, type de lumière du jour requis).
"""

from __future__ import annotations

import mimetypes
import sys
import threading
import time
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import sqlite3
from typing import Annotated

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles

from . import account_security, admin, seo, api_tokens, openapi_doc, tide_data, audit, communication, ops, quality, auth, dashboard, structure_home, user_bulk, structure_profile, member_prefs, logbook, push, weather, calendar_feed, calendar_fr, clarity, currents, contact, db, divers, mailjet_admin, memberships, newsletters, recovery, security, selections, structures, unavailability, user_import, water
from . import cancellations, duties, google_login, guests, payments, site, site_domains
from .slots import PM_SEARCH_PAD, rdv_time
from .slots import local_time as _local_time, nearest_pm_coef as _nearest_pm_coef

# Documentation de l'API (openapi_doc.py) : description OpenAPI sous /api, page Swagger hébergée par le site
app = FastAPI(title="Calendive", docs_url=None, redoc_url=None,
              openapi_url=openapi_doc.OPENAPI_URL if openapi_doc.ENABLED else None)
# Manifeste de l'application installable : type absent de certaines tables MIME système
mimetypes.add_type("application/manifest+json", ".webmanifest")
# Le frontend est servi par cette même application : pas de CORS par défaut. CORS_ORIGINS
# (liste séparée par des virgules) ouvre l'API à d'autres origines, avec cookies, au cas par cas.
if security.ALLOWED_ORIGINS:
    app.add_middleware(
        CORSMiddleware, allow_origins=security.ALLOWED_ORIGINS, allow_credentials=True,
        allow_methods=["*"], allow_headers=["*"],
    )
audit.install(app)      # journal d'activité (modifications faites par un compte connecté)
ops.install(app)        # mode maintenance : lecture seule sauf pour les super administrateurs
site_domains.install(app)   # domaines des structures : leur page vitrine (le reste renvoyé vers Calendive)
security.install(app)   # en-têtes de sécurité (CSP…) et contrôle de l'origine des requêtes qui modifient des données
# Compression des réponses (JSON, JS, CSS) : la liste des créneaux d'une structure active pèse des centaines de Ko,
# une dizaine une fois compressée ; zlib travaille hors du verrou de Python
app.add_middleware(GZipMiddleware, minimum_size=1024)
app.add_middleware(security.BodySizeLimit)   # en dernier : la première protection traversée


@app.middleware("http")
async def _revalidate_static(request, call_next):
    """Frontend : le navigateur revalide à chaque chargement (304 si inchangé,
    grâce à l'ETag de StaticFiles). Sans cela, après une mise à jour, il peut
    garder l'ancien JS en cache et afficher des boutons que l'API refuse."""
    response = await call_next(request)
    if not request.url.path.startswith("/api/"):
        response.headers.setdefault("Cache-Control", "no-cache")
    return response
# Comptes, préférences et administration (/api/auth, /api/me, /api/admin)
app.include_router(auth.router)
# Mot de passe oublié, invitations (/api/auth/forgot-password, /api/auth/reset-password…)
app.include_router(recovery.router)
# Import CSV de comptes (/api/admin/users/import)
app.include_router(user_import.router)
# Administration des données : ports, précalcul, téléchargement FES (/api/admin)
app.include_router(admin.router)
# Structures (/api/admin/structures)
app.include_router(structures.router)
# Types de créneaux et créneaux choisis par structure (/api/slot-types, /api/selections, /api/admin/slot-types)
app.include_router(selections.router)
app.include_router(cancellations.router)
app.include_router(payments.router)
app.include_router(google_login.router)
app.include_router(guests.router)
app.include_router(duties.router)
app.include_router(site.router)
app.include_router(site_domains.router)
app.include_router(unavailability.router)
app.include_router(water.router)
# Sites de plongée et courants de marée (/api/dive-sites, /api/admin/dive-sites)
app.include_router(currents.router)
app.include_router(clarity.router)
# Créneaux choisis dans le calendrier du téléphone : fichier .ics et abonnement (/api/selections.ics, /api/calendar)
app.include_router(calendar_feed.router)
# Demandes de création de structure : formulaire public et administration (/api/structure-requests)
app.include_router(contact.router)
# Connexion Mailjet d'une structure (/api/admin/mailjet)
app.include_router(mailjet_admin.router)
# Invitations à rejoindre une structure (/api/admin/structure-invitations, /api/me/invitations)
app.include_router(memberships.router)
# Newsletters : rédaction, envoi, suivi, désinscription, événements Mailjet (/api/newsletters, /api/mailjet/events)
app.include_router(newsletters.router)
app.include_router(divers.router)
app.include_router(audit.router)
app.include_router(dashboard.router)
app.include_router(structure_home.router)
app.include_router(user_bulk.router)
app.include_router(structure_profile.router)
app.include_router(member_prefs.router)
app.include_router(logbook.router)
app.include_router(push.router)
# Jetons d'API des comptes, pour les outils tiers (/api/me/api-tokens)
app.include_router(api_tokens.router)
# Données de marée publiques d'un port : étales et hauteurs d'eau (/api/ports/{id}/tides, /heights)
app.include_router(tide_data.router)
app.include_router(weather.router)
app.include_router(account_security.router)
app.include_router(communication.router)
app.include_router(ops.router)
# Référencement : robots.txt, plan du site, pages publiques à balises absolues, horaires de marée par port
app.include_router(seo.router)
app.include_router(quality.router)


openapi_doc.install(app)


@app.on_event("startup")
def _startup() -> None:
    started = time.monotonic()
    db.init_db()
    print(f"[démarrage] base prête en {time.monotonic() - started:.1f} s", flush=True)
    # contrôles des années de marée (santé, tableau de bord) préparés en arrière-plan : le premier affichage
    # de l'administration n'attend pas leur calcul
    threading.Thread(target=_warm_health, name="warm-health", daemon=True).start()


def _warm_health() -> None:
    from . import health
    try:
        health.collect()
    except Exception as exc:   # jamais bloquant : la page la recalculera
        print(f"[santé] préparation impossible : {exc}", file=sys.stderr, flush=True)


@app.get("/healthz", include_in_schema=False)
def healthz():
    """Sonde de disponibilité (conteneur, supervision externe) : la base répond-elle ? Aucun détail public."""
    try:
        with db.get_conn() as conn:
            conn.execute("SELECT 1 FROM ports LIMIT 1").fetchall()
    except Exception:
        return JSONResponse({"status": "down"}, status_code=503)
    return {"status": "ok"}


@app.get("/api/ports")
def api_list_ports():
    return [
        {"id": p["id"], "name": p["name"], "latitude": p["latitude"], "longitude": p["longitude"]}
        # seuls les ports déjà précalculés sont proposés aux utilisateurs
        for p in db.list_ports(with_data_only=True)
    ]


def _day_info(d: date, holidays: dict, vacations: dict) -> dict:
    """Nature du jour affiché : week-end, jour férié, vacances scolaires."""
    return {
        "weekday": d.isoweekday(),          # 1 = lundi … 7 = dimanche
        "weekend": d.isoweekday() >= 6,
        "holiday": holidays.get(d),          # libellé du jour férié ou None
        "school_holiday": vacations.get(d),  # libellé des vacances ou None
    }


def _sun_info(sun) -> dict:
    """Heures de soleil du jour (déjà en heure locale HH:MM dans la base)."""
    if sun is None:
        return {"sunrise": None, "sunset": None, "nautical_dawn": None, "nautical_dusk": None}
    return {
        "sunrise": sun["sunrise_local"],
        "sunset": sun["sunset_local"],
        "nautical_dawn": sun["nautical_dawn_local"],
        "nautical_dusk": sun["nautical_dusk_local"],
    }


MAX_CALENDAR_DAYS = 62   # un mois affiché (6 semaines) avec de la marge


@app.get("/api/calendar-days")
def api_calendar_days(
    start: date = Query(..., description="Premier jour (inclus), YYYY-MM-DD"),
    end: date = Query(..., description="Dernier jour (inclus), YYYY-MM-DD"),
    port_id: int | None = Query(None, description="Vacances de l'académie de ce port (sinon : celle de la structure)"),
    user: Annotated[sqlite3.Row | None, Depends(auth.optional_user)] = None,
):
    """Jours fériés et vacances scolaires de la période, pour le calendrier des créneaux choisis :
    {jour: {holiday, school_holiday}}, jours ordinaires omis. Vacances de l'académie de la structure du compte (ou du
    port demandé ; visiteur : académie par défaut). Données publiques : pas de connexion requise."""
    if end < start:
        raise HTTPException(422, "La date de fin précède la date de début")
    if (end - start).days + 1 > MAX_CALENDAR_DAYS:
        raise HTTPException(422, f"Période trop longue : {MAX_CALENDAR_DAYS} jours au plus")
    port = db.get_port(port_id) if port_id is not None else None
    if port_id is not None and port is None:
        raise HTTPException(404, "Port inconnu")
    academy = calendar_fr.port_academy(port) if port is not None else \
        calendar_fr.structure_academy(user["structure_id"] if user is not None else None)
    holidays = calendar_fr.public_holidays_range(start, end)
    vacations = calendar_fr.school_holidays_by_day(start, end, academy)
    days = {
        d.isoformat(): {"holiday": holidays.get(d), "school_holiday": vacations.get(d)}
        for d in sorted(set(holidays) | set(vacations))
    }
    return {**calendar_fr.academy_label(academy), "days": days}


def _note_port_viewed(port_id: int) -> None:
    """Port recherché : il fait partie des ports dont le mois glissant api-maree.fr est rafraîchi chaque jour."""
    try:
        db.touch_port_viewed(port_id, datetime.now(ZoneInfo("UTC")).isoformat(timespec="seconds"))
    except sqlite3.OperationalError:
        pass                     # base momentanément occupée : la recherche ne doit pas échouer pour si peu


MAX_SEARCH_DAYS = 400   # un précalcul couvre une année ; au-delà, la requête ne renverrait presque rien et coûterait cher


@app.get("/api/dive-windows", openapi_extra=openapi_doc.PUBLIC)
def api_dive_windows(
    port_id: int,
    start: date = Query(..., description="Date de début (incluse), YYYY-MM-DD"),
    end: date = Query(..., description="Date de fin (incluse), YYYY-MM-DD"),
    max_coefficient: float = Query(100, ge=0, le=120),
    tide_phase: str = Query("both", pattern="^(PM|BM|both)$"),
    daylight: str = Query("nautical", pattern="^(civil|nautical|none)$"),
    margin_minutes: int = Query(45, ge=0, le=240, description="Demi-largeur de la fenêtre autour de l'étale"),
    user: Annotated[sqlite3.Row | None, Depends(auth.optional_user)] = None,
):
    port = db.get_port(port_id)
    if port is None:
        raise HTTPException(404, "Port inconnu")
    if end < start:
        raise HTTPException(422, "La date de fin précède la date de début")
    _note_port_viewed(port_id)
    if (end - start).days > MAX_SEARCH_DAYS:
        raise HTTPException(422, f"Période trop longue : {MAX_SEARCH_DAYS} jours au plus")
    tz = ZoneInfo(port["timezone"])
    # Heure de RDV réservée aux comptes connectés, selon le délai de leur
    # structure (2 h sans structure) ; None : visiteur anonyme, pas de RDV.
    rdv_offset = db.get_rdv_offset(user["structure_id"]) if user is not None else None
    # Horaires vus par la structure du compte (api-maree.fr, correction) ; visiteur : tout activé
    structure_id = user["structure_id"] if user is not None else None
    sources = db.get_structure_sources(structure_id)
    # Plages d'indisponibilité de la structure du compte : étales qu'elle ne peut pas choisir
    unavailable = (db.list_unavailabilities(user["structure_id"], (start - timedelta(days=1)).isoformat())   # RDV la veille
                   if user is not None and user["structure_id"] is not None else [])

    start_utc = datetime.combine(start, datetime.min.time(), tzinfo=tz).astimezone(ZoneInfo("UTC"))
    end_utc = (datetime.combine(end, datetime.min.time(), tzinfo=tz) + timedelta(days=1)).astimezone(ZoneInfo("UTC"))

    extrema = db.get_extrema_range(port_id, start_utc.isoformat(), end_utc.isoformat(), sources)
    sun_rows = {
        r["date"]: r
        for r in db.get_sun_times_range(port_id, start.isoformat(), end.isoformat())
    }

    # Pleines mers avec coefficient, sur une plage élargie de 13 h de chaque
    # côté pour que les BM en bord de période trouvent aussi leur PM voisine.
    pad = PM_SEARCH_PAD
    pm_list = [
        (_local_time(e["ts_utc"], tz), e["coefficient"])
        for e in db.get_extrema_range(port_id, (start_utc - pad).isoformat(), (end_utc + pad).isoformat(), sources)
        if e["kind"] == "PM" and e["coefficient"] is not None
    ]

    # Calendrier du jour de l'étale (date affichée dans le tableau) ; vacances de l'académie du port choisi
    academy = calendar_fr.port_academy(port)
    holidays = calendar_fr.public_holidays_range(start, end)
    vacations = calendar_fr.school_holidays_by_day(start, end, academy)

    results = []
    for ex in extrema:
        if tide_phase != "both" and ex["kind"] != tide_phase:
            continue

        local_dt = _local_time(ex["ts_utc"], tz)

        # Basse mer : on prend le coefficient de la pleine mer la plus proche
        if ex["kind"] == "PM":
            coefficient = ex["coefficient"]
        else:
            coefficient = _nearest_pm_coef(local_dt, pm_list)

        # Filtre coefficient max, appliqué aux PM comme aux BM
        if coefficient is not None and coefficient > max_coefficient:
            continue

        day_key = local_dt.date().isoformat()
        sun = sun_rows.get(day_key)

        window_start = local_dt - timedelta(minutes=margin_minutes)
        window_end = local_dt + timedelta(minutes=margin_minutes)

        in_daylight = None
        daylight_bounds = None
        if daylight != "none" and sun is not None:
            if daylight == "nautical":
                lo, hi = sun["nautical_dawn_local"], sun["nautical_dusk_local"]
            else:
                lo, hi = sun["sunrise_local"], sun["sunset_local"]
            if lo and hi:
                lo_dt = datetime.combine(local_dt.date(), datetime.strptime(lo, "%H:%M").time())
                hi_dt = datetime.combine(local_dt.date(), datetime.strptime(hi, "%H:%M").time())
                if hi_dt <= lo_dt:
                    # le crépuscule tombe après minuit (nautique, en juin sur les côtes bretonnes : 00:04) :
                    # c'est celui du lendemain
                    hi_dt += timedelta(days=1)
                daylight_bounds = {"start": lo, "end": hi}
                in_daylight = lo_dt <= window_start.replace(tzinfo=None) and window_end.replace(tzinfo=None) <= hi_dt

        if daylight != "none" and not in_daylight:
            continue

        results.append(
            {
                # clé du créneau (port_id + ts_utc), utilisée pour le choisir
                "port_id": port_id,
                "ts_utc": ex["ts_utc"],
                "date": day_key,
                "kind": ex["kind"],
                "time": local_dt.strftime("%H:%M"),
                "height_m": round(ex["height_m"], 2),
                "coefficient": coefficient,
                "day": _day_info(local_dt.date(), holidays, vacations),
                "sun": _sun_info(sun),
                "window": {
                    "start": window_start.strftime("%H:%M"),
                    "end": window_end.strftime("%H:%M"),
                },
                "daylight_bounds": daylight_bounds,
                "fully_in_daylight": in_daylight,
            }
        )
        if rdv_offset is not None:
            rdv_dt = rdv_time(local_dt, rdv_offset)
            results[-1]["rdv"] = {"date": rdv_dt.date().isoformat(), "time": rdv_dt.strftime("%H:%M")}
            blocked = unavailability.blocking(unavailable, *unavailability.tide_span(
                rdv_dt.date().isoformat(), rdv_dt.strftime("%H:%M"), day_key, local_dt.strftime("%H:%M")))
            if blocked is not None:
                results[-1]["unavailable"] = {"label": unavailability.describe(blocked), "reason": blocked["reason"]}

    results.sort(key=lambda r: (r["date"], r["time"]))

    # Vacances : la table peut être vide (synchro jamais faite ou échouée) —
    # on le signale au front plutôt que d'afficher silencieusement « aucune vacance ».
    n_periods, last_end = db.school_holidays_coverage(academy)
    school_holidays_status = {
        **calendar_fr.academy_label(academy),
        "periods": n_periods,
        "covered": bool(n_periods) and last_end is not None and last_end > end.isoformat(),
    }

    return {"port": port["name"], "rdv_offset_minutes": rdv_offset, "school_holidays": school_holidays_status,
            "tide_sources": {"api_maree": sources[0] == "api", "calibration": sources.index("cal") < sources.index("fes")},
            "criteria": {
        "max_coefficient": max_coefficient, "tide_phase": tide_phase,
        "daylight": daylight, "margin_minutes": margin_minutes,
    }, "results": results}


STATIC_DIR = "static"


@app.get("/", include_in_schema=False)
def home(request: Request, user: Annotated[sqlite3.Row | None, Depends(auth.optional_user)]):
    """Page d'accueil : un membre connecté arrive directement sur les créneaux choisis de sa structure ; les
    autres (visiteurs, comptes sans structure) sur la page de présentation (accueil.html). La recherche reste
    accessible à tous par /index.html."""
    if user is not None and user["structure_id"] is not None:
        # relatif : fonctionne aussi derrière un préfixe de chemin (Traefik)
        return RedirectResponse("mes-creneaux.html", status_code=307)
    return seo.static_page(request, "accueil.html", "/")


# Sert le frontend statique (accueil.html, index.html, app.js, style.css)
app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")