"""« Se connecter en tant que » : un administrateur agit avec le compte d'un membre de sa structure."""

import pytest

from app import db
from tests.conftest import login


@pytest.fixture()
def club(make_structure, make_user):
    a = make_structure("Club A")
    b = make_structure("Club B")
    ids = {
        "a": a, "b": b,
        "chef": make_user("chef", structure_id=a, structure_role="manager"),
        "chef2": make_user("chef2", structure_id=a, structure_role="manager"),
        "alice": make_user("alice", structure_id=a, structure_role="viewer"),
        "bob": make_user("bob", structure_id=b, structure_role="viewer"),
        "root": make_user("root", is_admin=True),
    }
    db.update_user(ids["alice"], first_name="Alice", last_name="Martin")
    db.update_user(ids["chef"], first_name="Jean", last_name="Chef")
    return ids


def _start(client, uid):
    return client.post(f"/api/admin/users/{uid}/impersonate")


def test_administrateur_se_connecte_en_tant_qu_un_membre_puis_revient(client, club):
    login(client, "chef")
    r = _start(client, club["alice"])
    assert r.status_code == 200, r.text
    me = client.get("/api/auth/me").json()["user"]
    assert me["username"] == "alice" and me["impersonation"]["by"] == "Jean Chef"
    assert me["structure"]["id"] == club["a"] and [s["id"] for s in me["structures"]] == [club["a"]]
    # plus aucun droit d'administration : ceux d'alice
    assert client.get("/api/admin/users").status_code == 403
    r = client.delete("/api/me/impersonation")
    assert r.status_code == 200 and r.json()["user"]["username"] == "chef"
    me = client.get("/api/auth/me").json()["user"]
    assert me["username"] == "chef" and me["impersonation"] is None
    assert client.get("/api/admin/users").status_code == 200


def test_limites_pour_un_administrateur_de_structure(client, club):
    login(client, "chef")
    assert _start(client, club["chef"]).status_code == 422       # soi-même
    assert _start(client, club["chef2"]).status_code == 403      # un autre administrateur
    assert _start(client, club["bob"]).status_code == 404        # autre structure
    assert _start(client, club["root"]).status_code == 404       # super administrateur, hors structure
    db.add_membership(club["root"], club["a"], "viewer", "2026-01-01T00:00:00+00:00")
    assert _start(client, club["root"]).status_code == 403       # super administrateur, même membre
    db.suspend_user(club["alice"], "2026-01-01T00:00:00+00:00", "test")
    assert _start(client, club["alice"]).status_code == 409      # compte suspendu


def test_un_membre_ne_peut_pas(client, club):
    login(client, "alice")
    assert _start(client, club["chef"]).status_code == 403


def test_super_administrateur_y_compris_un_administrateur(client, club):
    login(client, "root")
    assert _start(client, club["chef2"]).status_code == 200
    me = client.get("/api/auth/me").json()["user"]
    assert me["username"] == "chef2" and me["is_admin"] is False and me["role"] == "manager"
    # pas d'enchaînement
    assert _start(client, club["alice"]).status_code == 403


def test_ce_qui_reste_reserve_au_titulaire(client, club):
    login(client, "chef")
    _start(client, club["alice"])
    for method, path, body in (
        ("post", "/api/me/password", {"current_password": "x", "new_password": "Autre-Mot-2026!z"}),
        ("post", "/api/me/totp/setup", None),
        ("get", "/api/me/sessions", None),
        ("get", "/api/me/api-tokens", None),
        ("get", "/api/me/export", None),
        ("put", "/api/me/structure", {"structure_id": club["a"]}),
        ("put", "/api/me/super-mode", {"enabled": True}),
    ):
        r = getattr(client, method)(path, **({"json": body} if body is not None else {}))
        assert r.status_code == 403, (path, r.status_code, r.text)
    # le reste de « Mon compte » reste possible (aider le membre à compléter son profil)
    assert client.patch("/api/me/profile", json={"phone": "0601020304"}).status_code == 200
    assert db.get_user(club["alice"])["phone"] == "06 01 02 03 04"


def test_journal_au_nom_de_l_administrateur(client, club):
    login(client, "chef")
    _start(client, club["alice"])
    client.patch("/api/me/profile", json={"phone": "0601020304"})
    client.delete("/api/me/impersonation")
    rows = db.list_audit(club["a"], None, None, None, 20)
    by_action = {r["action"]: r for r in rows}
    assert by_action["Connexion en tant qu'un membre"]["target"] == "Alice Martin"
    profil = next(r for r in rows if r["route"] == "/api/me/profile")
    assert profil["actor_id"] == club["chef"] and profil["actor_name"] == "Jean Chef (en tant que Alice Martin)"


def test_expiration_et_session_de_l_administrateur_conservee(client, club):
    login(client, "chef")
    _start(client, club["alice"])
    with db.get_conn() as conn:
        conn.execute("UPDATE sessions SET impersonation_expires_at = '2000-01-01T00:00:00+00:00'")
    me = client.get("/api/auth/me").json()["user"]
    assert me["username"] == "chef" and me["impersonation"] is None


def test_mot_de_passe_provisoire_du_membre_ne_bloque_pas(client, club):
    db.update_user(club["alice"], must_change_password=True)
    login(client, "chef")
    _start(client, club["alice"])
    assert client.get("/api/selections").status_code != 403


def test_fin_si_l_administrateur_perd_ses_droits(client, club):
    login(client, "chef")
    _start(client, club["alice"])
    db.set_membership_role(club["chef"], club["a"], "viewer")
    me = client.get("/api/auth/me").json()["user"]
    assert me["username"] == "chef" and me["impersonation"] is None


def test_profil_d_un_compte_partage_reserve_au_titulaire(client, club):
    db.add_membership(club["alice"], club["b"], "viewer", "2026-01-01T00:00:00+00:00")
    login(client, "chef")
    _start(client, club["alice"])
    assert client.patch("/api/me/profile", json={"phone": "0601020304"}).status_code == 403
