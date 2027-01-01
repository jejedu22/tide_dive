"""
Migrations de schéma versionnées (`PRAGMA user_version`).

Historique : jusqu'ici le schéma évoluait par des `ALTER TABLE` conditionnels exécutés à chaque
démarrage (`_migrate*`, dans db_schema.py). Ils restent en place, inchangés : ils amènent n'importe quelle base
ancienne à la VERSION 1 (« référence »). Toute évolution NOUVELLE du schéma s'ajoute ici.

Ajouter une migration
---------------------
1. écrire une fonction `def _m002_description(conn): ...` (SQL via `conn.execute`) ;
2. l'ajouter à MIGRATIONS avec le numéro suivant : `Migration(2, "description", _m002_description)` ;
3. mettre à jour SCHEMA dans db_schema.py pour qu'une base NEUVE ait déjà le résultat
   (une base neuve est marquée à la dernière version sans rejouer les migrations) ;
4. écrire la migration de façon IDEMPOTENTE (tester l'existence d'une colonne avant de l'ajouter) :
   si l'API, le worker et le planificateur démarrent ensemble sur une base vierge, l'un d'eux peut
   la rejouer sur un schéma déjà à jour ;
5. écrire le test dans tests/test_migrations.py.

Garanties
---------
- chaque migration s'exécute dans UNE transaction (`BEGIN IMMEDIATE`) avec la version : tout ou rien ;
- l'API, le worker et le planificateur démarrent en même temps : le verrou d'écriture les sérialise
  et la version est relue sous verrou, une migration n'est jamais appliquée deux fois ;
- avant la première migration en attente, une sauvegarde est faite dans data/backups/avant-migration/
  (si elle échoue, la migration n'a pas lieu) ;
- clés étrangères suspendues pendant la migration (reconstruction de table, procédure SQLite) puis
  vérifiées avant validation ;
- une base plus récente que le code (retour en arrière) n'est PAS modifiée : simple avertissement.

    python -m app.migrations status
    python -m app.migrations run [--no-backup]   # appliquer les migrations (une seule fois, hors démarrage)
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sqlite3
import sys
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from dataclasses import dataclass
from typing import Callable

from . import db

BASELINE = 1
PRE_MIGRATION_BACKUPS_KEPT = 5


@dataclass(frozen=True)
class Migration:
    version: int
    description: str
    apply: Callable[[sqlite3.Connection], None]


def _columns(conn: sqlite3.Connection, table: str) -> set[str]:
    return {r["name"] for r in conn.execute(f"PRAGMA table_info({table})")}


def _m002_multi_structures(conn: sqlite3.Connection) -> None:
    """Un compte peut appartenir à plusieurs structures : rôle, profils et structure active par session.

    - memberships : une ligne par (compte, structure) reprise de users.structure_id / structure_role ;
    - user_profiles : un profil devient propre à une structure (clé user_id, structure_id, profile) ;
    - sessions.structure_id : structure active de chaque session.
    memberships et structure_invitations existent déjà (db.SCHEMA les crée sur toute base)."""
    if "structure_id" not in _columns(conn, "sessions"):
        conn.execute("ALTER TABLE sessions ADD COLUMN structure_id INTEGER REFERENCES structures(id) ON DELETE SET NULL")
    conn.execute(
        "INSERT OR IGNORE INTO memberships (user_id, structure_id, role, created_at) "
        "SELECT id, structure_id, COALESCE(structure_role, 'viewer'), created_at FROM users WHERE structure_id IS NOT NULL"
    )
    if "structure_id" not in _columns(conn, "user_profiles"):
        conn.execute(
            """CREATE TABLE user_profiles_new (
                   user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                   structure_id INTEGER NOT NULL REFERENCES structures(id) ON DELETE CASCADE,
                   profile TEXT NOT NULL,
                   PRIMARY KEY (user_id, structure_id, profile)
               )"""
        )
        # les profils existants valaient pour l'unique structure du compte
        conn.execute(
            "INSERT INTO user_profiles_new (user_id, structure_id, profile) "
            "SELECT up.user_id, u.structure_id, up.profile FROM user_profiles up "
            "JOIN users u ON u.id = up.user_id WHERE u.structure_id IS NOT NULL"
        )
        conn.execute("DROP TABLE user_profiles")
        conn.execute("ALTER TABLE user_profiles_new RENAME TO user_profiles")


def _m003_registration_limits(conn: sqlite3.Connection) -> None:
    """Nombre de places par créneau et valeur par défaut par structure (NULL : illimité, comme avant)."""
    check = "CHECK ({col} IS NULL OR {col} BETWEEN 1 AND 500)"
    if "max_registrations" not in _columns(conn, "slot_selections"):
        conn.execute("ALTER TABLE slot_selections ADD COLUMN max_registrations INTEGER "
                     + check.format(col="max_registrations"))
    if "default_max_registrations" not in _columns(conn, "structures"):
        conn.execute("ALTER TABLE structures ADD COLUMN default_max_registrations INTEGER "
                     + check.format(col="default_max_registrations"))


def _m004_several_picks_per_tide(conn: sqlite3.Connection) -> None:
    """Plusieurs créneaux choisis sur la même étale : retire UNIQUE (structure_id, port_id, ts_utc).
    SQLite ne sait pas supprimer une contrainte : nouvelle table (db.SLOT_SELECTIONS_COLUMNS), copie avec les
    mêmes identifiants, renommage. Les inscriptions pointent vers la table par son nom et l'identifiant : elles
    suivent sans être touchées. Clés étrangères suspendues par le lanceur, vérifiées avant validation."""
    unique = [r for r in conn.execute("PRAGMA index_list(slot_selections)") if r["origin"] == "u"]
    if not unique:
        return   # base neuve, ou déjà reconstruite
    from .db_schema import SLOT_SELECTIONS_COLUMNS
    cols = ", ".join(sorted(_columns(conn, "slot_selections")))
    conn.execute("CREATE TABLE slot_selections_new " + SLOT_SELECTIONS_COLUMNS)
    conn.execute(f"INSERT INTO slot_selections_new ({cols}) SELECT {cols} FROM slot_selections")
    conn.execute("DROP TABLE slot_selections")
    conn.execute("ALTER TABLE slot_selections_new RENAME TO slot_selections")
    # les index partent avec l'ancienne table
    conn.execute("CREATE INDEX IF NOT EXISTS idx_selections_structure ON slot_selections(structure_id, local_date)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_selections_tide ON slot_selections(port_id, ts_utc)")


def _m005_tide_sources(conn: sqlite3.Connection) -> None:
    """Séries de marée par source (fes / cal / api) et réglages des structures (use_api_maree, use_calibration).

    Jusqu'ici, une seule série par port : le calcul FES, corrigé si le port est recalé, remplacé sur le mois
    glissant par api-maree.fr. Elle est reprise telle quelle : « cal » pour un port recalé, « fes » sinon, et
    « api » sur la dernière fenêtre du mois glissant. Le calcul brut d'un port recalé, et le calcul sur cette
    fenêtre, n'existent pas encore : les années à venir concernées sont remises en file de précalcul. D'ici
    là, la lecture prend une autre source en dernier recours (pas de trou)."""
    from .db_schema import TIDE_EXTREMA_COLUMNS, TIDE_HEIGHTS_COLUMNS
    from .db_tides import _subtract, cover, uncover

    for col in ("use_api_maree", "use_calibration"):
        if col not in _columns(conn, "structures"):
            conn.execute(f"ALTER TABLE structures ADD COLUMN {col} INTEGER NOT NULL DEFAULT 1")
    if "source" in _columns(conn, "tide_extrema"):
        return   # base neuve, ou déjà migrée

    calibrated = {r["port_id"] for r in conn.execute("SELECT port_id FROM tide_calibration")}
    windows = {r["port_id"]: (r["window_start"], r["window_end"])
               for r in conn.execute("SELECT port_id, window_start, window_end FROM short_term_windows")}
    years = {}
    for r in conn.execute("SELECT DISTINCT port_id, CAST(substr(ts_utc, 1, 4) AS INTEGER) AS y FROM tide_extrema"):
        years.setdefault(r["port_id"], []).append(r["y"])

    for table, columns, cols in (("tide_extrema", TIDE_EXTREMA_COLUMNS, "port_id, ts_utc, kind, height_m, coefficient"),
                                 ("tide_heights", TIDE_HEIGHTS_COLUMNS, "port_id, ts_utc, height_m")):
        conn.execute(f"CREATE TABLE {table}_new {columns}")
        conn.execute(
            f"INSERT INTO {table}_new (source, {cols}) "
            f"SELECT CASE WHEN port_id IN (SELECT port_id FROM tide_calibration) THEN 'cal' ELSE 'fes' END, {cols} "
            f"FROM {table}"
        )
        for port_id, (start, end) in windows.items():
            conn.execute(f"UPDATE {table}_new SET source = 'api' WHERE port_id = ? AND ts_utc >= ? AND ts_utc < ?",
                         (port_id, start, end))
        conn.execute(f"DROP TABLE {table}")
        conn.execute(f"ALTER TABLE {table}_new RENAME TO {table}")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_extrema_port_date ON tide_extrema(port_id, ts_utc)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_heights_port_date ON tide_heights(port_id, ts_utc)")

    for port_id, port_years in years.items():
        base = "cal" if port_id in calibrated else "fes"
        for y in port_years:
            cover(conn, port_id, base, f"{y:04d}-01-01", f"{y + 1:04d}-01-01")
        if port_id in windows:
            start, end = windows[port_id]
            uncover(conn, port_id, base, start, end)
            cover(conn, port_id, "api", start, end)

    # Années à venir à recalculer : calcul brut d'un port recalé, calcul FES sur la fenêtre api-maree.fr
    this_year = datetime.now(timezone.utc).year
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    for r in conn.execute("SELECT port_id, year, model FROM computed_years WHERE year >= ? ORDER BY port_id, year",
                          (this_year,)).fetchall():
        port_id, year = r["port_id"], r["year"]
        in_window = port_id in windows and _subtract(
            [(f"{year:04d}-01-01T00:00:00+00:00", f"{year + 1:04d}-01-01T00:00:00+00:00")], *windows[port_id]
        ) != [(f"{year:04d}-01-01T00:00:00+00:00", f"{year + 1:04d}-01-01T00:00:00+00:00")]
        if port_id not in calibrated and not in_window:
            continue
        params = json.dumps({"model": r["model"], "port_id": port_id, "year": year}, sort_keys=True)
        if not conn.execute("SELECT 1 FROM jobs WHERE kind = 'precompute' AND params_json = ? "
                            "AND status IN ('queued', 'running')", (params,)).fetchone():
            conn.execute("INSERT INTO jobs (kind, params_json, created_by, created_at) VALUES ('precompute', ?, ?, ?)",
                         (params, "mise à jour (sources de marée)", now))


WINDOW_COLUMNS = {
    "threshold_id": "INTEGER REFERENCES water_thresholds(id) ON DELETE SET NULL",
    "threshold_label": "TEXT",
    "threshold_height": "REAL",
    "threshold_direction": "TEXT CHECK (threshold_direction IS NULL OR threshold_direction IN ('above', 'below'))",
    "window_start_utc": "TEXT",
    "window_end_utc": "TEXT",
    "window_start_time": "TEXT",
    "window_end_date": "TEXT",
    "window_end_time": "TEXT",
}


def _m006_water_heights(conn: sqlite3.Connection) -> None:
    """Recherche par hauteur d'eau : mode de recherche des structures, créneaux de hauteur d'eau.
    water_thresholds existe déjà (db.SCHEMA la crée sur toute base). Les colonnes ajoutées sont vides : les
    créneaux existants restent des étales ou des créneaux personnalisés."""
    if "search_modes" not in _columns(conn, "structures"):
        conn.execute("ALTER TABLE structures ADD COLUMN search_modes TEXT NOT NULL DEFAULT 'tides' "
                     "CHECK (search_modes IN ('tides', 'heights', 'both'))")
    existing = _columns(conn, "slot_selections")
    for col, ddl in WINDOW_COLUMNS.items():
        if col not in existing:
            conn.execute(f"ALTER TABLE slot_selections ADD COLUMN {col} {ddl}")


def _m007_preview(conn: sqlite3.Connection) -> None:
    """Aperçu d'un super administrateur : rôle et profils simulés, par session."""
    existing = _columns(conn, "sessions")
    if "preview_role" not in existing:
        conn.execute("ALTER TABLE sessions ADD COLUMN preview_role TEXT "
                     "CHECK (preview_role IN ('manager', 'viewer', 'none'))")
    if "preview_profiles" not in existing:
        conn.execute("ALTER TABLE sessions ADD COLUMN preview_profiles TEXT")


