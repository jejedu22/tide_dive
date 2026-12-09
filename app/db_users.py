"""
Comptes utilisateurs, sessions, jetons d'invitation et de réinitialisation, mot de passe provisoire, préférences.

Regroupé dans `app.db` (façade) : le reste du code continue d'écrire `db.fonction(...)`.
"""

from __future__ import annotations

import sqlite3

from .db_core import fetch_all, get_conn


# ---------------------------------------------------------------------------
# Utilisateurs, sessions et préférences
# ---------------------------------------------------------------------------

def _user_query(ctx: str, *, joins: str = "", where: str = "", admin: str = "u.is_admin") -> str:
    """
    Requête d'un compte vu DANS une structure : `ctx` est l'expression SQL (sur u, et s si `joins` joint les
    sessions, ou le paramètre nommé :ctx) de la structure considérée. Un compte appartient à plusieurs
    structures : structure_id, structure_role, structure_name et profiles sont ceux de CETTE structure.
    Si le compte n'y a pas accès (ni membre, ni super administrateur), la structure vaut NULL : il est
    vu comme sans structure plutôt que de disparaître. Un super administrateur agit dans n'importe
    quelle structure, en administration (rôle « manager » faute d'appartenance).
    `admin` : expression SQL des droits de super administrateur EXERCÉS (is_admin) ; ceux du compte restent dans
    is_super_account. Une session sans mode super administrateur voit donc le compte comme un simple membre.
    """
    return f"""
    SELECT u.id, u.username, ({admin}) AS is_admin, u.is_admin AS is_super_account, st.id AS structure_id,
           CASE WHEN st.id IS NULL THEN NULL
                WHEN ({admin}) THEN COALESCE(m.role, 'manager')
                ELSE m.role END AS structure_role,
           u.created_at, u.last_login_at, st.name AS structure_name,
           st.rdv_offset_minutes AS structure_rdv_offset_minutes,
           st.default_port_id AS structure_default_port_id,
           st.default_max_registrations AS structure_default_max_registrations,
           st.search_modes AS structure_search_modes,
           st.use_api_maree AS structure_use_api_maree, st.use_calibration AS structure_use_calibration,
           st.caci_check AS structure_caci_check, st.caci_validity_months AS structure_caci_validity_months,
           st.disabled_features AS structure_disabled_features, st.archived_at AS structure_archived_at,
           st.theme_primary AS structure_theme_primary, st.theme_accent AS structure_theme_accent,
           (SELECT lg.updated_at FROM structure_logos lg WHERE lg.structure_id = st.id) AS structure_logo_version,
           u.first_name, u.last_name, u.email, u.phone,
           u.diver_level, u.instructor_level, u.qualifications, u.licence_number, u.licence_url,
           u.caci_date, u.caci_validated_at, u.caci_validated_by,
           u.must_change_password, u.password_changed_at,
           u.totp_enabled_at IS NOT NULL AS totp_enabled, u.suspended_at, u.suspended_reason,
           u.mail_reminders, u.mail_changes, m.digest_types,
           substr(u.password_hash, 1, 1) = '!' AS pending_invite,
           (SELECT MAX(t.expires_at) FROM user_tokens t
             WHERE t.user_id = u.id AND t.purpose = 'invite') AS invite_expires_at,
           (SELECT GROUP_CONCAT(up.profile) FROM user_profiles up
             WHERE up.user_id = u.id AND up.structure_id = st.id) AS profiles,
           (SELECT COUNT(*) FROM memberships mm WHERE mm.user_id = u.id) AS structures_count
    FROM users u {joins}
    LEFT JOIN memberships m ON m.user_id = u.id AND m.structure_id = {ctx}
    LEFT JOIN structures st ON st.id = {ctx} AND (({admin}) OR m.user_id IS NOT NULL)
    {where}
    """


_ORDER_USERS = " ORDER BY COALESCE(u.last_name, u.username) COLLATE NOCASE, u.first_name COLLATE NOCASE, u.username"


# Mot de passe « inutilisable » d'un compte invité qui n'a pas encore choisi le sien
UNUSABLE_PASSWORD = "!invite"


