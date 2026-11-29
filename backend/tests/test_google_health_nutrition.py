from datetime import datetime, timezone
from urllib.parse import parse_qs, urlparse

import pytest
from cryptography.fernet import Fernet

WRITE_SCOPE = "https://www.googleapis.com/auth/googlehealth.nutrition.writeonly"
ENDPOINT = "https://health.googleapis.com/v4/users/me/dataTypes/nutrition-log/dataPoints"


class _Response:
    def __init__(self, payload, status_code=200):
        self._payload = payload
        self.status_code = status_code
        self.ok = 200 <= status_code < 300

    def json(self):
        return self._payload


class _FakeGoogle:
    """Records nutrition-log calls and hands out sequential data point names."""

    def __init__(self):
        self.created = []
        self.deleted = []
        self.reject_names = set()
        self.fail_next_create = False
        self.token_status = 200
        self.create_status = 200

    def post(self, url, **kwargs):
        if url.endswith("/token"):
            return _Response({"access_token": "fake-access"}, self.token_status)
        assert kwargs["headers"]["Authorization"] == "Bearer fake-access"
        if url == f"{ENDPOINT}:batchDelete":
            self.deleted.extend(kwargs["json"]["names"])
            return _Response({"done": True, "response": {}})
        assert url == ENDPOINT
        log = kwargs["json"]["nutritionLog"]
        if self.create_status != 200:
            return _Response({"error": {"status": "PERMISSION_DENIED"}}, self.create_status)
        if self.fail_next_create:
            self.fail_next_create = False
            return _Response({}, 503)
        if log["foodDisplayName"] in self.reject_names:
            return _Response(
                {"error": {"status": "INVALID_ARGUMENT", "message": "bad field"}}, 400,
            )
        self.created.append(log)
        name = f"users/1/dataTypes/nutrition-log/dataPoints/{len(self.created)}"
        return _Response({"done": True, "response": {"name": name, "nutritionLog": log}})


@pytest.fixture
def google(client, monkeypatch):
    from backend.google_health import TokenCipher
    from backend.main import GoogleHealthConnectionDB, engine
    from sqlmodel import Session

    key = Fernet.generate_key().decode()
    monkeypatch.setenv("GAINLOG_GOOGLE_HEALTH_CLIENT_ID", "fake-client")
    monkeypatch.setenv("GAINLOG_GOOGLE_HEALTH_CLIENT_SECRET", "fake-secret")
    monkeypatch.setenv("GAINLOG_GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY", key)
    monkeypatch.setenv("GAINLOG_GOOGLE_HEALTH_NUTRITION_EXPORT", "1")
    with Session(engine) as db:
        db.add(GoogleHealthConnectionDB(
            encrypted_refresh_token=TokenCipher(key).encrypt("fake-refresh"),
            status="connected",
        ))
        db.commit()
    fake = _FakeGoogle()
    monkeypatch.setattr("requests.post", fake.post)
    return fake


def _meal(name="Chicken rice bowl", **overrides):
    return {
        "date": "2026-11-28T18:35:52.089-05:00",
        "meal": "dinner",
        "name": name,
        "calories": 650,
        "proteinG": 52,
        "carbsG": 70,
        "fatG": 16,
        "fiberG": 6,
        **overrides,
    }


def _start(cursor=None):
    from backend.google_health_nutrition import start_export
    from backend.main import engine
    from sqlmodel import Session

    with Session(engine) as db:
        return start_export(db, cursor)


def test_build_nutrition_log_maps_macros_meal_type_and_local_offset():
    from backend.google_health_nutrition import build_nutrition_log

    log = build_nutrition_log(_meal())["nutritionLog"]

    assert log["interval"] == {
        "startTime": "2026-11-28T23:35:52Z",
        "startUtcOffset": "-18000s",
        "endTime": "2026-11-28T23:36:52Z",
        "endUtcOffset": "-18000s",
    }
    assert log["foodDisplayName"] == "Chicken rice bowl"
    assert log["mealType"] == "DINNER"
    assert log["energy"] == {"kcal": 650}
    assert log["energyFromFat"] == {"kcal": 144}
    assert log["totalCarbohydrate"] == {"grams": 70}
    assert log["totalFat"] == {"grams": 16}
    assert log["nutrients"] == [
        {"nutrient": "PROTEIN", "quantity": {"grams": 52}},
        {"nutrient": "DIETARY_FIBER", "quantity": {"grams": 6}},
    ]


def test_build_nutrition_log_handles_date_only_utc_and_unknown_meal():
    from backend.google_health_nutrition import build_nutrition_log

    now = datetime(2026, 11, 20, tzinfo=timezone.utc)
    date_only = build_nutrition_log(_meal(date="2026-11-15", meal="lunch"), now=now)
    assert date_only["nutritionLog"]["interval"]["startTime"] == "2026-11-15T17:00:00Z"
    assert date_only["nutritionLog"]["interval"]["startUtcOffset"] == "-18000s"

    summer = build_nutrition_log(
        _meal(date="2026-06-15T12:00:00Z", meal="brunch", fiberG=0), now=now,
    )["nutritionLog"]
    assert summer["interval"]["startTime"] == "2026-06-15T12:00:00Z"
    assert summer["interval"]["startUtcOffset"] == "-14400s"
    assert "mealType" not in summer
    assert [item["nutrient"] for item in summer["nutrients"]] == ["PROTEIN"]


def test_build_nutrition_log_never_sends_a_future_meal():
    from backend.google_health_nutrition import build_nutrition_log

    now = datetime(2026, 11, 28, 15, 0, tzinfo=timezone.utc)  # 10:00 local
    log = build_nutrition_log(_meal(date="2026-11-28", meal="dinner"), now=now)

    assert log["nutritionLog"]["interval"]["startTime"] == "2026-11-28T15:00:00Z"