def _m008_dive_sites_by_structure(conn: sqlite3.Connection) -> None:
    """Sites de plongée rattachés à une structure (et non plus à un port). Chaque site existant va aux structures
    dont son port est le port par défaut (copié, avec son courant, s'il y en a plusieurs) ; sans structure, il est
    supprimé. Reconstruction des deux tables (db.DIVE_SITES_COLUMNS, db.SITE_CURRENTS_COLUMNS)."""
    from .db_schema import DIVE_SITES_COLUMNS, SITE_CURRENTS_COLUMNS
    if "port_id" not in _columns(conn, "dive_sites"):
        return
    conn.execute("ALTER TABLE site_currents RENAME TO site_currents_old")
    conn.execute("ALTER TABLE dive_sites RENAME TO dive_sites_old")
    conn.execute("CREATE TABLE dive_sites " + DIVE_SITES_COLUMNS)
    conn.execute("CREATE TABLE site_currents " + SITE_CURRENTS_COLUMNS)
    copied = ("name, lat, lon, notes, created_at, current_atlas, current_ref_port_id, current_ref_kind, "
              "current_status, current_lat, current_lon, current_imported_at")
    for site in conn.execute("SELECT * FROM dive_sites_old").fetchall():
        for (structure_id,) in conn.execute("SELECT id FROM structures WHERE default_port_id = ?",
                                            (site["port_id"],)).fetchall():
            new_id = conn.execute(
                f"INSERT INTO dive_sites (structure_id, {copied}) SELECT ?, {copied} FROM dive_sites_old WHERE id = ?",
                (structure_id, site["id"])).lastrowid
            conn.execute("INSERT INTO site_currents (site_id, offset_min, u45, v45, u95, v95) "
                         "SELECT ?, offset_min, u45, v45, u95, v95 FROM site_currents_old WHERE site_id = ?",
                         (new_id, site["id"]))
    conn.execute("DROP TABLE site_currents_old")
    conn.execute("DROP TABLE dive_sites_old")


