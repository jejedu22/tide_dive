"""
API d'administration des données : ports, tâches (précalcul, recalage
api-maree.fr, téléchargement FES, vacances scolaires) et état général. Réservée aux super administrateurs.

Les tâches ne sont jamais exécutées ici : elles sont mises en file et le
worker (python -m app.jobs worker) les exécute. Voir jobs.py.
"""

from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import numpy as np
from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel, Field, field_validator

from . import academies, calendar_fr, db, health, jobs, level_estimate, ram, tide_model, tide_reference
from .auth import CurrentSuperAdmin as CurrentAdmin
from .ports_catalog import PORTS

router = APIRouter(prefix="/api/admin")


# ---------------------------------------------------------------------------
# État général
# ---------------------------------------------------------------------------

def _models_summary() -> dict:
    """Contenu du dossier des modèles FES, par sous-dossier de premier niveau."""
    root = Path(jobs.MODEL_DIR)
    out = {"directory": str(root), "exists": root.is_dir(), "total_bytes": 0, "files": 0, "entries": []}
    if not out["exists"]:
        return out
    for entry in sorted(root.iterdir()):
        if entry.name.startswith("."):
            continue
        size = files = 0
        latest = 0.0
        paths = entry.rglob("*") if entry.is_dir() else [entry]
        for f in paths:
            if f.is_file():
                st = f.stat()
                size += st.st_size
                files += 1
                latest = max(latest, st.st_mtime)
        out["entries"].append({
            "name": entry.name,
            "bytes": size,
            "files": files,
            "modified_at": datetime.fromtimestamp(latest, timezone.utc).isoformat(timespec="seconds") if latest else None,
        })
        out["total_bytes"] += size
        out["files"] += files
    return out


def _worker_summary() -> dict:
    row = db.get_worker_status()
    if row is None:
        return {"alive": False, "heartbeat_at": None, "current_job_id": None, "info": {}}
    age = (datetime.now(timezone.utc) - datetime.fromisoformat(row["heartbeat_at"])).total_seconds()
    return {
        "alive": age <= jobs.HEARTBEAT_STALE_SECONDS,
        "heartbeat_at": row["heartbeat_at"],
        "current_job_id": row["current_job_id"],
        "info": json.loads(row["info_json"] or "{}"),
    }


def _fes_files(model: str) -> dict:
    """Fichiers du modèle présents dans le dossier partagé (ondes utilisées seulement)."""
    try:
        missing, expected = tide_model.missing_model_files(model, jobs.MODEL_DIR)
    except Exception as exc:  # pyTMD absent ou modèle inconnu : on le dit sans casser la page
        return {"model": model, "available": None, "error": str(exc)}
    return {"model": model, "available": not missing, "missing": len(missing), "expected": len(expected)}


@router.get("/status")
def admin_status(admin: CurrentAdmin):
    holidays = []
    for academy in calendar_fr.academies_in_use():
        n_periods, last_end = db.school_holidays_coverage(academy)
        holidays.append({**calendar_fr.academy_label(academy), "periods": n_periods, "last_end": last_end})
    return {
        "models": _models_summary(),
        "fes_models": [_fes_files(m) for m in jobs.FES_MODELS],
        "fes_model": jobs.current_fes_model(),
        "worker": _worker_summary(),
        "school_holidays": holidays,          # une entrée par académie utilisée (ports, structures, défaut)
        "academies": list(academies.ACADEMIES),
        "api_maree_configured": tide_reference.configured(),
        "api_maree_usage": tide_reference.usage(),        # requêtes de l'heure, budget, blocage éventuel
    }


@router.get("/health")
def admin_health(admin: CurrentAdmin):
    """Problèmes détectés (données manquantes ou incohérentes, tâches en échec, sauvegarde, disque…)."""
    return health.summary(health.collect(deep=False))


class TideModelIn(BaseModel):
    model: Literal["FES2014", "FES2022"]  # = jobs.FES_MODELS


@router.put("/settings/tide-model")
def admin_set_tide_model(body: TideModelIn, admin: CurrentAdmin):
    """Modèle utilisé par les prochains calculs (les tâches déjà en file gardent le leur)."""
    db.set_setting(jobs.MODEL_SETTING, body.model, jobs.now_iso(), admin["username"])
    return {"fes_model": jobs.current_fes_model()}


# ---------------------------------------------------------------------------
# Ports
# ---------------------------------------------------------------------------

def _check_tz(v: str) -> str:
    try:
        ZoneInfo(v)
    except (ZoneInfoNotFoundError, ValueError):
        raise ValueError(f"fuseau horaire inconnu : {v}")
    return v


# Identifiant de site api-maree.fr, ex. « port-en-bessin »
SITE_PATTERN = r"^[a-z0-9][a-z0-9-]{0,79}$"


