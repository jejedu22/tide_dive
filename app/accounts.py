"""
Outils communs aux comptes, sans route : normalisation du profil (nom,
prénom, e-mail, téléphone), identifiant proposé, représentation publique d'un
compte, jetons d'invitation / de réinitialisation et e-mails associés.

Utilisé par auth.py (comptes), recovery.py (mot de passe oublié) et
user_import.py (import CSV).
"""

from __future__ import annotations

import hashlib
import os
import re
import secrets
import sqlite3
import unicodedata
from datetime import date, datetime, timedelta, timezone

from . import db, diver, mailer, passwords
from .theme import theme_out

INVITE_TTL = timedelta(days=int(os.environ.get("INVITE_DAYS", "7")))
RESET_TTL = timedelta(minutes=int(os.environ.get("RESET_TOKEN_MINUTES", "60")))

USERNAME_PATTERN = r"^[A-Za-z0-9._-]{3,32}$"
NAME_MAX = 60
EMAIL_MAX = 254

ROLE_LABELS = {"viewer": "visualisation", "manager": "administration"}


def now() -> datetime:
    return datetime.now(timezone.utc)


def iso(dt: datetime) -> str:
    return dt.isoformat(timespec="seconds")


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


# ---------------------------------------------------------------------------
# Normalisation du profil (lève ValueError avec un message lisible)
# ---------------------------------------------------------------------------

def clean_name(value: str, label: str = "Nom") -> str:
    v = " ".join(str(value).split())
    if not v:
        raise ValueError(f"{label} obligatoire")
    if len(v) > NAME_MAX:
        raise ValueError(f"{label} : {NAME_MAX} caractères au plus")
    if any(unicodedata.category(c).startswith("C") for c in v):
        raise ValueError(f"{label} : caractères non autorisés")
    return v


_EMAIL_RE = re.compile(r"^[^@\s,;<>()\[\]\"']+@[^@\s,;<>()\[\]\"']+\.[^@\s,;<>()\[\]\"'.]{2,}$")


def clean_email(value: str) -> str:
    v = str(value).strip().lower()
    if not v:
        raise ValueError("Adresse e-mail obligatoire")
    if len(v) > EMAIL_MAX or not _EMAIL_RE.match(v) or ".." in v:
        raise ValueError(f"Adresse e-mail invalide : « {value.strip()} »")
    return v


def clean_phone(value: str | None) -> str | None:
    """
    Numéro facultatif. Formats français mis en forme (06 12 34 56 78,
    +33 6 12 34 56 78) ; autres numéros acceptés tels quels (6 à 15 chiffres).
    """
    if value is None:
        return None
    v = " ".join(str(value).split())
    if not v:
        return None
    if not re.fullmatch(r"\+?[\d .()\-/]+", v):
        raise ValueError(f"Numéro de téléphone invalide : « {v} »")
    digits = re.sub(r"\D", "", v)
    international = v.startswith("+") or digits.startswith("00")
    if digits.startswith("00"):
        digits = digits[2:]
    if not 6 <= len(digits) <= 15:
        raise ValueError(f"Numéro de téléphone invalide : « {v} »")
    if not international and re.fullmatch(r"0\d{9}", digits):
        return " ".join(digits[i:i + 2] for i in range(0, 10, 2))
    if international and re.fullmatch(r"33[1-9]\d{8}", digits):
        d = digits[2:]
        return "+33 " + d[0] + " " + " ".join(d[i:i + 2] for i in range(1, 9, 2))
    return ("+" if international else "") + digits


def _slug(value: str) -> str:
    ascii_ = unicodedata.normalize("NFKD", value).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", "-", ascii_).strip("-")


def suggest_username(first_name: str | None, last_name: str | None, email: str | None,
                     taken: set[str] | None = None) -> str:
    """prenom.nom, à défaut le début de l'adresse e-mail ; suffixe 2, 3… si déjà pris."""
    taken = {t.lower() for t in (taken or set())}
    base = ".".join(p for p in (_slug(first_name or ""), _slug(last_name or "")) if p)
    if len(base) < 3 and email:
        base = _slug(email.split("@")[0]).replace("-", ".")
    base = (base or "utilisateur")[:28].strip(".-_")
    if len(base) < 3:
        base = (base + "-user")[:28]
    candidate, n = base, 2
    while candidate.lower() in taken or db.username_exists(candidate):
        candidate = f"{base}{n}"
        n += 1
    return candidate


def display_name(row: sqlite3.Row) -> str:
    full = " ".join(p for p in (row["first_name"], row["last_name"]) if p)
    return full or row["username"]


# ---------------------------------------------------------------------------
# Représentation publique et droits
# ---------------------------------------------------------------------------