DIVER_COLUMNS = {
    "diver_level": "TEXT", "instructor_level": "TEXT", "qualifications": "TEXT", "licence_number": "TEXT",
    "licence_url": "TEXT", "caci_date": "TEXT", "caci_validated_at": "TEXT", "caci_validated_by": "TEXT",
}


def _m009_diver_profile(conn: sqlite3.Connection) -> None:
    """Fiche plongeur des comptes (niveaux, licence, CACI) et vérification du CACI par structure (désactivée)."""
    existing = _columns(conn, "users")
    for col, ddl in DIVER_COLUMNS.items():
        if col not in existing:
            conn.execute(f"ALTER TABLE users ADD COLUMN {col} {ddl}")
    existing = _columns(conn, "structures")
    if "caci_check" not in existing:
        conn.execute("ALTER TABLE structures ADD COLUMN caci_check INTEGER NOT NULL DEFAULT 0")
    if "caci_validity_months" not in existing:
        conn.execute("ALTER TABLE structures ADD COLUMN caci_validity_months INTEGER NOT NULL DEFAULT 12 "
                     "CHECK (caci_validity_months BETWEEN 1 AND 60)")


def _m010_audit_log(conn: sqlite3.Connection) -> None:
    """Journal d'activité (table créée par db.SCHEMA sur toute base) : rien à convertir."""
    conn.execute("CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, "
                 "actor_id INTEGER, actor_name TEXT, structure_id INTEGER, method TEXT NOT NULL, route TEXT NOT NULL, "
                 "action TEXT NOT NULL, target TEXT, status INTEGER NOT NULL)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_audit_structure ON audit_log(structure_id, id)")


ACCOUNT_SECURITY_COLUMNS = {
    "totp_secret": "TEXT", "totp_enabled_at": "TEXT", "totp_recovery": "TEXT", "totp_last_step": "INTEGER",
    "suspended_at": "TEXT", "suspended_reason": "TEXT",
}


def _m011_account_security(conn: sqlite3.Connection) -> None:
    """Double authentification (TOTP) et suspension des comptes ; table login_challenges (db.SCHEMA)."""
    existing = _columns(conn, "users")
    for col, ddl in ACCOUNT_SECURITY_COLUMNS.items():
        if col not in existing:
            conn.execute(f"ALTER TABLE users ADD COLUMN {col} {ddl}")
    conn.execute("CREATE TABLE IF NOT EXISTS login_challenges (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL "
                 "REFERENCES users(id) ON DELETE CASCADE, expires_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)")


def _m012_structure_features(conn: sqlite3.Connection) -> None:
    """Fonctions activables et archivage des structures ; bandeaux d'annonce (table créée par db.SCHEMA)."""
    existing = _columns(conn, "structures")
    if "disabled_features" not in existing:
        conn.execute("ALTER TABLE structures ADD COLUMN disabled_features TEXT NOT NULL DEFAULT ''")
    if "archived_at" not in existing:
        conn.execute("ALTER TABLE structures ADD COLUMN archived_at TEXT")
    conn.execute("CREATE TABLE IF NOT EXISTS announcements (id INTEGER PRIMARY KEY AUTOINCREMENT, message TEXT NOT NULL, "
                 "level TEXT NOT NULL DEFAULT 'info' CHECK (level IN ('info', 'warning')), starts_at TEXT NOT NULL, "
                 "ends_at TEXT NOT NULL, structure_ids TEXT, created_by_name TEXT, created_at TEXT NOT NULL)")


def _m013_mail_log(conn: sqlite3.Connection) -> None:
    """Suivi des e-mails de service (table créée par db.SCHEMA sur toute base) : rien à convertir."""
    conn.execute("CREATE TABLE IF NOT EXISTS mail_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, "
                 "recipient TEXT NOT NULL, subject TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('sent', 'failed')), "
                 "error TEXT)")

def _m014_attendance(conn: sqlite3.Connection) -> None:
    """Feuille de présence : présent, absent ou excusé, pour chaque inscription (vide : pas encore pointé)."""
    existing = _columns(conn, "slot_registrations")
    for col, ddl in ATTENDANCE_COLUMNS.items():
        if col not in existing:
            conn.execute(f"ALTER TABLE slot_registrations ADD COLUMN {col} {ddl}")


ATTENDANCE_COLUMNS = {
    "attendance": "TEXT CHECK (attendance IN ('present', 'absent', 'excused'))",
    "attendance_at": "TEXT",
}


REMINDER_COLUMNS = {
    # rappel aux inscrits N jours avant le créneau (1 : la veille) ; NULL : pas de rappel
    "remind_slot_days": "INTEGER CHECK (remind_slot_days BETWEEN 1 AND 14)",
    # alerte aux administrateurs, N jours avant, pour un créneau peu rempli ; NULL : pas d'alerte
    "alert_low_fill_days": "INTEGER CHECK (alert_low_fill_days BETWEEN 1 AND 30)",
    # rappel au membre dont le certificat médical expire dans N jours ; NULL : pas de rappel
    "remind_caci_days": "INTEGER CHECK (remind_caci_days BETWEEN 1 AND 90)",
    # alerte aux administrateurs quand un membre se désinscrit moins de N jours avant ; NULL : pas d'alerte
    "alert_late_unregister_days": "INTEGER CHECK (alert_late_unregister_days BETWEEN 1 AND 14)",
}

REMINDERS_SENT_TABLE = """
CREATE TABLE IF NOT EXISTS reminders_sent (
    kind TEXT NOT NULL,          -- slot, low_fill, caci
    ref TEXT NOT NULL,           -- créneau (id) ou date du CACI
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    sent_at TEXT NOT NULL,
    PRIMARY KEY (kind, ref, user_id)
)"""