def _check_academy(v: str | None) -> str | None:
    v = (v or "").strip() or None
    if v is not None and v not in academies.ACADEMIES:
        raise ValueError(f"académie inconnue : {v}")
    return v


class PortIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    latitude: float = Field(ge=-90, le=90)
    longitude: float = Field(ge=-180, le=180)
    offset_zh_m: float | None = Field(None, gt=0, le=20, description="Niveau moyen au-dessus du zéro des cartes (m)")
    timezone: str = "Europe/Paris"
    auto_precompute: bool = True
    api_maree_site: str | None = Field(None, pattern=SITE_PATTERN, description="Identifiant du site api-maree.fr")
    academy: str | None = Field(None, description="Académie des vacances scolaires ; vide : d'après la position")

    @field_validator("academy")
    @classmethod
    def _academy(cls, v: str | None) -> str | None:
        return _check_academy(v)

    @field_validator("name")
    @classmethod
    def _strip(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("nom vide")
        return v

    @field_validator("timezone")
    @classmethod
    def _tz(cls, v: str) -> str:
        return _check_tz(v)


class PortPatch(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=80)
    latitude: float | None = Field(None, ge=-90, le=90)
    longitude: float | None = Field(None, ge=-180, le=180)
    offset_zh_m: float | None = Field(None, gt=0, le=20)
    timezone: str | None = None
    auto_precompute: bool | None = None
    api_maree_site: str | None = Field(None, pattern=SITE_PATTERN)
    academy: str | None = None          # null ou "" : d'après la position

    @field_validator("timezone")
    @classmethod
    def _tz(cls, v: str | None) -> str | None:
        return v if v is None else _check_tz(v)

    @field_validator("academy")
    @classmethod
    def _academy(cls, v: str | None) -> str | None:
        return _check_academy(v)


def _calibration_out(cal: sqlite3.Row | None) -> dict | None:
    if cal is None:
        return None
    out = {k: cal[k] for k in cal.keys() if k not in ("port_id", "harmonics_json")}
    # amplitude de correction de chaque onde (m), par importance décroissante
    waves = json.loads(cal["harmonics_json"]) if cal["harmonics_json"] else []
    out["waves"] = sorted(
        ({"name": w["name"], "amplitude_m": round(float(np.hypot(w["cos"], w["sin"])), 3)} for w in waves),
        key=lambda w: -w["amplitude_m"],
    )
    return out


def _short_term_out(win: sqlite3.Row | None) -> dict | None:
    return None if win is None else {k: win[k] for k in win.keys() if k != "port_id"}


def _port_out(row: sqlite3.Row, years: dict[int, list[int]], models: dict[int, dict[int, str]] | None = None,
              calibrations: dict[int, sqlite3.Row] | None = None,
              short_terms: dict[int, sqlite3.Row] | None = None, used: set[int] | None = None) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "latitude": row["latitude"],
        "longitude": row["longitude"],
        "timezone": row["timezone"],
        "offset_zh_m": row["offset_zh_m"],
        "auto_precompute": bool(row["auto_precompute"]),
        "api_maree_site": row["api_maree_site"],
        "offset_estimated": bool(row["offset_estimated"]),
        "academy": row["academy"],                                     # choisie ; None : d'après la position
        "academy_auto": academies.academy_for(row["latitude"], row["longitude"]),
        "academy_effective": calendar_fr.port_academy(row),
        "calibration": _calibration_out((calibrations or {}).get(row["id"])),
        "short_term": _short_term_out((short_terms or {}).get(row["id"])),
        # mois glissant api-maree.fr : chaque jour pour un port utilisé, sinon chaque semaine (quota)
        "short_term_daily": used is not None and row["id"] in used,
        "years": years.get(row["id"], []),
        # modèle de chaque année (absent pour une année calculée avant son enregistrement)
        "year_models": {str(y): m for y, m in (models or {}).get(row["id"], {}).items()},
    }


@router.get("/ports")
def admin_list_ports(admin: CurrentAdmin):
    years, models, cals, shorts = db.years_by_port(), db.models_by_port_year(), db.calibrations_by_port(), db.short_term_windows()
    used = jobs.used_port_ids()
    return [_port_out(p, years, models, cals, shorts, used) for p in db.list_ports()]


@router.get("/ports/catalog")
def admin_ports_catalog(admin: CurrentAdmin):
    """Ports du catalogue pas encore en base, pour préremplir le formulaire."""
    existing = {p["name"].lower() for p in db.list_ports()}
    return [
        {**p, "offset_zh_m": p.get("offset_zh_m") or None}
        for p in PORTS if p["name"].lower() not in existing
    ]


