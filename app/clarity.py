"""
Clarté de l'eau attendue aux sites de plongée, sur DAYS jours : « favorable », « incertain » ou « risque d'eau
trouble ». Une tendance pour choisir un site et un jour, jamais une visibilité en mètres.

- Principe : la houle des derniers jours remet le sédiment en suspension. On la compare à ce qui est NORMAL à cet
  endroit et à cette période de l'année (normale de 3 ans), et on ajoute le coefficient de marée.
- Formule calée sur les mesures de turbidité du réseau REPHY d'Ifremer (SEANOE, doi:10.17882/47248) : 33 stations
  côtières de Dunkerque au Pays basque, 2014-2019, vérifiée sur 2020-2022 et sur des stations non utilisées pour
  le calage. Part des jours nettement plus troubles que d'habitude (x 1,7), sur l'année : favorable 7 %, incertain 19 %,
  risque 38 %. Vent et pluie, essayés, n'amélioraient pas le résultat. Turbidité de SURFACE, houle constatée
  (et non prévue) : la réalité est un peu moins bonne, surtout en fin de période.
- Abri : les directions de houle auxquelles le site est exposé, réglées par l'administrateur. Une houle venue
  d'ailleurs compte avec une hauteur réduite (SHELTER) : hypothèse physique, non vérifiée par les mesures.
- Clarté habituelle du site (claire, moyenne, trouble), réglée par l'administrateur : elle ne change pas le niveau
  du jour mais le classement des sites entre eux, où elle pèse plus que la météo.
- Hors de la zone de calage (Manche, Atlantique français), aucune indication.
- Source : Open-Meteo Marine (CC BY 4.0), par maille de 0,05° partagée entre structures, en cache (sea_state_cache).
  Une panne n'affiche simplement rien ; WEATHER=0 coupe tout appel.

Route : GET /api/site-clarity (membres : sites de leur structure).
"""

from __future__ import annotations

import json
import math
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from fastapi import APIRouter

from . import auth, db, weather
from .auth import CurrentMember

router = APIRouter(prefix="/api")

DAYS = 7
PAST_DAYS = 7
CACHE_HOURS = 6
STALE_HOURS = 36                 # en panne, une prévision plus ancienne n'est plus montrée
NORMAL_YEARS = 3
NORMAL_CACHE_DAYS = 180
RETRY_SECONDS = 600              # après un échec, pas de nouvel essai avant 10 min (Open-Meteo lent ou en quota)
ATTRIBUTION = "Houle : Open-Meteo.com (CC BY 4.0)"

SECTORS = ("N", "NE", "E", "SE", "S", "SO", "O", "NO")
CLARITIES = ("clear", "medium", "turbid")
# écart (logarithme de la turbidité) à un site moyen : tiers des stations REPHY
CLARITY_OFFSET = {"clear": -0.67, "medium": 0.0, "turbid": 0.56, None: 0.0}
SHELTER = 0.5                    # hauteur de houle retenue quand elle vient d'une direction abritée
# calage REPHY : écart de la houle à sa normale (veille ; moyenne de 7 jours) et coefficient
W_DAY_BEFORE, W_WEEK, W_COEF, CONST = 0.129, 0.226, 0.0035, -0.0035
GOOD_BELOW, RISK_FROM = -0.05, 0.25

_failed: dict[tuple[str, str], float] = {}
_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="clarte")


# ---------------------------------------------------------------------------
# Calcul (sans réseau ni base)
# ---------------------------------------------------------------------------

def in_area(lat: float, lon: float) -> bool:
    """Manche et Atlantique français (zone des mesures ayant servi au calage) ; pas la Méditerranée."""
    return 43.2 <= lat <= 51.5 and -6.5 <= lon <= 2.8


def exposed(direction: float | None, sectors: list[str]) -> bool:
    """La houle venant de `direction` atteint-elle le site ? Marge d'un secteur : la houle contourne les pointes."""
    if not sectors or direction is None:
        return True
    return any(abs((direction - 45 * SECTORS.index(s) + 180) % 360 - 180) <= 45 for s in sectors)


def energy(height: float, period: float) -> float:
    return max(height * height * period, 0.05)