def _m015_reminders(conn: sqlite3.Connection) -> None:
    """Rappels et alertes par e-mail, réglés par structure (tous désactivés), et rappels déjà envoyés."""
    existing = _columns(conn, "structures")
    for col, ddl in REMINDER_COLUMNS.items():
        if col not in existing:
            conn.execute(f"ALTER TABLE structures ADD COLUMN {col} {ddl}")
    conn.execute(REMINDERS_SENT_TABLE)


STRUCTURE_PROFILE_COLUMNS = {
    "contact_email": "TEXT", "contact_phone": "TEXT", "website": "TEXT", "address": "TEXT",
    # lien d'adhésion public (/rejoindre.html#<jeton>) ; NULL : désactivé
    "join_token": "TEXT",
}

STRUCTURE_PROFILE_TABLES = (
    """CREATE TABLE IF NOT EXISTS structure_logos (
        structure_id INTEGER PRIMARY KEY REFERENCES structures(id) ON DELETE CASCADE,
        content_type TEXT NOT NULL,
        data BLOB NOT NULL,
        updated_at TEXT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS join_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        structure_id INTEGER NOT NULL REFERENCES structures(id) ON DELETE CASCADE,
        first_name TEXT NOT NULL,
        last_name TEXT NOT NULL,
        email TEXT NOT NULL,
        phone TEXT,
        message TEXT,
        status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'done', 'rejected')),
        created_at TEXT NOT NULL,
        handled_at TEXT,
        handled_by TEXT
    )""",
    "CREATE INDEX IF NOT EXISTS idx_join_requests_structure ON join_requests(structure_id, status)",
)


def _m016_structure_profile(conn: sqlite3.Connection) -> None:
    """Fiche de la structure (contact, site, adresse, logo), lien d'adhésion et demandes d'adhésion."""
    existing = _columns(conn, "structures")
    for col, ddl in STRUCTURE_PROFILE_COLUMNS.items():
        if col not in existing:
            conn.execute(f"ALTER TABLE structures ADD COLUMN {col} {ddl}")
    for sql in STRUCTURE_PROFILE_TABLES:
        conn.execute(sql)


MAIL_PREFERENCE_COLUMNS = {
    # e-mails au membre : rappels (créneau, certificat médical) ; changements de ses créneaux (annulation,
    # modification, nouvelle heure de rendez-vous). 1 : reçus (défaut)
    "mail_reminders": "INTEGER NOT NULL DEFAULT 1",
    "mail_changes": "INTEGER NOT NULL DEFAULT 1",
}


def _m017_mail_preferences(conn: sqlite3.Connection) -> None:
    """Préférences d'e-mails des comptes et récapitulatif des nouveaux créneaux, par structure (désactivé)."""
    existing = _columns(conn, "users")
    for col, ddl in MAIL_PREFERENCE_COLUMNS.items():
        if col not in existing:
            conn.execute(f"ALTER TABLE users ADD COLUMN {col} {ddl}")
    if "digest_types" not in _columns(conn, "memberships"):
        conn.execute("ALTER TABLE memberships ADD COLUMN digest_types TEXT")


def _m018_min_level(conn: sqlite3.Connection) -> None:
    """Niveau de plongeur minimal d'un type de créneau, et d'un créneau (sinon celui de son type)."""
    for table in ("slot_types", "slot_selections"):
        if "min_level" not in _columns(conn, table):
            conn.execute(f"ALTER TABLE {table} ADD COLUMN min_level TEXT")


REGISTRATION_NOTE_COLUMNS = {
    "comment": "TEXT",
    "carpool": "TEXT CHECK (carpool IS NULL OR carpool IN ('offer', 'need'))",
    "carpool_seats": "INTEGER CHECK (carpool_seats IS NULL OR carpool_seats BETWEEN 1 AND 8)",
}


def _m019_registration_notes(conn: sqlite3.Connection) -> None:
    """Commentaire et covoiturage (places proposées, place cherchée) de chaque inscription."""
    existing = _columns(conn, "slot_registrations")
    for col, ddl in REGISTRATION_NOTE_COLUMNS.items():
        if col not in existing:
            conn.execute(f"ALTER TABLE slot_registrations ADD COLUMN {col} {ddl}")


PUSH_TABLE = """
CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,           -- adresse du service push du navigateur (une par appareil)
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    p256dh TEXT NOT NULL,                -- clés de chiffrement de l'appareil (base64url)
    auth TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT
)"""


def _m020_push(conn: sqlite3.Connection) -> None:
    """Abonnements aux notifications push (un par appareil)."""
    conn.execute(PUSH_TABLE)
    conn.execute("CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id)")


WEATHER_TABLE = """
CREATE TABLE IF NOT EXISTS weather_cache (
    port_id INTEGER PRIMARY KEY REFERENCES ports(id) ON DELETE CASCADE,
    fetched_at TEXT NOT NULL,
    data TEXT NOT NULL                   -- JSON : prévisions horaires (UTC) de vent et de houle
)"""


def _m021_weather(conn: sqlite3.Connection) -> None:
    """Cache des prévisions de météo marine par port (weather.py)."""
    conn.execute(WEATHER_TABLE)


def _m022_shallow_water_constituents(conn: sqlite3.Connection) -> None:
    """Calcul FES avec les ondes de petits fonds (M4, MS4, MN4) : les années à venir sont à recalculer.

    Un recalage établi sans ces ondes les corrigeait lui-même : il n'est plus appliqué (colonne constituents
    NULL, voir calibration.applies_to_current). Les ports dotés d'un site api-maree.fr sont remis en file de
    recalage, qui relance leurs précalculs ; les autres, en file de précalcul. Sans clé api-maree.fr, le
    recalage échoue et le port garde ses horaires actuels (calcul et recalage d'avant, cohérents entre eux)."""
    if "constituents" in _columns(conn, "tide_calibration"):
        return
    conn.execute("ALTER TABLE tide_calibration ADD COLUMN constituents TEXT")
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    by = "mise à jour (ondes de petits fonds)"

    def enqueue(kind: str, params: dict) -> None:
        params_json = json.dumps(params, sort_keys=True)
        if not conn.execute("SELECT 1 FROM jobs WHERE kind = ? AND params_json = ? AND status IN ('queued', 'running')",
                            (kind, params_json)).fetchone():
            conn.execute("INSERT INTO jobs (kind, params_json, created_by, created_at) VALUES (?, ?, ?, ?)",
                         (kind, params_json, by, now))

    recalibrated = set()
    for r in conn.execute("SELECT c.port_id, c.model FROM tide_calibration c JOIN ports p ON p.id = c.port_id "
                          "WHERE p.api_maree_site IS NOT NULL AND p.api_maree_site != '' ORDER BY c.port_id").fetchall():
        enqueue("calibrate", {"model": r["model"], "port_id": r["port_id"]})
        recalibrated.add(r["port_id"])
    this_year = datetime.now(timezone.utc).year
    for r in conn.execute("SELECT port_id, year, model FROM computed_years WHERE year >= ? ORDER BY port_id, year",
                          (this_year,)).fetchall():
        if r["port_id"] not in recalibrated:
            enqueue("precompute", {"model": r["model"], "port_id": r["port_id"], "year": r["year"]})