# Profils : s'ajoutent au rôle de structure (visualisation / administration) et se cumulent.
# Un administrateur de structure (ou un super administrateur) les attribue aux comptes de la structure.
PROFILES = {
    "gestionnaire": {
        "label": "Gestionnaire",
        "description": "Newsletters (rédaction, envoi, suivi) ; validation des certificats médicaux (CACI) des membres",
    },
    "inscriptions": {
        "label": "Inscriptions",
        "description": "Inscrire d'autres membres sur les créneaux, ou retirer leur inscription",
    },
    "creneaux": {
        "label": "Créneaux",
        "description": "Choisir, ajouter, modifier et retirer les créneaux de la structure, inscrire des membres et "
                       "pointer les présences, sans gérer les membres ni les réglages (directeur de plongée…)",
    },
    "vitrine": {
        "label": "Vitrine",
        "description": "Composer et publier la page vitrine publique de la structure (textes, photos, tarifs, "
                       "prochaines plongées), sans autre droit d'administration",
    },
}


def profiles_of(row: sqlite3.Row) -> list[str]:
    """Profils du compte, triés ; ignore ceux qui ne sont plus au catalogue."""
    raw = row["profiles"] if "profiles" in row.keys() else None
    return sorted(p for p in (raw or "").split(",") if p in PROFILES)


# Double authentification obligatoire pour les super administrateurs (TOTP_SUPER_ADMINS=0 : facultative pour tous)
TOTP_REQUIRED_FOR_SUPER_ADMINS = os.environ.get("TOTP_SUPER_ADMINS", "1").lower() not in ("0", "false", "no")


def totp_setup_required(row: sqlite3.Row | dict) -> bool:
    """Compte de super administrateur (mode activé ou non) sans double authentification alors qu'elle est obligatoire."""
    is_super = row["is_super_account"] if "is_super_account" in row.keys() else row["is_admin"]
    return bool(TOTP_REQUIRED_FOR_SUPER_ADMINS and is_super and not row["totp_enabled"])


# Fonctions activables par structure (réglage des super administrateurs : structures.disabled_features). La
# recherche par hauteur d'eau a son propre réglage (structures.search_modes), le contrôle du CACI aussi (caci_check,
# réglé par la structure) : la fonction « divers » les englobe (fiches plongeurs et CACI).
FEATURES = {
    "currents": "Courants et sites de plongée",
    "map": "Carte des ports et des sites",
    "newsletters": "Newsletters",
    "divers": "Fiches plongeurs et certificats médicaux (CACI)",
}


def parse_features(disabled: str | None) -> dict[str, bool]:
    off = {f for f in (disabled or "").split(",") if f}
    return {f: f not in off for f in FEATURES}


def structure_features(row: sqlite3.Row | dict) -> dict[str, bool]:
    """Fonctions de la structure active du compte (toutes si aucune structure)."""
    keys = row.keys() if hasattr(row, "keys") else ()
    return parse_features(row["structure_disabled_features"] if "structure_disabled_features" in keys else "")


def structure_archived(row: sqlite3.Row | dict) -> bool:
    keys = row.keys() if hasattr(row, "keys") else ()
    return bool(row["structure_archived_at"]) if "structure_archived_at" in keys else False


def permissions(row: sqlite3.Row) -> dict:
    """Droits dérivés du compte ; le front s'en sert pour l'affichage, l'API les revérifie."""
    is_super = bool(row["is_admin"])
    # structure archivée : plus aucun droit dans la structure, sauf pour un super administrateur
    in_structure = row["structure_id"] is not None and (is_super or not structure_archived(row))
    feat = structure_features(row)
    manager = in_structure and (row["structure_role"] == "manager" or is_super)
    return {
        "super_admin": is_super,
        "admin_area": is_super or manager,     # accès à /admin.html
        "manage_structure": manager,           # membres et types de SA structure
        # choisir / retirer des créneaux : administration, ou profil « créneaux » (directeur de plongée…)
        "pick": manager or (in_structure and "creneaux" in profiles_of(row)),
        "view_selections": in_structure,       # voir les créneaux de sa structure
        "manage_mailjet": manager,             # connexion Mailjet de sa structure
        # inscrire d'autres membres / retirer leur inscription, délais compris :
        # administration, ou profil « inscriptions » (un encadrant, par exemple)
        "manage_registrations": manager or (in_structure and bool({"inscriptions", "creneaux"} & set(profiles_of(row)))),
        # newsletters : profil « gestionnaire » exigé, y compris pour un administrateur
        # (il se l'attribue lui-même s'il en a besoin)
        "newsletters": in_structure and feat["newsletters"] and "gestionnaire" in profiles_of(row),
        # certificats médicaux (CACI) des membres : profil « gestionnaire » (ou super administrateur)
        "validate_caci": is_super or (in_structure and feat["divers"] and "gestionnaire" in profiles_of(row)),
        # fiches plongeurs des membres (niveaux, licence, CACI) : administration ou gestionnaire
        "view_divers": (manager or (in_structure and "gestionnaire" in profiles_of(row))) and feat["divers"],
        # fonctions activables de la structure (voir FEATURES)
        "currents": in_structure and feat["currents"],
        "diver_sheet": in_structure and feat["divers"],
        # page vitrine publique de la structure (site.py) : administration ou profil « vitrine »
        "edit_site": manager or (in_structure and "vitrine" in profiles_of(row)),
    }