def list_users(structure_id: int | None = None) -> list[dict]:
    """Les MEMBRES d'une structure (rôle et profils de cette structure), ou tous les comptes
    (vus dans leur structure par défaut)."""
    with get_conn() as conn:
        if structure_id is None:
            return fetch_all(conn, _user_query("u.structure_id") + _ORDER_USERS)
        return fetch_all(conn, _user_query(":ctx", where="WHERE m.user_id IS NOT NULL") + _ORDER_USERS,
                         {"ctx": structure_id})


def get_user(user_id: int, structure_id: int | None = None) -> sqlite3.Row | None:
    """Un compte, vu dans la structure demandée (à défaut : sa structure par défaut)."""
    with get_conn() as conn:
        if structure_id is None:
            return conn.execute(_user_query("u.structure_id", where="WHERE u.id = :uid"), {"uid": user_id}).fetchone()
        return conn.execute(
            _user_query(":ctx", where="WHERE u.id = :uid"), {"uid": user_id, "ctx": structure_id}
        ).fetchone()


def get_user_credentials(login: str) -> sqlite3.Row | None:
    """Ligne complète (avec hash) d'après l'identifiant OU l'adresse e-mail.
    Pas d'ambiguïté possible : un identifiant ne contient jamais « @ »."""
    with get_conn() as conn:
        if "@" in login:
            return conn.execute("SELECT * FROM users WHERE email = ?", (login.lower(),)).fetchone()
        return conn.execute("SELECT * FROM users WHERE username = ?", (login,)).fetchone()


def get_user_credentials_by_id(user_id: int) -> sqlite3.Row | None:
    with get_conn() as conn:
        return conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()


def username_exists(username: str) -> bool:
    with get_conn() as conn:
        return conn.execute("SELECT 1 FROM users WHERE username = ?", (username,)).fetchone() is not None


def existing_logins(usernames: list[str], emails: list[str]) -> tuple[set[str], set[str]]:
    """(identifiants en minuscules, e-mails) déjà pris parmi ceux proposés."""
    with get_conn() as conn:
        taken_u = {r[0].lower() for r in conn.execute("SELECT username FROM users")} & {u.lower() for u in usernames}
        taken_e = {r[0] for r in conn.execute("SELECT email FROM users WHERE email IS NOT NULL")} & set(emails)
    return taken_u, taken_e


_PROFILE_FIELDS = ("first_name", "last_name", "email", "phone",
                   # fiche plongeur ; caci_date passe par set_caci (validation)
                   "diver_level", "instructor_level", "qualifications", "licence_number", "licence_url")