API_TOKENS_TABLE = """
CREATE TABLE IF NOT EXISTS api_tokens (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    structure_id INTEGER REFERENCES structures(id) ON DELETE CASCADE,   -- structure où le jeton agit
    name TEXT NOT NULL,                  -- nom donné par le membre (outil qui s'en sert)
    token_hash TEXT NOT NULL UNIQUE,     -- SHA-256 du jeton : le jeton lui-même n'est montré qu'une fois
    prefix TEXT NOT NULL,                -- début du jeton, pour le reconnaître dans la liste
    scope TEXT NOT NULL CHECK (scope IN ('read', 'write')),
    created_at TEXT NOT NULL,
    expires_at TEXT,                     -- NULL : sans expiration
    last_used_at TEXT
)"""


def _m023_api_tokens(conn: sqlite3.Connection) -> None:
    """Jetons d'API des comptes (api_tokens.py) : accès des outils tiers, en lecture ou en écriture."""
    conn.execute(API_TOKENS_TABLE)
    conn.execute("CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id)")


def _m024_offset_estimated(conn: sqlite3.Connection) -> None:
    """Ports : indique que le niveau moyen a été estimé depuis api-maree.fr (level_estimate.py) et non saisi."""
    if "offset_estimated" not in {r["name"] for r in conn.execute("PRAGMA table_info(ports)")}:
        conn.execute("ALTER TABLE ports ADD COLUMN offset_estimated INTEGER NOT NULL DEFAULT 0")


def _m025_super_mode(conn: sqlite3.Connection) -> None:
    """Mode super administrateur par session : désactivé à la connexion, le compte agit comme un simple membre."""
    if "super_mode" not in _columns(conn, "sessions"):
        conn.execute("ALTER TABLE sessions ADD COLUMN super_mode INTEGER NOT NULL DEFAULT 0")


DEFAULT_CANCELLATION_REASONS = ("Météo défavorable", "Mer trop agitée", "Pas assez d'inscrits",
                                "Bateau ou matériel indisponible", "Encadrement indisponible", "Autre")


def _m026_cancellations(conn: sqlite3.Connection) -> None:
    """Créneaux annulés (cancellations.py) : motifs par structure (ceux d'usage au départ) et colonnes d'annulation."""
    conn.execute("""CREATE TABLE IF NOT EXISTS cancellation_reasons (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        structure_id INTEGER NOT NULL REFERENCES structures(id) ON DELETE CASCADE,
        label TEXT NOT NULL COLLATE NOCASE,
        position INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1,
        UNIQUE (structure_id, label)
    )""")
    existing = _columns(conn, "slot_selections")
    for col, ddl in (("cancelled_at", "TEXT"),
                     ("cancelled_by", "INTEGER REFERENCES users(id) ON DELETE SET NULL"),
                     ("cancel_reason_id", "INTEGER REFERENCES cancellation_reasons(id) ON DELETE SET NULL"),
                     ("cancel_reason", "TEXT"), ("cancel_note", "TEXT")):
        if col not in existing:
            conn.execute(f"ALTER TABLE slot_selections ADD COLUMN {col} {ddl}")
    for st in conn.execute("SELECT id FROM structures").fetchall():
        if not conn.execute("SELECT 1 FROM cancellation_reasons WHERE structure_id = ?", (st["id"],)).fetchone():
            conn.executemany("INSERT INTO cancellation_reasons (structure_id, label, position) VALUES (?, ?, ?)",
                             [(st["id"], label, i) for i, label in enumerate(DEFAULT_CANCELLATION_REASONS)])


def _m027_newsletter_attachments(conn: sqlite3.Connection) -> None:
    """Pièces jointes des newsletters (attachments.py)."""
    conn.execute("""CREATE TABLE IF NOT EXISTS newsletter_attachments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        newsletter_id INTEGER NOT NULL REFERENCES newsletters(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        data BLOB NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (newsletter_id, filename)
    )""")