def public_user(row: sqlite3.Row, *, with_structures: bool = False) -> dict:
    """with_structures : ajoute les structures du compte (pour le sélecteur) et ses invitations en attente.
    Réservé aux vues du compte lui-même ; les listes d'administration s'en passent (une requête par ligne)."""
    out = _public_user_fields(row)
    if out["preview"] or out["impersonation"]:
        # aperçu : le compte vu avec le rôle choisi, sans les structures ni les invitations du super administrateur
        if with_structures:
            out["structures"] = [{"id": out["structure"]["id"], "name": out["structure"]["name"], "role": out["role"]}] \
                if out["structure"] else []
            out["invitations"] = 0
        return out
    if with_structures:
        out["structures"] = [
            {"id": m["structure_id"], "name": m["structure_name"], "role": m["role"]}
            for m in db.list_memberships(row["id"])
        ]
        out["invitations"] = len(db.invitations_for_user(row["id"], iso(now())))
    return out


def _payments_config(row: sqlite3.Row) -> dict | None:
    from . import payments_core
    if row["structure_id"] is None or (structure_archived(row) and not row["is_admin"]):
        return None
    return payments_core.member_config(row["structure_id"], row["id"], date.today())


def _public_user_fields(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "username": row["username"],
        "first_name": row["first_name"],
        "last_name": row["last_name"],
        "display_name": display_name(row),
        "email": row["email"],
        "phone": row["phone"],
        "profile_complete": bool(row["first_name"] and row["last_name"] and row["email"]),
        "diver": diver.diver_out(row),
        # CACI vu aujourd'hui, avec la durée de validité de la structure active
        "caci": diver.caci_state(row, date.today(), row["structure_caci_validity_months"]),
        "is_admin": bool(row["is_admin"]),       # droits de super administrateur EXERCÉS (mode activé)
        # compte de super administrateur : peut activer le mode (is_admin) ; sinon il agit comme un simple membre
        "super_account": bool(row["is_super_account"]) if "is_super_account" in row.keys() else bool(row["is_admin"]),
        "structure": (
            {"id": row["structure_id"], "name": row["structure_name"],
             "rdv_offset_minutes": row["structure_rdv_offset_minutes"],
             "default_port_id": row["structure_default_port_id"],
             "default_max_registrations": row["structure_default_max_registrations"],
             "search_modes": row["structure_search_modes"],
             # horaires de marée vus par la structure (réglages de ses administrateurs) : note de source des pages
             "tide_sources": {"api_maree": bool(row["structure_use_api_maree"]),
                              "calibration": bool(row["structure_use_calibration"])},
             # vérification du CACI à l'inscription, et sa durée de validité
             "caci_check": bool(row["structure_caci_check"]),
             "caci_validity_months": row["structure_caci_validity_months"],
             "features": structure_features(row),
             "archived": structure_archived(row),
             # couleurs personnalisées de la structure (theme.py) ; None : celles de Calendive
             "theme": theme_out(row["structure_theme_primary"], row["structure_theme_accent"])
                      if "structure_theme_primary" in row.keys() else None,
             # logo de la structure (en-tête des pages) ; None sans logo
             "logo_url": f"/api/structures/{row['structure_id']}/logo?v={row['structure_logo_version']}"
                         if "structure_logo_version" in row.keys() and row["structure_logo_version"] else None}
            if row["structure_id"] is not None else None
        ),
        # paiement HelloAsso proposé par la structure (payments_core) : None = rien à afficher
        "payments": _payments_config(row),
        "role": row["structure_role"],
        "structures_count": row["structures_count"],   # > 1 : compte partagé, profil réservé à son titulaire
        "profiles": profiles_of(row),
        "can": permissions(row),
        "must_change_password": bool(row["must_change_password"]),
        "pending_invite": bool(row["pending_invite"]),
        "invite_expires_at": row["invite_expires_at"],
        "created_at": row["created_at"],
        "last_login_at": row["last_login_at"],
        "password_changed_at": row["password_changed_at"],
        "totp_enabled": bool(row["totp_enabled"]),
        "totp_setup_required": totp_setup_required(row),
        "suspended": {"at": row["suspended_at"], "reason": row["suspended_reason"]} if row["suspended_at"] else None,
        # aperçu d'un super administrateur (rôle simulé, lecture seule) : None hors aperçu
        "preview": {"role": row["preview_role"]} if "preview_role" in row.keys() else None,
        # « se connecter en tant que » (auth.py) : l'administrateur qui agit avec ce compte ; None sinon
        "impersonation": {"by": row["impersonator_name"], "expires_at": row["impersonation_expires_at"]}
                         if "impersonator_id" in row.keys() else None,
    }