def _insert_user(conn: sqlite3.Connection, u: dict) -> int:
    user_id = conn.execute(
        """
        INSERT INTO users (username, password_hash, is_admin, created_at, structure_id, structure_role,
                           first_name, last_name, email, phone, must_change_password, password_changed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            u["username"], u["password_hash"], int(u.get("is_admin", False)), u["created_at"],
            u.get("structure_id"), u.get("structure_role"),
            u.get("first_name"), u.get("last_name"), u.get("email"), u.get("phone"),
            int(u.get("must_change_password", False)),
            None if u["password_hash"].startswith("!") else u["created_at"],
        ),
    ).lastrowid
    if u.get("structure_id") is not None:   # structure d'origine du compte : sa première appartenance
        conn.execute(
            "INSERT INTO memberships (user_id, structure_id, role, created_at) VALUES (?, ?, ?, ?)",
            (user_id, u["structure_id"], u.get("structure_role") or "viewer", u["created_at"]),
        )
    return user_id


def create_user(username: str, password_hash: str, is_admin: bool, created_at: str,
                structure_id: int | None = None, structure_role: str | None = None, **profile) -> int:
    """
    profile : first_name, last_name, email, phone, must_change_password.
    Lève sqlite3.IntegrityError si l'identifiant ou l'e-mail existe déjà
    (le message contient « users.username » ou « users.email »).
    """
    with get_conn() as conn:
        return _insert_user(conn, {
            "username": username, "password_hash": password_hash, "is_admin": is_admin,
            "created_at": created_at, "structure_id": structure_id, "structure_role": structure_role,
            **profile,
        })


def create_users_bulk(users: list[dict]) -> list[int]:
    """Création en une transaction (import CSV) : tout ou rien."""
    with get_conn() as conn:
        return [_insert_user(conn, u) for u in users]


def update_user(user_id: int, *, password_hash: str | None = None, is_admin: bool | None = None,
                must_change_password: bool | None = None, now: str | None = None, **profile) -> None:
    """
    profile : first_name, last_name, email, phone (présents = remplacés, None = vidés).
    Les structures d'un compte (appartenances, rôles, profils) : voir db_memberships.py.
    """
    with get_conn() as conn:
        if password_hash is not None:
            conn.execute(
                "UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?",
                (password_hash, now, user_id),
            )
            # un nouveau mot de passe déconnecte toutes les sessions ouvertes
            # et invalide les liens d'invitation / de réinitialisation en cours
            conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
            conn.execute("DELETE FROM user_tokens WHERE user_id = ?", (user_id,))
            # ... et retire les accès qui survivraient à la session : jetons d'API, compte Google lié
            conn.execute("DELETE FROM api_tokens WHERE user_id = ?", (user_id,))
            conn.execute("DELETE FROM user_identities WHERE user_id = ?", (user_id,))
            conn.execute(_CLEAR_TEMP, (user_id,))
        if must_change_password is not None:
            conn.execute(
                "UPDATE users SET must_change_password = ? WHERE id = ?", (int(must_change_password), user_id)
            )
        for field in _PROFILE_FIELDS:
            if field in profile:
                conn.execute(f"UPDATE users SET {field} = ? WHERE id = ?", (profile[field], user_id))
        if is_admin is not None:
            conn.execute("UPDATE users SET is_admin = ? WHERE id = ?", (int(is_admin), user_id))


def set_user_profiles(user_id: int, structure_id: int, profiles: list[str]) -> None:
    """Remplace les profils du compte DANS cette structure (liste vide : aucun)."""
    with get_conn() as conn:
        conn.execute("DELETE FROM user_profiles WHERE user_id = ? AND structure_id = ?", (user_id, structure_id))
        conn.executemany(
            "INSERT INTO user_profiles (user_id, structure_id, profile) VALUES (?, ?, ?)",
            [(user_id, structure_id, p) for p in profiles],
        )


def delete_user(user_id: int) -> None:
    with get_conn() as conn:
        conn.execute("DELETE FROM users WHERE id = ?", (user_id,))


def count_admins() -> int:
    with get_conn() as conn:
        return conn.execute("SELECT COUNT(*) FROM users WHERE is_admin = 1").fetchone()[0]


def create_session(token_hash: str, user_id: int, expires_at: str, now: str) -> None:
    with get_conn() as conn:
        conn.execute("DELETE FROM sessions WHERE expires_at <= ?", (now,))  # ménage
        conn.execute(
            "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)",
            (token_hash, user_id, expires_at),
        )
        conn.execute("UPDATE users SET last_login_at = ? WHERE id = ?", (now, user_id))


# Structure vue par une session : la structure ACTIVE (changée par le sélecteur), à défaut la structure par défaut
# du compte. Un compte qui n'exerce pas les droits de super administrateur (membre ordinaire, ou super
# administrateur hors mode) n'agit que dans SES structures : si celle-là n'en est pas une (un super administrateur
# de passage ailleurs), il retrouve sa première structure plutôt que de perdre ses droits de membre.
_SESSION_STRUCTURE = """CASE WHEN u.is_admin AND s.super_mode = 1 THEN COALESCE(s.structure_id, u.structure_id)
    ELSE COALESCE(
        (SELECT mm.structure_id FROM memberships mm
          WHERE mm.user_id = u.id AND mm.structure_id = COALESCE(s.structure_id, u.structure_id)),
        (SELECT mm.structure_id FROM memberships mm WHERE mm.user_id = u.id
          ORDER BY mm.created_at, mm.structure_id LIMIT 1),
        COALESCE(s.structure_id, u.structure_id)) END"""


def get_session_user(token_hash: str, now: str) -> sqlite3.Row | dict | None:
    with get_conn() as conn:
        # structure ACTIVE de cette session (changée par le sélecteur), à défaut la structure par défaut du compte
        row = conn.execute(
            _user_query(
                _SESSION_STRUCTURE, joins="JOIN sessions s ON s.user_id = u.id",
                where="WHERE s.token_hash = ? AND s.expires_at > ?",
                admin="u.is_admin AND s.super_mode = 1",     # droits de super administrateur : mode activé
            ),
            (token_hash, now),
        ).fetchone()
        if row is None:
            return row
        imp = conn.execute(
            "SELECT impersonated_user_id, impersonation_structure_id, impersonation_expires_at FROM sessions "
            "WHERE token_hash = ?", (token_hash,)).fetchone()
        # l'administrateur doit l'être encore (super administrateur en mode activé, ou administrateur de la structure)
        if imp["impersonated_user_id"] is not None and (imp["impersonation_expires_at"] or "") > now and (
                row["is_admin"] or conn.execute(
                    "SELECT 1 FROM memberships WHERE user_id = ? AND structure_id = ? AND role = 'manager'",
                    (row["id"], imp["impersonation_structure_id"])).fetchone()):
            # « en tant que » : le membre, vu dans la structure choisie, sans aucun droit de super administrateur
            target = conn.execute(_user_query(":ctx", where="WHERE u.id = :uid", admin="0"),
                                  {"uid": imp["impersonated_user_id"], "ctx": imp["impersonation_structure_id"]}
                                  ).fetchone()
            if target is not None and not target["suspended_at"] and not target["is_super_account"]:
                return {**dict(target), "impersonator_id": row["id"], "impersonator_name":
                        " ".join(x for x in (row["first_name"], row["last_name"]) if x) or row["username"],
                        "impersonation_expires_at": imp["impersonation_expires_at"]}
        if not row["is_admin"]:
            return row
        preview = conn.execute("SELECT preview_role, preview_profiles FROM sessions WHERE token_hash = ?",
                               (token_hash,)).fetchone()
    if preview is None or preview["preview_role"] is None:
        return row
    return _previewed(row, preview["preview_role"], preview["preview_profiles"])


# Aperçu d'un super administrateur : il voit l'application avec un autre rôle (voir auth.py, PUT /api/me/preview)
PREVIEW_ROLES = ("manager", "viewer", "none")
_STRUCTURE_FIELDS = ("structure_id", "structure_role", "structure_name", "structure_rdv_offset_minutes",
                     "structure_default_port_id", "structure_default_max_registrations", "structure_search_modes",
                     "structure_use_api_maree", "structure_use_calibration", "structure_caci_check",
                     "structure_caci_validity_months", "structure_disabled_features", "structure_archived_at",
                     "structure_theme_primary", "structure_theme_accent", "structure_logo_version", "profiles")


def _previewed(row: sqlite3.Row, role: str, profiles: str | None) -> dict:
    """Le compte d'un super administrateur tel qu'il apparaît en aperçu : plus super administrateur, rôle et
    profils choisis dans la structure active de la session (« none » : compte sans structure). Toutes les
    vérifications de droits (accounts.permissions, scope_structure…) s'appliquent donc comme pour ce rôle."""
    u = dict(row)
    u.update(is_admin=0, preview_role=role, structures_count=1)
    if role == "none" or u["structure_id"] is None:
        u.update(dict.fromkeys(_STRUCTURE_FIELDS))
    else:
        u.update(structure_role=role, profiles=profiles or None)
    return u


def set_session_preview(token_hash: str, user_id: int, role: str | None, profiles: list[str] | None = None,
                        structure_id: int | None = None) -> None:
    """Démarre (role) ou arrête (None) l'aperçu de CETTE session ; structure_id : structure de l'aperçu."""
    with get_conn() as conn:
        if role is not None and role != "none":
            conn.execute("UPDATE sessions SET structure_id = ? WHERE token_hash = ? AND user_id = ?",
                         (structure_id, token_hash, user_id))
        stored_profiles = ",".join(profiles or []) if role else ""
        conn.execute("UPDATE sessions SET preview_role = ?, preview_profiles = ? WHERE token_hash = ? AND user_id = ?",
                     (role, stored_profiles or None, token_hash, user_id))


def get_session_owner(token_hash: str, now: str) -> sqlite3.Row | None:
    """Titulaire d'une session valide (user_id), quel que soit le compte avec lequel elle agit."""
    with get_conn() as conn:
        return conn.execute("SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?",
                            (token_hash, now)).fetchone()


def set_impersonation(token_hash: str, user_id: int, target_id: int | None, structure_id: int | None = None,
                      expires_at: str | None = None) -> None:
    """Démarre (target_id) ou arrête (None) la connexion « en tant que » de CETTE session (celle de user_id)."""
    with get_conn() as conn:
        conn.execute("UPDATE sessions SET impersonated_user_id = ?, impersonation_structure_id = ?, "
                     "impersonation_expires_at = ? WHERE token_hash = ? AND user_id = ?",
                     (target_id, structure_id if target_id else None, expires_at if target_id else None,
                      token_hash, user_id))


def set_super_mode(token_hash: str, user_id: int, enabled: bool) -> None:
    """Active ou quitte le mode super administrateur de CETTE session. En le quittant, l'aperçu s'arrête et, si la
    structure active n'est pas une de celles du compte, la session passe à sa première structure (ou à aucune)."""
    with get_conn() as conn:
        conn.execute("UPDATE sessions SET super_mode = ? WHERE token_hash = ? AND user_id = ?",
                     (int(enabled), token_hash, user_id))
        if enabled:
            return
        conn.execute("UPDATE sessions SET preview_role = NULL, preview_profiles = NULL WHERE token_hash = ?",
                     (token_hash,))
        active = conn.execute(
            "SELECT COALESCE(s.structure_id, u.structure_id) AS sid FROM sessions s JOIN users u ON u.id = s.user_id "
            "WHERE s.token_hash = ?", (token_hash,)).fetchone()
        if active is None:
            return
        member = active["sid"] is not None and conn.execute(
            "SELECT 1 FROM memberships WHERE user_id = ? AND structure_id = ?", (user_id, active["sid"])).fetchone()
        if not member:
            first = conn.execute("SELECT structure_id FROM memberships WHERE user_id = ? "
                                 "ORDER BY created_at, structure_id LIMIT 1", (user_id,)).fetchone()
            conn.execute("UPDATE sessions SET structure_id = ? WHERE token_hash = ?",
                         (first["structure_id"] if first else None, token_hash))


def delete_session(token_hash: str) -> None:
    with get_conn() as conn:
        conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))