def spring_neap(day: date) -> float:
    """Écart approché du coefficient à sa moyenne (vives-eaux > 0), d'après la lune : même calcul qu'au calage."""
    moon = (day - date(2000, 1, 6)).days - 0.5
    perigee = (day - date(2000, 1, 20)).days - 1.5
    return 25 * math.cos(2 * math.pi * (moon - 1.5) / 14.765) + 12 * math.cos(2 * math.pi * perigee / 27.5546)


def features(sea: dict[str, list], day: date, sectors: list[str] = ()) -> tuple[float, float] | None:
    """(houle de la veille, houle des 7 derniers jours) en logarithme d'énergie ; None s'il manque des jours."""
    values = []
    for back in range(7):
        row = sea.get((day - timedelta(days=back)).isoformat())
        if row is None or row[0] is None or row[1] is None:
            return None
        height = row[0] if exposed(row[2], sectors) else row[0] * SHELTER
        values.append(energy(height, row[1]))
    return math.log(values[1]), math.log(sum(values) / 7)


def monthly_normals(sea: dict[str, list]) -> dict[str, list[float]]:
    """{mois: [normale de la veille, normale des 7 jours]}, lissée sur trois mois ; {} si l'historique est trop court."""
    by_month: dict[int, list[tuple[float, float]]] = {}
    for key in sea:
        f = features(sea, date.fromisoformat(key))
        if f is not None:
            by_month.setdefault(int(key[5:7]), []).append(f)
    if len(by_month) < 12 or min(map(len, by_month.values())) < 20:
        return {}
    mean = {m: [sum(x[i] for x in v) / len(v) for i in (0, 1)] for m, v in by_month.items()}
    return {str(m): [(mean[(m - 2) % 12 + 1][i] + 2 * mean[m][i] + mean[m % 12 + 1][i]) / 4 for i in (0, 1)]
            for m in range(1, 13)}


def day_outlook(sea: dict[str, list], normals: dict[str, list[float]], day: date, sectors: list[str]) -> dict | None:
    f, normal = features(sea, day, sectors), normals.get(str(day.month))
    if f is None or normal is None:
        return None
    swell = W_DAY_BEFORE * (f[0] - normal[0]) + W_WEEK * (f[1] - normal[1])
    tide = W_COEF * spring_neap(day)
    score = CONST + swell + tide
    level = "good" if score < GOOD_BELOW else "risk" if score >= RISK_FROM else "unsure"
    last = [sea[(day - timedelta(days=b)).isoformat()] for b in range(7)]
    peak = max(last, key=lambda r: energy(r[0], r[1]))
    reasons = []
    if swell >= 0.1:
        reasons.append("houle récente plus forte que d'habitude en cette saison")
    elif swell <= -0.1:
        reasons.append("houle récente plus faible que d'habitude en cette saison")
    else:
        reasons.append("houle récente habituelle pour la saison")
    if not exposed(peak[2], sectors):
        reasons.append("site abrité de la plus forte houle")
    if tide >= 0.05:
        reasons.append("vives-eaux")
    elif tide <= -0.05:
        reasons.append("mortes-eaux")
    return {"level": level, "score": round(score, 3), "wave_max_7d": round(peak[0], 1), "reasons": reasons}


# ---------------------------------------------------------------------------
# Données (Open-Meteo, en cache)
# ---------------------------------------------------------------------------

def cell_of(lat: float, lon: float) -> str:
    """Maille de 0,05° (environ 5 km) : les sites voisins partagent les mêmes appels."""
    return f"{round(lat * 20) / 20:.2f},{round(lon * 20) / 20:.2f}"


def fetch(cell: str, **period) -> dict[str, list]:
    """{"AAAA-MM-JJ": [hauteur max (m), période max (s), direction d'où vient la houle (°)]}."""
    lat, lon = cell.split(",")
    d = weather._get_json(weather.MARINE_URL, {
        "latitude": lat, "longitude": lon, "timezone": "Europe/Paris", "cell_selection": "sea",
        "daily": "wave_height_max,wave_period_max,wave_direction_dominant", **period})["daily"]
    return {t: [d["wave_height_max"][i], d["wave_period_max"][i], d["wave_direction_dominant"][i]]
            for i, t in enumerate(d["time"])}