# ---------------------------------------------------------------------------
# Jetons et e-mails
# ---------------------------------------------------------------------------

def issue_token(user_id: int, purpose: str) -> str:
    """Nouveau jeton (remplace le précédent du même usage) ; renvoie le jeton en clair."""
    token = secrets.token_urlsafe(32)
    created = now()
    ttl = INVITE_TTL if purpose == "invite" else RESET_TTL
    db.create_user_token(token_hash(token), user_id, purpose, iso(created), iso(created + ttl))
    return token


def _duration(td: timedelta) -> str:
    minutes = int(td.total_seconds() // 60)
    if minutes % (24 * 60) == 0:
        days = minutes // (24 * 60)
        return f"{days} jour{'s' if days > 1 else ''}"
    if minutes % 60 == 0:
        hours = minutes // 60
        return f"{hours} heure{'s' if hours > 1 else ''}"
    return f"{minutes} minutes"


def greeting(row: sqlite3.Row) -> str:
    return f"Bonjour {row['first_name']}," if row["first_name"] else "Bonjour,"


def invite_message(row: sqlite3.Row, token: str, inviter: str | None = None) -> tuple[str, str, str]:
    app = mailer.APP_NAME
    where = f" pour la structure « {row['structure_name']} »" if row["structure_name"] else ""
    intro = (f"{inviter} vous a créé un compte sur {app}{where}." if inviter
             else f"Un compte vous a été créé sur {app}{where}.")
    body = f"""{greeting(row)}

{intro}

Votre identifiant : {row['username']}
Vous pouvez aussi vous connecter avec cette adresse e-mail.

Pour choisir votre mot de passe, ouvrez ce lien (valable {_duration(INVITE_TTL)}) :
{mailer.link('mot-de-passe.html#token=' + token)}

Si vous ne vous attendiez pas à ce message, vous pouvez l'ignorer.

-- 
{app}
"""
    return row["email"], f"{app} : votre compte a été créé", body


def temp_password_message(row: sqlite3.Row, temp_password: str) -> tuple[str, str, str]:
    app = mailer.APP_NAME
    body = f"""{greeting(row)}

Une réinitialisation du mot de passe de votre compte {app} a été demandée.

Votre identifiant : {row['username']}
Mot de passe provisoire : {temp_password}

Il est valable {_duration(RESET_TTL)}. À la connexion, il vous sera demandé de
choisir votre propre mot de passe.
{mailer.link('/')}

Si vous n'êtes pas à l'origine de cette demande, ignorez ce message : votre
mot de passe actuel reste valable et le mot de passe provisoire expirera seul.

-- 
{app}
"""
    return row["email"], f"{app} : votre mot de passe provisoire", body


def structure_invitation_message(row: sqlite3.Row, structure_name: str, role: str,
                                 inviter: str | None = None) -> tuple[str, str, str]:
    """E-mail d'invitation à rejoindre une structure : le titulaire du compte l'accepte depuis l'application."""
    app = mailer.APP_NAME
    who = inviter or "Un administrateur"
    body = f"""{greeting(row)}

{who} vous invite à rejoindre la structure « {structure_name} » sur {app}, avec le rôle « {ROLE_LABELS[role]} ».

Pour accepter ou refuser, connectez-vous : l'invitation s'affiche en haut de la page.
{mailer.link('/')}

Si vous ne vous attendiez pas à ce message, ignorez-le : vous ne rejoindrez la structure que si vous acceptez.

-- 
{app}
"""
    return row["email"], f"{app} : invitation à rejoindre « {structure_name} »", body


def send_invitation(user_id: int, inviter: str | None = None) -> None:
    """Émet un jeton d'invitation et l'envoie. Lève mailer.MailError."""
    row = db.get_user(user_id)
    mailer.send(*invite_message(row, issue_token(user_id, "invite"), inviter))


def send_temp_password(user_id: int) -> None:
    """
    Mot de passe oublié : génère un mot de passe provisoire et l'envoie.
    Le mot de passe actuel reste valable ; le provisoire ne devient celui du
    compte qu'à sa première utilisation (voir auth.login). Lève mailer.MailError :
    dans ce cas rien n'est enregistré.
    """
    from .auth import hash_password   # import local : auth importe ce module

    row = db.get_user(user_id)
    temp = passwords.generate()
    sent = now()
    mailer.send(*temp_password_message(row, temp))
    db.set_temp_password(user_id, hash_password(temp), iso(sent), iso(sent + RESET_TTL))