def _m028_helloasso(conn: sqlite3.Connection) -> None:
    """HelloAsso : compte par structure, prix des types de créneaux, paiements (payments.py)."""
    conn.execute("""CREATE TABLE IF NOT EXISTS helloasso_settings (
        structure_id INTEGER PRIMARY KEY REFERENCES structures(id) ON DELETE CASCADE,
        org_slug TEXT NOT NULL,
        client_id_enc TEXT NOT NULL,
        client_secret_enc TEXT NOT NULL,
        client_id_hint TEXT NOT NULL,
        sandbox INTEGER NOT NULL DEFAULT 0,
        use_slots INTEGER NOT NULL DEFAULT 0,
        use_membership INTEGER NOT NULL DEFAULT 0,
        membership_amount_cents INTEGER,
        membership_season_start TEXT NOT NULL DEFAULT '09-01',
        membership_required INTEGER NOT NULL DEFAULT 0,
        notify_token TEXT NOT NULL UNIQUE,
        checked_at TEXT,
        check_ok INTEGER,
        check_message TEXT,
        updated_at TEXT NOT NULL,
        updated_by TEXT
    )""")
    conn.execute("""CREATE TABLE IF NOT EXISTS payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        structure_id INTEGER NOT NULL REFERENCES structures(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        kind TEXT NOT NULL CHECK (kind IN ('slot', 'membership')),
        selection_id INTEGER REFERENCES slot_selections(id) ON DELETE SET NULL,
        label TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'failed', 'refunded')),
        method TEXT NOT NULL DEFAULT 'helloasso' CHECK (method IN ('helloasso', 'manual')),
        checkout_intent_id TEXT,
        order_id TEXT,
        receipt_url TEXT,
        valid_from TEXT,
        valid_until TEXT,
        created_at TEXT NOT NULL,
        paid_at TEXT,
        recorded_by TEXT
    )""")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_payments_structure ON payments(structure_id, id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_payments_user ON payments(user_id, kind, status)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_payments_selection ON payments(selection_id, user_id)")
    existing = _columns(conn, "slot_types")
    if "price_cents" not in existing:
        conn.execute("ALTER TABLE slot_types ADD COLUMN price_cents INTEGER "
                     "CHECK (price_cents IS NULL OR price_cents BETWEEN 0 AND 100000)")
    if "free_for_instructors" not in existing:
        conn.execute("ALTER TABLE slot_types ADD COLUMN free_for_instructors INTEGER NOT NULL DEFAULT 0")


def _m029_license(conn: sqlite3.Connection) -> None:
    """Licence FFESSM payable avec la cotisation (payments.py)."""
    if "license_amount_cents" not in _columns(conn, "helloasso_settings"):
        conn.execute("ALTER TABLE helloasso_settings ADD COLUMN license_amount_cents INTEGER")
    if "license_cents" not in _columns(conn, "payments"):
        conn.execute("ALTER TABLE payments ADD COLUMN license_cents INTEGER NOT NULL DEFAULT 0")


def _m030_selection_site(conn: sqlite3.Connection) -> None:
    """Site de plongée (facultatif) d'un créneau choisi."""
    if "site_id" not in _columns(conn, "slot_selections"):
        conn.execute("ALTER TABLE slot_selections ADD COLUMN site_id INTEGER REFERENCES dive_sites(id) ON DELETE SET NULL")


def _m031_membership_discount(conn: sqlite3.Connection) -> None:
    """Réduction sur la cotisation d'un adhérent (payments.py)."""
    if "membership_discount_pct" not in _columns(conn, "memberships"):
        conn.execute("ALTER TABLE memberships ADD COLUMN membership_discount_pct INTEGER NOT NULL DEFAULT 0 "
                     "CHECK (membership_discount_pct BETWEEN 0 AND 100)")
    if "discount_pct" not in _columns(conn, "payments"):
        conn.execute("ALTER TABLE payments ADD COLUMN discount_pct INTEGER NOT NULL DEFAULT 0")


def _m032_identities(conn: sqlite3.Connection) -> None:
    """Connexion avec un compte Google : identités liées et étapes de connexion en cours (google_login.py)."""
    conn.execute("""CREATE TABLE IF NOT EXISTS user_identities (
        provider TEXT NOT NULL,
        subject TEXT NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        email TEXT,
        created_at TEXT NOT NULL,
        last_login_at TEXT,
        PRIMARY KEY (provider, subject),
        UNIQUE (provider, user_id)
    )""")
    conn.execute("""CREATE TABLE IF NOT EXISTS oauth_states (
        state_hash TEXT PRIMARY KEY,
        verifier TEXT NOT NULL,
        nonce TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('login', 'link')),
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL
    )""")


def _m033_guest_registrations(conn: sqlite3.Connection) -> None:
    """Inscription de personnes extérieures aux plongées, par le lien public de la structure (guests.py)."""
    if "guest_token" not in _columns(conn, "structures"):
        conn.execute("ALTER TABLE structures ADD COLUMN guest_token TEXT")
    conn.execute("""CREATE TABLE IF NOT EXISTS guest_registrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        selection_id INTEGER NOT NULL REFERENCES slot_selections(id) ON DELETE CASCADE,
        first_name TEXT NOT NULL,
        last_name TEXT NOT NULL,
        email TEXT NOT NULL,
        phone TEXT NOT NULL,
        created_at TEXT NOT NULL,
        cancel_token_hash TEXT UNIQUE,
        attendance TEXT CHECK (attendance IN ('present', 'absent', 'excused')),
        attendance_at TEXT,
        UNIQUE (selection_id, email)
    )""")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_guest_registrations_selection ON guest_registrations(selection_id)")


def _m034_structure_theme(conn: sqlite3.Connection) -> None:
    """Couleurs personnalisées des structures (theme.py)."""
    for col in ("theme_primary", "theme_accent"):
        if col not in _columns(conn, "structures"):
            conn.execute(f"ALTER TABLE structures ADD COLUMN {col} TEXT")


def _m035_guest_confirmation(conn: sqlite3.Connection) -> None:
    """Inscriptions extérieures confirmées par e-mail : les existantes sont tenues pour confirmées."""
    cols = _columns(conn, "guest_registrations")
    if "confirmed_at" not in cols:
        conn.execute("ALTER TABLE guest_registrations ADD COLUMN confirmed_at TEXT")
        conn.execute("UPDATE guest_registrations SET confirmed_at = created_at")
    if "confirm_token_hash" not in cols:
        conn.execute("ALTER TABLE guest_registrations ADD COLUMN confirm_token_hash TEXT")
        conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_guest_confirm ON guest_registrations(confirm_token_hash) "
                     "WHERE confirm_token_hash IS NOT NULL")


def _m036_duties(conn: sqlite3.Connection) -> None:
    """Pilotes et directeurs de plongée : rôles des membres, affectation sur les créneaux (duties.py)."""
    existing = _columns(conn, "memberships")
    for col in ("is_pilot", "is_dp", "can_combine"):
        if col not in existing:
            conn.execute(f"ALTER TABLE memberships ADD COLUMN {col} INTEGER NOT NULL DEFAULT 0")
    existing = _columns(conn, "slot_selections")
    for col in ("pilot_user_id", "dp_user_id"):
        if col not in existing:
            conn.execute(f"ALTER TABLE slot_selections ADD COLUMN {col} INTEGER REFERENCES users(id) ON DELETE SET NULL")


def _m037_structure_sites(conn: sqlite3.Connection) -> None:
    """Page vitrine publique des structures et ses photos (site.py)."""
    conn.execute("""CREATE TABLE IF NOT EXISTS structure_sites (
        structure_id INTEGER PRIMARY KEY REFERENCES structures(id) ON DELETE CASCADE,
        slug TEXT NOT NULL UNIQUE,
        draft_json TEXT NOT NULL,
        published_json TEXT,
        published_at TEXT,
        updated_at TEXT NOT NULL,
        updated_by TEXT
    )""")
    conn.execute("""CREATE TABLE IF NOT EXISTS site_images (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        structure_id INTEGER NOT NULL REFERENCES structures(id) ON DELETE CASCADE,
        key TEXT NOT NULL UNIQUE,
        content_type TEXT NOT NULL,
        data BLOB NOT NULL,
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL
    )""")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_site_images_structure ON site_images(structure_id)")


def _m038_site_domains(conn: sqlite3.Connection) -> None:
    """Noms de domaine des structures pointés sur leur page vitrine (site_domains.py)."""
    conn.execute("""CREATE TABLE IF NOT EXISTS site_domains (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        structure_id INTEGER NOT NULL REFERENCES structures(id) ON DELETE CASCADE,
        domain TEXT NOT NULL UNIQUE,
        verify_token TEXT NOT NULL,
        verified_at TEXT,
        checked_at TEXT,
        check_message TEXT,
        created_at TEXT NOT NULL
    )""")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_site_domains_structure ON site_domains(structure_id)")