def delete_other_sessions(user_id: int, keep_token_hash: str) -> None:
    with get_conn() as conn:
        conn.execute("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?", (user_id, keep_token_hash))


# ---------------------------------------------------------------------------
# Jetons d'invitation et de réinitialisation (voir recovery.py)
# ---------------------------------------------------------------------------

def create_user_token(token_hash: str, user_id: int, purpose: str, created_at: str, expires_at: str,
                      *, replace: bool = True) -> None:
    """replace : supprime d'abord les jetons du même usage (un seul lien valide à la fois)."""
    with get_conn() as conn:
        conn.execute("DELETE FROM user_tokens WHERE expires_at <= ?", (created_at,))  # ménage
        if replace:
            conn.execute("DELETE FROM user_tokens WHERE user_id = ? AND purpose = ?", (user_id, purpose))
        conn.execute(
            "INSERT INTO user_tokens (token_hash, user_id, purpose, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
            (token_hash, user_id, purpose, created_at, expires_at),
        )


def get_token(token_hash: str, now: str) -> sqlite3.Row | None:
    """Jeton valide (non expiré) avec l'usage et l'id du compte."""
    with get_conn() as conn:
        return conn.execute(
            "SELECT * FROM user_tokens WHERE token_hash = ? AND expires_at > ?", (token_hash, now)
        ).fetchone()


