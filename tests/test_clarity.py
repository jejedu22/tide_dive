"""Tendance de clarté de l'eau aux sites de plongée (houle comparée à sa normale, marée, abri, classement)."""

import math
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest

from app import clarity, db, weather
from tests.conftest import login

NORMALS = {str(m): [math.log(1 * 7), math.log(1 * 7)] for m in range(1, 13)}   # normale : 1 m, 7 s


def sea(height, direction=300, end=None, days=14):
    end = end or date(2026, 7, 20)
    return {(end - timedelta(days=i)).isoformat(): [height, 7.0, direction] for i in range(days)}


def outlook(height, sectors=(), direction=300, day=date(2026, 7, 20)):
    return clarity.day_outlook(sea(height, direction, day), NORMALS, day, list(sectors))


def test_niveaux_selon_la_houle_par_rapport_a_la_normale(monkeypatch):
    monkeypatch.setattr(clarity, "spring_neap", lambda d: 0)
    assert [outlook(h)["level"] for h in (0.4, 1.0, 3.0)] == ["good", "unsure", "risk"]
    assert "plus forte" in outlook(3.0)["reasons"][0] and outlook(3.0)["wave_max_7d"] == 3.0


def test_site_abrite():
    west = outlook(3.0, ["N", "NE", "E"], direction=250)
    assert west["score"] < outlook(3.0, direction=250)["score"] and "site abrité de la plus forte houle" in west["reasons"]
    assert outlook(3.0, ["N", "NE", "E"], direction=10)["score"] == outlook(3.0, direction=10)["score"]
    # marge d'un secteur, y compris autour du nord
    assert clarity.exposed(315, ["N"]) and clarity.exposed(5, ["NE"]) and clarity.exposed(359, ["N"]) and not clarity.exposed(270, ["N"])


def test_vives_eaux_et_mortes_eaux():
    values = {date(2026, 1, 1) + timedelta(days=i): clarity.spring_neap(date(2026, 1, 1) + timedelta(days=i)) for i in range(365)}
    assert abs(sum(values.values()) / 365) < 2 and max(values.values()) > 25 and min(values.values()) < -25


def test_jours_manquants():
    s = sea(1.0)
    s["2026-07-17"] = [None, None, None]
    assert clarity.day_outlook(s, NORMALS, date(2026, 7, 20), []) is None
    assert clarity.monthly_normals(sea(1.0, days=60)) == {}          # pas une année entière
    n = clarity.monthly_normals(sea(1.0, days=800))
    assert len(n) == 12 and n["7"] == pytest.approx([math.log(7), math.log(7)])


def test_zone():
    assert clarity.in_area(48.65, -2.8) and clarity.in_area(43.4, -1.7) and clarity.in_area(51.0, 1.9)
    assert not clarity.in_area(43.2, 5.4) and not clarity.in_area(42.5, 3.1) and not clarity.in_area(16.0, -61.0)


@pytest.fixture()
def club(new_client, make_structure, make_user, monkeypatch):
    a, b = make_structure("Club A"), make_structure("Club B")
    make_user("chef", structure_id=a, structure_role="manager")
    make_user("m1", structure_id=a, structure_role="viewer")
    now = "2026-01-01T00:00:00+00:00"
    ids = {n: db.create_dive_site(s, n, lat, lon, None, now) for n, s, lat, lon in (
        ("Exposé", a, 48.65, -2.80), ("Abrité", a, 48.651, -2.801), ("Marseille", a, 43.2, 5.3), ("Autre club", b, 48.65, -2.8))}
    db.set_dive_site_clarity(ids["Abrité"], exposure="N,NE")
    calls = []
    today = datetime.now(ZoneInfo("Europe/Paris")).date()

    def forecast(cell):
        calls.append(("forecast", cell))
        return sea(3.0, 250, today + timedelta(days=6), 14)
    monkeypatch.setattr(clarity, "fetch_forecast", forecast)
    monkeypatch.setattr(clarity, "fetch_normals", lambda cell: calls.append(("normal", cell)) or NORMALS)
    monkeypatch.setattr(clarity, "_failed", {})
    monkeypatch.setattr(weather, "ENABLED", True)
    return {"a": a, "ids": ids, "calls": calls, "new": new_client, "today": today}


def member(club, name="m1"):
    c = club["new"]()
    login(c, name)
    return c