# Migrations postérieures à la version 1, par numéro croissant.
def _m039_tides_file(conn: sqlite3.Connection) -> None:
    """Hauteurs, étales, couverture, soleil et années calculées passent dans le fichier des marées (rattaché sous le
    nom « tides », db_core.tides_path) : un précalcul n'y bloque plus les écritures de l'application. Copie puis
    suppression dans la base principale ; INSERT OR REPLACE : sans effet si une copie a déjà eu lieu. La base principale
    est compactée ensuite (run, VACUUM)."""
    from .db_core import TIDE_TABLES, TIDES_SCHEMA_NAME
    from .db_schema import TIDES_SCHEMA
    for statement in TIDES_SCHEMA.split(";"):          # executescript validerait la transaction en cours
        if statement.strip() and not all(line.strip().startswith("--") for line in statement.strip().splitlines()):
            conn.execute(statement)
    for table in TIDE_TABLES:
        if conn.execute("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ?", (table,)).fetchone() is None:
            continue
        old = {r["name"] for r in conn.execute(f"PRAGMA main.table_info({table})")}
        cols = ", ".join(r["name"] for r in conn.execute(f"PRAGMA {TIDES_SCHEMA_NAME}.table_info({table})")
                         if r["name"] in old)
        conn.execute(f"INSERT OR REPLACE INTO {TIDES_SCHEMA_NAME}.{table} ({cols}) SELECT {cols} FROM main.{table}")
        conn.execute(f"DROP TABLE main.{table}")


def _m040_academies(conn: sqlite3.Connection) -> None:
    """Académie des vacances par port (NULL : déduite de la position) et par structure (NULL : celle du port
    d'attache), zone (A, B, C) des périodes de vacances."""
    for table, column in (("ports", "academy"), ("structures", "school_academy"), ("school_holidays", "zone")):
        if column not in _columns(conn, table):
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} TEXT")


def _m041_api_quota(conn: sqlite3.Connection) -> None:
    """Dernière consultation d'un port (mois glissant quotidien des ports utilisés seulement) ; dernier
    téléchargement complet du mois glissant (les autres jours, seuls les jours nouveaux sont demandés)."""
    if "last_viewed_at" not in _columns(conn, "ports"):
        conn.execute("ALTER TABLE ports ADD COLUMN last_viewed_at TEXT")
    if "full_refreshed_at" not in _columns(conn, "short_term_windows"):
        conn.execute("ALTER TABLE short_term_windows ADD COLUMN full_refreshed_at TEXT")


def _m042_impersonation(conn: sqlite3.Connection) -> None:
    """Sessions : un administrateur se connecte en tant qu'un membre de sa structure."""
    existing = _columns(conn, "sessions")
    for column, decl in (("impersonated_user_id", "INTEGER REFERENCES users(id) ON DELETE SET NULL"),
                         ("impersonation_structure_id", "INTEGER REFERENCES structures(id) ON DELETE SET NULL"),
                         ("impersonation_expires_at", "TEXT")):
        if column not in existing:
            conn.execute(f"ALTER TABLE sessions ADD COLUMN {column} {decl}")


def _m043_site_clarity(conn: sqlite3.Connection) -> None:
    """Sites de plongée : clarté habituelle de l'eau et exposition à la houle ; cache de la houle par maille."""
    existing = _columns(conn, "dive_sites")
    if "clarity" not in existing:
        conn.execute("ALTER TABLE dive_sites ADD COLUMN clarity TEXT CHECK (clarity IN ('clear', 'medium', 'turbid'))")
    if "exposure" not in existing:
        conn.execute("ALTER TABLE dive_sites ADD COLUMN exposure TEXT")
    conn.execute("""CREATE TABLE IF NOT EXISTS sea_state_cache (
        cell TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('forecast', 'normal')),
        fetched_at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (cell, kind))""")


MIGRATIONS: list[Migration] = [
    Migration(2, "un compte peut appartenir à plusieurs structures", _m002_multi_structures),
    Migration(3, "nombre de places par créneau et file d'attente", _m003_registration_limits),
    Migration(4, "plusieurs créneaux choisis sur la même étale", _m004_several_picks_per_tide),
    Migration(5, "horaires de marée par source (calcul brut, corrigé, api-maree.fr)", _m005_tide_sources),
    Migration(6, "recherche par hauteur d'eau", _m006_water_heights),
    Migration(7, "aperçu des rôles par un super administrateur", _m007_preview),
    Migration(8, "sites de plongée rattachés aux structures", _m008_dive_sites_by_structure),
    Migration(9, "fiche plongeur (niveaux, licence, CACI) et vérification du CACI", _m009_diver_profile),
    Migration(10, "journal d'activité", _m010_audit_log),
    Migration(11, "double authentification et suspension des comptes", _m011_account_security),
    Migration(12, "fonctions activables, archivage des structures, bandeaux d'annonce", _m012_structure_features),
    Migration(13, "suivi des e-mails de service", _m013_mail_log),
    Migration(14, "feuille de présence des créneaux", _m014_attendance),
    Migration(15, "rappels et alertes par e-mail", _m015_reminders),
    Migration(16, "fiche de la structure, logo et demandes d'adhésion", _m016_structure_profile),
    Migration(17, "préférences d'e-mails et récapitulatif des nouveaux créneaux", _m017_mail_preferences),
    Migration(18, "niveau de plongeur minimal des types et des créneaux", _m018_min_level),
    Migration(19, "commentaire et covoiturage des inscriptions", _m019_registration_notes),
    Migration(20, "notifications push", _m020_push),
    Migration(21, "cache de la météo marine", _m021_weather),
    Migration(22, "calcul FES avec les ondes de petits fonds (M4, MS4, MN4)", _m022_shallow_water_constituents),
    Migration(23, "jetons d'API des comptes (outils tiers)", _m023_api_tokens),
    Migration(24, "ports : niveau moyen estimé depuis api-maree.fr", _m024_offset_estimated),
    Migration(25, "sessions : mode super administrateur activé à la demande", _m025_super_mode),
    Migration(26, "créneaux annulés : motifs d'annulation par structure", _m026_cancellations),
    Migration(27, "pièces jointes des newsletters", _m027_newsletter_attachments),
    Migration(28, "HelloAsso : compte par structure, prix des types de créneaux, paiements", _m028_helloasso),
    Migration(29, "licence FFESSM payable avec la cotisation", _m029_license),
    Migration(30, "site de plongée d'un créneau choisi", _m030_selection_site),
    Migration(31, "réduction sur la cotisation d'un adhérent", _m031_membership_discount),
    Migration(32, "connexion avec un compte Google", _m032_identities),
    Migration(33, "inscription de personnes extérieures aux plongées", _m033_guest_registrations),
    Migration(34, "couleurs personnalisées des structures", _m034_structure_theme),
    Migration(35, "inscriptions extérieures confirmées par e-mail", _m035_guest_confirmation),
    Migration(36, "pilotes et directeurs de plongée", _m036_duties),
    Migration(37, "page vitrine des structures", _m037_structure_sites),
    Migration(38, "noms de domaine des pages vitrines", _m038_site_domains),
    Migration(39, "marées précalculées dans un fichier à part", _m039_tides_file),
    Migration(40, "vacances scolaires par académie (ports, structures)", _m040_academies),
    Migration(41, "quota api-maree.fr : ports utilisés, mois glissant par jours nouveaux", _m041_api_quota),
    Migration(42, "se connecter en tant qu'un membre (administrateurs)", _m042_impersonation),
    Migration(43, "clarté de l'eau aux sites de plongée", _m043_site_clarity),
]