def last_token_at(user_id: int, purpose: str) -> str | None:
    with get_conn() as conn:
        row = conn.execute(
            "SELECT MAX(created_at) FROM user_tokens WHERE user_id = ? AND purpose = ?", (user_id, purpose)
        ).fetchone()
    return row[0]


def delete_user_tokens(user_id: int) -> None:
    """Liens et mot de passe provisoire en cours (ex. changement d'adresse e-mail)."""
    with get_conn() as conn:
        conn.execute("DELETE FROM user_tokens WHERE user_id = ?", (user_id,))
        conn.execute(_CLEAR_TEMP, (user_id,))


# ---------------------------------------------------------------------------
# Mot de passe provisoire (mot de passe oublié, voir recovery.py)
# ---------------------------------------------------------------------------

_CLEAR_TEMP = (
    "UPDATE users SET temp_password_hash = NULL, temp_password_expires_at = NULL, "
    "temp_password_sent_at = NULL WHERE id = ?"
)


def set_temp_password(user_id: int, password_hash: str, sent_at: str, expires_at: str) -> None:
    """Remplace le mot de passe provisoire en cours ; le mot de passe actuel est conservé."""
    with get_conn() as conn:
        conn.execute(
            "UPDATE users SET temp_password_hash = ?, temp_password_sent_at = ?, temp_password_expires_at = ? "
            "WHERE id = ?",
            (password_hash, sent_at, expires_at, user_id),
        )