class RamImportIn(BaseModel):
    zones: list[str] = Field(min_length=1, max_length=len(ram.ZONES), description="Zones des RAM du Shom à importer")
    replace_estimated: bool = Field(True, description="Remplacer les niveaux estimés depuis api-maree.fr")
    replace_manual: bool = Field(False, description="Remplacer aussi les niveaux saisis à la main")

    @field_validator("zones")
    @classmethod
    def _zones(cls, v: list[str]) -> list[str]:
        unknown = [z for z in v if z not in ram.ZONES]
        if unknown:
            raise ValueError(f"zone inconnue : {unknown[0]}")
        return v


@router.get("/ports/ram")
def admin_ports_ram(admin: CurrentAdmin):
    """Zones et sites du Shom (Manche et Atlantique) proposés à l'import, avec ce que ferait l'import de toutes les zones."""
    counts = {z: 0 for z in ram.ZONES}
    for s in ram.sites():
        counts[s["zone"]] += 1
    return {**ram.metadata(), "zones": [{"name": z, "sites": n} for z, n in counts.items()],
            "plan": ram.plan(ram.ZONES)}


@router.post("/ports/import-ram/preview")
def admin_ports_ram_preview(body: RamImportIn, admin: CurrentAdmin):
    """Ce que ferait l'import (rien n'est modifié)."""
    return ram.plan(body.zones, body.replace_estimated, body.replace_manual)


@router.post("/ports/import-ram")
def admin_ports_ram_import(body: RamImportIn, admin: CurrentAdmin):
    """Importe les ports du Shom : crée les ports manquants (sans précalcul automatique) et renseigne leur niveau moyen."""
    return ram.apply(body.zones, body.replace_estimated, body.replace_manual)


def _get_port_or_404(port_id: int) -> sqlite3.Row:
    row = db.get_port(port_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Port inconnu")
    return row


def _check_name_free(name: str, except_id: int | None = None) -> None:
    """Noms de ports uniques sans tenir compte de la casse (« binic » = « Binic »)."""
    for p in db.list_ports():
        if p["name"].lower() == name.lower() and p["id"] != except_id:
            raise HTTPException(status.HTTP_409_CONFLICT, f"Le port « {p['name']} » existe déjà")


class EstimateLevelsIn(BaseModel):
    port_id: int | None = Field(None, description="Un port précis (même s'il a déjà un niveau moyen) ; sinon tous ceux qui n'en ont pas")
    limit: int = Field(5, ge=1, le=10)
    exclude: list[int] = Field(default_factory=list, max_length=500, description="Ports déjà en échec")


@router.post("/ports/estimate-levels")
def admin_estimate_levels(body: EstimateLevelsIn, admin: CurrentAdmin):
    """Estime le niveau moyen des ports depuis api-maree.fr (une requête par port ; quota de 360 par heure)."""
    if not tide_reference.configured():
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Clé api-maree.fr absente : renseigner API_MAREE_KEY dans .env.")
    if body.port_id is not None:
        port = _get_port_or_404(body.port_id)
        if not port["api_maree_site"]:
            raise HTTPException(status.HTTP_400_BAD_REQUEST,
                                f"Renseignez d'abord l'identifiant api-maree.fr de « {port['name']} ».")
    return level_estimate.estimate_ports(body.port_id, body.limit, tuple(body.exclude))


@router.post("/ports", status_code=201)
def admin_create_port(body: PortIn, admin: CurrentAdmin):
    _check_name_free(body.name)
    try:
        port_id = db.create_port(**body.model_dump())
    except sqlite3.IntegrityError:
        raise HTTPException(status.HTTP_409_CONFLICT, f"Le port « {body.name} » existe déjà")
    return _port_out(db.get_port(port_id), {})


@router.patch("/ports/{port_id}")
def admin_update_port(port_id: int, body: PortPatch, admin: CurrentAdmin):
    current = _get_port_or_404(port_id)
    fields = body.model_dump(exclude_unset=True)
    # seuls l'offset et le site api-maree.fr peuvent être effacés ; un null ailleurs est ignoré
    fields = {k: v for k, v in fields.items() if v is not None or k in ("offset_zh_m", "api_maree_site", "academy")}
    if "offset_zh_m" in fields and fields["offset_zh_m"] != current["offset_zh_m"]:
        fields["offset_estimated"] = False       # saisi à la main : n'est plus une estimation
    if "name" in fields:
        fields["name"] = fields["name"].strip()
        _check_name_free(fields["name"], except_id=port_id)
    try:
        db.update_port(port_id, **fields)
    except sqlite3.IntegrityError:
        raise HTTPException(status.HTTP_409_CONFLICT, f"Le port « {fields.get('name')} » existe déjà")
    return _port_out(db.get_port(port_id), db.years_by_port(port_id), db.models_by_port_year(),
                     db.calibrations_by_port(), db.short_term_windows())


@router.delete("/ports/{port_id}/calibration", status_code=204)
def admin_delete_calibration(port_id: int, admin: CurrentAdmin):
    """Abandon du recalage : les prochains calculs du port utiliseront FES brut."""
    _get_port_or_404(port_id)
    db.delete_calibration(port_id)


@router.delete("/ports/{port_id}", status_code=204)
def admin_delete_port(port_id: int, admin: CurrentAdmin):
    _get_port_or_404(port_id)
    db.delete_port(port_id)


# ---------------------------------------------------------------------------
# Tâches
# ---------------------------------------------------------------------------

class JobIn(BaseModel):
    kind: Literal["precompute", "calibrate", "short_term", "fetch_models", "school_holidays", "currents_atlas"]
    params: dict = {}


class AnnualIn(BaseModel):
    year: int = Field(ge=1990, le=2100)


def _job_out(row: sqlite3.Row, port_names: dict[int, str]) -> dict:
    params = json.loads(row["params_json"] or "{}")
    started = row["started_at"]
    end = row["finished_at"] or (datetime.now(timezone.utc).isoformat() if row["status"] == "running" else None)
    duration = None
    if started and end:
        duration = int((datetime.fromisoformat(end) - datetime.fromisoformat(started)).total_seconds())
    out = {
        "id": row["id"],
        "kind": row["kind"],
        "params": params,
        "label": jobs.job_label(row["kind"], params, port_names),
        "status": row["status"],
        "cancel_requested": bool(row["cancel_requested"]),
        "created_by": row["created_by"],
        "created_at": row["created_at"],
        "started_at": started,
        "finished_at": row["finished_at"],
        "duration_s": duration,
        "exit_code": row["exit_code"],
        "log_size": row["log_size"],
    }
    if "log" in row.keys():
        out["log"] = row["log"]
    return out


def _port_names() -> dict[int, str]:
    return {p["id"]: p["name"] for p in db.list_ports()}


@router.get("/jobs")
def admin_list_jobs(admin: CurrentAdmin, limit: int = db.JOBS_PAGE,
                    status: Literal["queued", "running", "succeeded", "failed", "cancelled"] | None = None):
    names = _port_names()
    blocked = tide_reference.blocked_until()
    out = [_job_out(j, names) for j in db.list_jobs(max(1, min(limit, db.JOBS_KEPT)), status)]
    for j in out:          # tâches api-maree.fr en attente pendant que le quota est atteint
        if blocked and j["status"] == "queued" and j["kind"] in jobs.API_MAREE_KINDS:
            j["waiting_quota_until"] = blocked.isoformat()
    return out


@router.get("/jobs/{job_id}")
def admin_get_job(job_id: int, admin: CurrentAdmin):
    row = db.get_job(job_id, with_log=True)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Tâche inconnue")
    return _job_out(row, _port_names())


def _check_precompute_port(params: dict) -> None:
    try:
        port_id = int(params.get("port_id"))
    except (TypeError, ValueError):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "port_id manquant")
    port = _get_port_or_404(port_id)
    if port["offset_zh_m"] is None:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            f"Renseignez d'abord le niveau moyen au-dessus du zéro des cartes pour « {port['name']} ».",
        )