def latest_version(migrations: list[Migration] | None = None) -> int:
    migrations = MIGRATIONS if migrations is None else migrations
    return max([BASELINE] + [m.version for m in migrations])


def _validate(migrations: list[Migration]) -> list[Migration]:
    ordered = sorted(migrations, key=lambda m: m.version)
    versions = [m.version for m in ordered]
    if len(set(versions)) != len(versions) or any(v <= BASELINE for v in versions):
        raise ValueError(f"numéros de migration invalides (uniques et > {BASELINE}) : {versions}")
    return ordered


def _connect() -> sqlite3.Connection:
    conn = sqlite3.connect(db.DB_PATH, timeout=60, isolation_level=None)   # transactions gérées ici
    conn.row_factory = sqlite3.Row
    from .db_core import attach_tides
    return attach_tides(conn, db.DB_PATH)


def schema_version() -> int:
    conn = _connect()
    try:
        return conn.execute("PRAGMA user_version").fetchone()[0]
    finally:
        conn.close()


def _has_data(conn: sqlite3.Connection) -> bool:
    return any(
        conn.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone()
        for table in ("users", "ports", "structures")
    )


def run(migrations: list[Migration] | None = None, fresh: bool = False, backup: bool | None = None) -> list[int]:
    """Applique les migrations en attente ; renvoie les versions appliquées par CET appel.

    fresh : la base vient d'être créée par db.SCHEMA (déjà à jour) : on la marque à la dernière version.
    backup : sauvegarde avant migration (défaut : oui, sauf MIGRATION_BACKUP=0).

    Un seul processus à la fois (verrou data/.migrations.lock) : l'API, le worker et le planificateur démarrent
    ensemble ; les deux autres attendent la fin, puis ne trouvent plus rien à faire (sinon chacun sauvegardait la base
    de son côté, trois fois plus lentement)."""
    if backup is None:
        backup = os.environ.get("MIGRATION_BACKUP", "1").lower() not in ("0", "false", "no")
    with migration_lock():
        return _run(migrations, fresh, backup)


_lock_state = threading.local()


@contextmanager
def migration_lock():
    """Verrou data/.migrations.lock, pour tout le démarrage de la base (db.init_db) et les migrations : un seul
    processus à la fois ; les autres attendent (aussi longtemps qu'il faut) au lieu d'échouer sur une base occupée.
    Réentrant dans un même fil."""
    import fcntl
    if getattr(_lock_state, "held", False):
        yield
        return
    lock_path = db.DB_PATH.parent / ".migrations.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with open(lock_path, "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("[migrations] un autre processus met la base à jour : attente de la fin…", flush=True)
            fcntl.flock(lock, fcntl.LOCK_EX)
        _lock_state.held = True
        try:
            yield
        finally:
            _lock_state.held = False
            fcntl.flock(lock, fcntl.LOCK_UN)


def _run(migrations: list[Migration] | None, fresh: bool, backup: bool) -> list[int]:
    ordered = _validate(MIGRATIONS if migrations is None else migrations)
    latest = latest_version(ordered)
    conn = _connect()
    try:
        version = conn.execute("PRAGMA user_version").fetchone()[0]
        if version == 0:
            # Base neuve (SCHEMA à jour), ou antérieure au versionnement dont `_migrate*` vient de rattraper le schéma
            version = latest if fresh else BASELINE
            conn.execute(f"PRAGMA user_version = {version}")
        if version > latest:
            print(f"[migrations] la base est en version {version}, ce code ne connaît que la {latest} : "
                  "base laissée intacte (retour en arrière ?).", file=sys.stderr, flush=True)
            return []
        pending = [m for m in ordered if m.version > version]
        if not pending:
            return []

        if backup and _has_data(conn):
            from . import backup   # import tardif : backup importe db
            directory = db.DB_PATH.parent / "backups" / "avant-migration"
            # restes de sauvegardes interrompues (arrêt pendant la copie) : sous verrou, personne d'autre n'y écrit
            for leftover in directory.glob("tmp*") if directory.exists() else ():
                shutil.rmtree(leftover, ignore_errors=True)
            started = time.monotonic()
            print("[migrations] sauvegarde avant migration… (l'API répond une fois les migrations terminées)", flush=True)
            target = backup.create_backup(PRE_MIGRATION_BACKUPS_KEPT, directory, fast=True)
            print(f"[migrations] sauvegarde avant migration : {target} ({time.monotonic() - started:.1f} s)", flush=True)

        applied: list[int] = []
        for m in pending:
            conn.execute("BEGIN IMMEDIATE")       # verrou d'écriture : les autres processus attendent ici
            try:
                if conn.execute("PRAGMA user_version").fetchone()[0] >= m.version:
                    conn.execute("ROLLBACK")      # un autre processus l'a déjà appliquée
                    continue
                m.apply(conn)
                conn.execute(f"PRAGMA user_version = {m.version}")
                problems = conn.execute("PRAGMA foreign_key_check").fetchall()
                if problems:
                    raise RuntimeError(f"clés étrangères violées après la migration : {[tuple(p) for p in problems[:5]]}")
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                print(f"[migrations] échec de la migration {m.version} ({m.description}) : base inchangée.",
                      file=sys.stderr, flush=True)
                raise
            applied.append(m.version)
            print(f"[migrations] migration {m.version} appliquée : {m.description}", flush=True)
        if 39 in applied:
            # les marées ont quitté la base principale : la compacter (sinon sa taille et ses sauvegardes ne baissent pas)
            started = time.monotonic()
            try:
                conn.execute("VACUUM main")
                conn.execute("PRAGMA main.wal_checkpoint(TRUNCATE)")   # le fichier rétrécit tout de suite
                print(f"[migrations] base principale compactée ({time.monotonic() - started:.1f} s)", flush=True)
            except sqlite3.OperationalError as exc:
                print(f"[migrations] compactage remis à plus tard : {exc}", file=sys.stderr, flush=True)
        return applied
    finally:
        conn.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m app.migrations", description="Version du schéma de la base")
    parser.add_argument("cmd", choices=["status", "run"],
                        help="status : version de la base ; run : appliquer les migrations en attente")
    parser.add_argument("--no-backup", action="store_true",
                        help="run : sans sauvegarde préalable (une sauvegarde récente existe déjà)")
    args = parser.parse_args(argv)
    if args.cmd == "run":
        started = time.monotonic()
        if args.no_backup:
            os.environ["MIGRATION_BACKUP"] = "0"
        db.init_db()        # schéma, puis migrations en attente (verrou : les autres processus attendent)
        print(f"Base en version {schema_version()} ({time.monotonic() - started:.1f} s).")
        return 0
    print(f"Base en version {schema_version()} ; ce code va jusqu'à la version {latest_version()}.")
    return 0



if __name__ == "__main__":
    sys.exit(main())
