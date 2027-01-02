"""Contrôle de santé rapide : années disponibles par sondes d'index, validations gardées tant que les données
de l'année ne changent pas."""

from datetime import datetime, timedelta, timezone

from app import checks, db, health
from tests import synthetic


def _port():
    return db.create_port("Binic", 48.6, -2.82, "Europe/Paris", 6.0, True, None)


def _year(port, year, heights=True):
    ts, h = synthetic.year_series(year)
    rows = [(t.isoformat(), float(x) + 6) for t, x in zip(ts, h)][::36] if heights else []
    db.replace_year(port, year, rows, synthetic.year_extrema(year), synthetic.year_sun(year), model="TEST")


def test_annees_disponibles(tmp_db):
    port = _port()
    assert db.years_available(port) == []
    for y in (2024, 2026):                       # un trou en 2025
        _year(port, y)
    assert db.years_available(port) == [2024, 2026]
    with db.get_conn() as conn:
        expected = [r[0] for r in conn.execute(
            "SELECT DISTINCT CAST(substr(ts_utc, 1, 4) AS INTEGER) FROM tide_heights WHERE port_id = ? ORDER BY 1",
            (port,))]
    assert db.years_available(port) == expected


def test_validation_gardee_puis_refaite(tmp_db, monkeypatch):
    port = _port()
    _year(port, 2026)
    calls = []
    real = checks.validate_stored_year
    monkeypatch.setattr(checks, "validate_stored_year", lambda p, y: calls.append((p, y)) or real(p, y))
    checks._STORED_CACHE.clear()
    first = checks.validate_stored_year_cached(port, 2026)
    assert checks.validate_stored_year_cached(port, 2026) is first and len(calls) == 1      # inchangé : en cache
    with db.get_conn() as conn:                                                             # une étale modifiée
        conn.execute("UPDATE tide_extrema SET height_m = height_m + 0.5 WHERE rowid = "
                     "(SELECT MIN(rowid) FROM tide_extrema WHERE port_id = ?)", (port,))
    checks.validate_stored_year_cached(port, 2026)
    assert len(calls) == 2
    _year(port, 2026)                                                                       # année recalculée
    checks.validate_stored_year_cached(port, 2026)
    assert len(calls) == 3


def test_annees_par_port_sans_tout_relire(tmp_db):
    a, b = _port(), db.create_port("Erquy", 48.63, -2.46, "Europe/Paris", 6.0, True, None)
    vide = db.create_port("Dahouët", 48.58, -2.57, "Europe/Paris", 6.0, True, None)
    for y in (2024, 2026):                       # un trou en 2025
        _year(a, y)
    _year(b, 2026)
    with db.get_conn() as conn:
        expected = {}
        for r in conn.execute("SELECT DISTINCT port_id, CAST(substr(ts_utc, 1, 4) AS INTEGER) AS y FROM tide_extrema "
                              "ORDER BY 1, 2"):
            expected.setdefault(r["port_id"], []).append(r["y"])
    assert db.years_by_port() == expected and vide not in expected
    assert db.years_by_port(a) == {a: expected[a]} and db.years_by_port(vide) == {}


def test_la_page_reprend_le_controle_de_la_nuit(tmp_db, monkeypatch):
    now = datetime(2026, 6, 1, 7, tzinfo=timezone.utc)
    port = _port()
    _year(port, 2026)
    with db.get_conn() as conn:
        conn.execute("UPDATE tide_extrema SET kind = 'PM' WHERE port_id = ?", (port,))
    keys = lambda **kw: {p.key for p in health.collect(**kw)}  # noqa: E731
    bad = f"inconsistent:{port}:2026"
    checks._STORED_CACHE.clear()
    assert "consistency-never" in keys(now=now, deep=False)
    assert bad in keys(now=now)                                                  # contrôle de la nuit : complet
    real = checks.validate_stored_year
    monkeypatch.setattr(checks, "validate_stored_year", lambda *a: 1 / 0)        # la page ne relit pas les marées
    checks._STORED_CACHE.clear()
    assert bad in keys(now=now, deep=False) and "consistency-never" not in keys(now=now, deep=False)
    assert "consistency-old" in keys(now=now + timedelta(days=5), deep=False)
    _year(port, 2026)                                                            # recalculée : erreur levée
    later = (datetime.now(timezone.utc) + timedelta(minutes=1)).isoformat()
    with db.get_conn() as conn:
        conn.execute("UPDATE computed_years SET computed_at = ?", (later,))
    assert bad not in keys(now=now, deep=False)
    monkeypatch.setattr(checks, "validate_stored_year", real)
    assert bad not in keys(now=now)