def test_write_scope_is_only_requested_when_export_is_enabled(monkeypatch):
    from backend.google_health import GOOGLE_HEALTH_SCOPES, build_authorization_url

    monkeypatch.delenv("GAINLOG_GOOGLE_HEALTH_NUTRITION_EXPORT", raising=False)
    url, _ = build_authorization_url("state", "client-id")
    assert parse_qs(urlparse(url).query)["scope"][0].split() == list(GOOGLE_HEALTH_SCOPES)

    monkeypatch.setenv("GAINLOG_GOOGLE_HEALTH_NUTRITION_EXPORT", "1")
    url, _ = build_authorization_url("state", "client-id")
    assert parse_qs(urlparse(url).query)["scope"][0].split() == [
        *GOOGLE_HEALTH_SCOPES, WRITE_SCOPE,
    ]


def test_meals_are_not_exported_until_started(client, google):
    assert client.post("/nutrition/", json=_meal()).status_code == 201

    assert google.created == []
    status = client.get("/integrations/google-health/nutrition-export/status").json()
    assert status["enabled"] is True
    assert status["started"] is False


def test_export_is_off_without_the_host_flag(client, google, monkeypatch):
    _start()
    monkeypatch.delenv("GAINLOG_GOOGLE_HEALTH_NUTRITION_EXPORT")

    assert client.post("/nutrition/", json=_meal()).status_code == 201

    assert google.created == []


def test_start_skips_history_and_new_meal_is_pushed_on_save(client, google):
    client.post("/nutrition/", json=_meal("Old breakfast"))
    _start()

    created = client.post("/nutrition/", json=_meal("New dinner"))

    assert created.status_code == 201
    assert [log["foodDisplayName"] for log in google.created] == ["New dinner"]
    status = client.get("/integrations/google-health/nutrition-export/status").json()
    assert status["pendingEvents"] == 0
    assert status["exportedMeals"] == 1
    assert status["lastError"] is None
    assert status["lastSuccessAt"]


def test_edit_replaces_and_delete_removes_the_google_health_log(client, google):
    _start()
    entry_id = client.post("/nutrition/", json=_meal()).json()["id"]

    assert client.patch(f"/nutrition/{entry_id}", json={"calories": 700}).status_code == 200
    assert google.deleted == ["users/1/dataTypes/nutrition-log/dataPoints/1"]
    assert [log["energy"]["kcal"] for log in google.created] == [650, 700]

    assert client.delete(f"/nutrition/{entry_id}").status_code == 204
    assert google.deleted[-1] == "users/1/dataTypes/nutrition-log/dataPoints/2"
    status = client.get("/integrations/google-health/nutrition-export/status").json()
    assert status["exportedMeals"] == 0


def test_tag_only_edit_does_not_touch_google_health(client, google):
    _start()
    entry_id = client.post("/nutrition/", json=_meal()).json()["id"]

    client.patch(f"/nutrition/{entry_id}", json={"tags": []})

    assert len(google.created) == 1
    assert google.deleted == []


def test_failed_push_is_retried_without_duplicates(client, google):
    from backend.google_health_nutrition import export_pending_nutrition
    from backend.main import engine
    from sqlmodel import Session

    _start()
    client.post("/nutrition/", json=_meal("First"))
    google.fail_next_create = True
    assert client.post("/nutrition/", json=_meal("Second")).status_code == 201
    status = client.get("/integrations/google-health/nutrition-export/status").json()
    assert status["pendingEvents"] == 1
    assert status["lastError"] == "Google Health nutrition export failed"

    with Session(engine) as db:
        result = export_pending_nutrition(db)

    assert result["written"] == 1
    assert [log["foodDisplayName"] for log in google.created] == ["First", "Second"]


def test_rejected_meal_is_skipped_and_does_not_block_later_meals(client, google):
    _start()
    google.reject_names = {"Bad meal"}

    client.post("/nutrition/", json=_meal("Bad meal"))
    client.post("/nutrition/", json=_meal("Good meal"))

    assert [log["foodDisplayName"] for log in google.created] == ["Good meal"]
    status = client.get("/integrations/google-health/nutrition-export/status").json()
    assert status["pendingEvents"] == 0
    assert status["skippedMeals"] == 1
    assert status["lastError"] is None


def test_missing_write_permission_reports_reconnect_and_keeps_meal_pending(client, google):
    _start()
    google.create_status = 403

    assert client.post("/nutrition/", json=_meal()).status_code == 201

    status = client.get("/integrations/google-health/nutrition-export/status").json()
    assert status["pendingEvents"] == 1
    assert status["lastError"] == (
        "Google Health needs to be reconnected with nutrition permission"
    )


def test_test_meal_and_delete_round_trip(client, google):
    from backend.google_health_nutrition import create_test_meal, delete_data_point
    from backend.main import engine
    from sqlmodel import Session

    with Session(engine) as db:
        name = create_test_meal(db)
        delete_data_point(db, name)

    assert google.created[0]["foodDisplayName"] == "GainLog test meal"
    assert google.deleted == [name]


def test_hourly_sync_entry_point_runs_the_export_safety_net(client, google, monkeypatch):
    from backend import google_health_sync

    _start()
    google.fail_next_create = True
    client.post("/nutrition/", json=_meal("Retried by timer"))
    monkeypatch.setattr(
        google_health_sync, "sync_google_health",
        lambda db: {"synced_days": 0, "start_date": "a", "end_date": "b"},
    )

    assert google_health_sync.main() == 0
    assert [log["foodDisplayName"] for log in google.created] == ["Retried by timer"]