def clear_temp_password(user_id: int) -> None:
    with get_conn() as conn:
        conn.execute(_CLEAR_TEMP, (user_id,))


def get_preferences(user_id: int) -> sqlite3.Row | None:
    with get_conn() as conn:
        return conn.execute("SELECT * FROM user_preferences WHERE user_id = ?", (user_id,)).fetchone()


def save_preferences(user_id: int, form_json: str, filters_json: str, updated_at: str) -> None:
    with get_conn() as conn:
        conn.execute(
            """
            INSERT INTO user_preferences (user_id, form_json, filters_json, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET
                form_json = excluded.form_json,
                filters_json = excluded.filters_json,
                updated_at = excluded.updated_at
            """,
            (user_id, form_json, filters_json, updated_at),
        )


def delete_preferences(user_id: int) -> None:
    with get_conn() as conn:
        conn.execute("DELETE FROM user_preferences WHERE user_id = ?", (user_id,))


def get_water_preferences(user_id: int) -> sqlite3.Row | None:
    with get_conn() as conn:
        return conn.execute("SELECT * FROM user_water_preferences WHERE user_id = ?", (user_id,)).fetchone()


def save_water_preferences(user_id: int, prefs_json: str, updated_at: str) -> None:
    with get_conn() as conn:
        conn.execute(
            """
            INSERT INTO user_water_preferences (user_id, prefs_json, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET prefs_json = excluded.prefs_json, updated_at = excluded.updated_at
            """,
            (user_id, prefs_json, updated_at),
        )


# ---------------------------------------------------------------------------
# Abonnements calendrier (voir calendar_feed.py)
# ---------------------------------------------------------------------------

def save_calendar_feed(user_id: int, structure_id: int, token_hash: str, mine: bool, type_id: int | None,
                       now: str) -> None:
    """Crée le lien d'abonnement du compte pour cette structure, ou le remplace (l'ancien lien cesse de marcher)."""
    with get_conn() as conn:
        conn.execute(
            """
            INSERT INTO calendar_feeds (user_id, structure_id, token_hash, mine, type_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id, structure_id) DO UPDATE SET
                token_hash = excluded.token_hash, mine = excluded.mine, type_id = excluded.type_id,
                created_at = excluded.created_at, last_used_at = NULL
            """,
            (user_id, structure_id, token_hash, int(mine), type_id, now),
        )


def get_calendar_feed(user_id: int, structure_id: int) -> sqlite3.Row | None:
    with get_conn() as conn:
        return conn.execute("SELECT * FROM calendar_feeds WHERE user_id = ? AND structure_id = ?",
                            (user_id, structure_id)).fetchone()