def test_tableau_des_sites(club):
    c = member(club)
    r = c.get("/api/site-clarity").json()
    assert r["enabled"] and len(r["days"]) == 7 and r["days"][0] == club["today"].isoformat()
    assert [s["name"] for s in r["sites"]] == ["Abrité", "Exposé", "Marseille"]      # pas ceux de l'autre club
    assert all(len(s["days"]) == 7 for s in r["sites"][:2])
    assert r["sites"][2]["days"] == {} and "zone" in r["sites"][2]["reason"]
    # sites voisins : une seule maille, puis tout vient du cache
    c.get("/api/site-clarity")
    assert sorted(k for k, _ in club["calls"]) == ["forecast", "normal"]


def test_clarte_habituelle_change_le_classement_pas_le_niveau(club):
    c = member(club)
    before = {s["name"]: s for s in c.get("/api/site-clarity").json()["sites"]}
    db.set_dive_site_clarity(club["ids"]["Abrité"], clarity="turbid", exposure=None)
    db.set_dive_site_clarity(club["ids"]["Exposé"], clarity="clear")
    after = c.get("/api/site-clarity").json()["sites"]
    assert [s["name"] for s in after][:2] == ["Exposé", "Abrité"]
    assert {d: o["level"] for d, o in after[0]["days"].items()} == {d: o["level"] for d, o in before["Exposé"]["days"].items()}


def test_panne_sans_insister_puis_ancienne_prevision(club, monkeypatch):
    c, tries = member(club), []
    c.get("/api/site-clarity")

    def down(cell):
        tries.append(cell)
        raise OSError("quota")
    monkeypatch.setattr(clarity, "fetch_forecast", down)

    def age(hours):
        with db.get_conn() as conn:
            conn.execute("UPDATE sea_state_cache SET fetched_at = ? WHERE kind = 'forecast'",
                         ((datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat(),))
    age(10)
    assert c.get("/api/site-clarity").json()["sites"][0]["days"]        # prévision de 10 h : encore montrée
    age(48)
    sites = c.get("/api/site-clarity").json()["sites"]
    assert all(not s["days"] and s["reason"] for s in sites) and len(tries) == 1


def test_desactivee(club, monkeypatch):
    c = member(club)
    monkeypatch.setattr(weather, "ENABLED", False)
    assert c.get("/api/site-clarity").json()["sites"] == [] and club["calls"] == []
    monkeypatch.setattr(weather, "ENABLED", True)
    with db.get_conn() as conn:
        conn.execute("UPDATE structures SET disabled_features = 'currents'")
    assert c.get("/api/site-clarity").status_code == 403
    assert club["new"]().get("/api/site-clarity").status_code == 401


def test_reglages_du_site(club):
    c, url = member(club, "chef"), f"/api/admin/dive-sites/{club['ids']['Exposé']}"
    base = {"name": "Exposé", "lat": 48.65, "lon": -2.8}
    r = c.put(url, json={**base, "clarity": "clear", "exposure": ["O", "N", "NO"]}).json()
    assert r["clarity"] == "clear" and r["exposure"] == ["N", "O", "NO"]
    assert c.put(url, json=base).json()["exposure"] == ["N", "O", "NO"]              # absents : inchangés
    r = c.put(url, json={**base, "clarity": None, "exposure": list(clarity.SECTORS)}).json()
    assert r["clarity"] is None and r["exposure"] == []                              # toutes : pas d'abri
    assert c.put(url, json={**base, "clarity": "cristal"}).status_code == 422
    assert c.put(url, json={**base, "exposure": ["X"]}).status_code == 422
    assert member(club).put(url, json=base).status_code == 403
    r = c.post("/api/admin/dive-sites", json={"name": "Neuf", "lat": 48.7, "lon": -2.9, "clarity": "medium"})
    assert r.status_code == 201 and r.json()["clarity"] == "medium"


def test_migration_43(tmp_db):
    from app import migrations
    with db.get_conn() as conn:
        conn.execute("DROP TABLE sea_state_cache")
        conn.execute("ALTER TABLE dive_sites DROP COLUMN exposure")
        for _ in range(2):
            migrations._m043_site_clarity(conn)
        assert {"clarity", "exposure"} <= migrations._columns(conn, "dive_sites")