def fetch_forecast(cell: str) -> dict:
    return fetch(cell, past_days=PAST_DAYS, forecast_days=DAYS)


def fetch_normals(cell: str) -> dict:
    end = date.today() - timedelta(days=7)
    return monthly_normals(fetch(cell, start_date=(end - timedelta(days=365 * NORMAL_YEARS)).isoformat(),
                                 end_date=end.isoformat()))


def _cached(cell: str, kind: str, fetcher, fresh: timedelta, stale: timedelta) -> dict | None:
    now = datetime.now(timezone.utc)
    row = db.get_sea_state(cell, kind)
    age = now - datetime.fromisoformat(row["fetched_at"]) if row else None
    if row and age < fresh:
        return json.loads(row["data"])
    if time.monotonic() - _failed.get((cell, kind), -RETRY_SECONDS) >= RETRY_SECONDS:
        try:
            data = fetcher(cell)
            if not data:
                raise ValueError("historique de houle insuffisant")
            db.save_sea_state(cell, kind, now.isoformat(timespec="seconds"), json.dumps(data))
            _failed.pop((cell, kind), None)
            return data
        except (OSError, ValueError, KeyError, TypeError) as e:
            _failed[(cell, kind)] = time.monotonic()
            print(f"[clarté] {cell} ({kind}) : {e}", file=sys.stderr, flush=True)
    return json.loads(row["data"]) if row and age < stale else None


def _cell_data(cell: str) -> tuple[dict, dict] | None:
    normals = _cached(cell, "normal", fetch_normals, timedelta(days=NORMAL_CACHE_DAYS), timedelta(days=3650))
    if normals is None:
        return None
    sea = _cached(cell, "forecast", fetch_forecast, timedelta(hours=CACHE_HOURS), timedelta(hours=STALE_HOURS))
    return None if sea is None else (sea, normals)


@router.get("/site-clarity")
def site_clarity(user: CurrentMember):
    """Tendance de clarté de l'eau aux sites de la structure pour les 7 prochains jours, du site le plus prometteur
    au moins bon (moyenne de la période, clarté habituelle du site comprise). Indicatif : ni mesure, ni visibilité
    en mètres. rank : plus il est bas, plus l'eau devrait être claire ce jour-là."""
    auth.require_feature(user, "currents")
    if not weather.ENABLED:
        return {"enabled": False, "attribution": None, "days": [], "sites": []}
    today = datetime.now(ZoneInfo("Europe/Paris")).date()
    days = [today + timedelta(days=i) for i in range(DAYS)]
    rows = db.list_dive_sites(user["structure_id"])
    cells = sorted({cell_of(r["lat"], r["lon"]) for r in rows if in_area(r["lat"], r["lon"])})
    data = dict(zip(cells, _pool.map(_cell_data, cells)))
    sites = []
    for r in rows:
        out = {"id": r["id"], "name": r["name"], "clarity": r["clarity"], "reason": None, "days": {}}
        found = data.get(cell_of(r["lat"], r["lon"]))
        if not in_area(r["lat"], r["lon"]):
            out["reason"] = "hors de la zone couverte (Manche et Atlantique français)"
        elif found is not None:
            for d in days:
                o = day_outlook(found[0], found[1], d, parse_exposure(r["exposure"]))
                if o is not None:
                    o["rank"] = round(o["score"] + CLARITY_OFFSET[r["clarity"]], 3)
                    out["days"][d.isoformat()] = o
        if not out["days"] and out["reason"] is None:
            out["reason"] = "prévision de houle indisponible pour le moment"
        sites.append(out)
    sites.sort(key=lambda s: (not s["days"], sum(o["rank"] for o in s["days"].values()) / max(len(s["days"]), 1)))
    return {"enabled": True, "attribution": ATTRIBUTION, "days": [d.isoformat() for d in days], "sites": sites}


def parse_exposure(stored: str | None) -> list[str]:
    return [s for s in (stored or "").split(",") if s in SECTORS]