def get_calendar_feed_by_token(token_hash: str) -> sqlite3.Row | None:
    with get_conn() as conn:
        return conn.execute("SELECT * FROM calendar_feeds WHERE token_hash = ?", (token_hash,)).fetchone()


def touch_calendar_feed(feed_id: int, now: str) -> None:
    with get_conn() as conn:
        conn.execute("UPDATE calendar_feeds SET last_used_at = ? WHERE id = ?", (now, feed_id))


def delete_calendar_feed(user_id: int, structure_id: int) -> bool:
    with get_conn() as conn:
        return conn.execute("DELETE FROM calendar_feeds WHERE user_id = ? AND structure_id = ?",
                            (user_id, structure_id)).rowcount > 0


def set_caci(user_id: int, caci_date: str | None, validated_by: str | None, now: str) -> None:
    """Date du CACI (None : effacée). validated_by : nom de qui la valide en la saisissant (gestionnaire) ; None :
    en attente de validation. Une date inchangée garde sa validation."""
    with get_conn() as conn:
        old = conn.execute("SELECT caci_date FROM users WHERE id = ?", (user_id,)).fetchone()
        if old is not None and old["caci_date"] == caci_date and validated_by is None:
            return
        conn.execute("UPDATE users SET caci_date = ?, caci_validated_at = ?, caci_validated_by = ? WHERE id = ?",
                     (caci_date, now if validated_by and caci_date else None,
                      validated_by if caci_date else None, user_id))


def validate_caci(user_id: int, validated_by: str, now: str) -> None:
    with get_conn() as conn:
        conn.execute("UPDATE users SET caci_validated_at = ?, caci_validated_by = ? "
                     "WHERE id = ? AND caci_date IS NOT NULL", (now, validated_by, user_id))


def set_mail_preferences(user_id: int, reminders: bool, changes: bool) -> None:
    with get_conn() as conn:
        conn.execute("UPDATE users SET mail_reminders = ?, mail_changes = ? WHERE id = ?",
                     (int(reminders), int(changes), user_id))


def set_digest_types(user_id: int, structure_id: int, value: str | None) -> None:
    """Récapitulatif des nouveaux créneaux : None désactivé, '' tous les types, '3,5' certains types."""
    with get_conn() as conn:
        conn.execute("UPDATE memberships SET digest_types = ? WHERE user_id = ? AND structure_id = ?",
                     (value, user_id, structure_id))


# ---------------------------------------------------------------------------
# Notifications push (push.py)
# ---------------------------------------------------------------------------

def save_push_subscription(user_id: int, endpoint: str, p256dh: str, auth: str, now: str) -> None:
    """Un appareil déjà abonné (même adresse) est rattaché au compte qui s'abonne à nouveau."""
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, "
            "auth = excluded.auth, created_at = excluded.created_at", (endpoint, user_id, p256dh, auth, now))


def delete_push_subscription(endpoint: str, user_id: int | None = None) -> None:
    sql, params = "DELETE FROM push_subscriptions WHERE endpoint = ?", [endpoint]
    if user_id is not None:
        sql += " AND user_id = ?"
        params.append(user_id)
    with get_conn() as conn:
        conn.execute(sql, params)


def list_push_subscriptions(user_ids: list[int]) -> list[sqlite3.Row]:
    if not user_ids:
        return []
    with get_conn() as conn:
        return conn.execute(f"SELECT * FROM push_subscriptions WHERE user_id IN ({','.join('?' * len(user_ids))})",
                            user_ids).fetchall()


def count_push_subscriptions(user_id: int) -> int:
    with get_conn() as conn:
        return conn.execute("SELECT COUNT(*) FROM push_subscriptions WHERE user_id = ?", (user_id,)).fetchone()[0]


def touch_push_subscription(endpoint: str, now: str) -> None:
    with get_conn() as conn:
        conn.execute("UPDATE push_subscriptions SET last_used_at = ? WHERE endpoint = ?", (now, endpoint))