def _check_calibrate_port(params: dict) -> None:
    try:
        port_id = int(params.get("port_id"))
    except (TypeError, ValueError):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "port_id manquant")
    port = _get_port_or_404(port_id)
    if not port["api_maree_site"]:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            f"Renseignez d'abord l'identifiant api-maree.fr de « {port['name']} ».",
        )
    if not tide_reference.configured():
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Clé api-maree.fr absente : renseigner API_MAREE_KEY dans .env.")


@router.post("/jobs", status_code=201)
def admin_create_job(body: JobIn, admin: CurrentAdmin):
    if body.kind == "precompute":
        _check_precompute_port(body.params)
    elif body.kind in ("calibrate", "short_term"):
        _check_calibrate_port(body.params)
    try:
        job_id = jobs.enqueue(body.kind, body.params, admin["username"])
    except (ValueError, KeyError, TypeError) as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, f"Paramètres invalides : {exc}")
    if job_id is None:
        raise HTTPException(status.HTTP_409_CONFLICT, "Une tâche identique est déjà en attente ou en cours")
    return _job_out(db.get_job(job_id), _port_names())


@router.post("/jobs/annual", status_code=201)
def admin_enqueue_annual(body: AnnualIn, admin: CurrentAdmin):
    """Une tâche de précalcul par port « précalcul annuel » ayant un offset."""
    ids = jobs.enqueue_annual(body.year, admin["username"])
    return {"created": ids}


@router.post("/jobs/{job_id}/cancel")
def admin_cancel_job(job_id: int, admin: CurrentAdmin):
    row = db.get_job(job_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Tâche inconnue")
    if row["status"] not in ("queued", "running"):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Cette tâche est déjà terminée")
    db.request_job_cancel(job_id, jobs.now_iso())
    return _job_out(db.get_job(job_id), _port_names())
