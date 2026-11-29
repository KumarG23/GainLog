"""Server-side export of GainLog meals to Google Health (nutrition-log).

Meals reach Google Health straight from the server, so a meal logged from
Discord or any other client appears without the phone having to open GainLog.

The export follows the same ``nutrition_sync_event`` feed the phone uses for
Health Connect, with its own cursor. It is opt-in twice over:

* ``GAINLOG_GOOGLE_HEALTH_NUTRITION_EXPORT=1`` allows it on this host and adds
  the nutrition write scope to the consent screen;
* automatic export only runs after ``start`` has recorded a starting cursor,
  so a single test meal can be verified before every meal is sent.

Free-text ("anonymous food") logs cannot be edited in Google Health, so an
edited meal is deleted and created again. Credentials and provider responses
are never logged or returned.
"""
from __future__ import annotations

import argparse
import json
import logging
import sys
import threading
from datetime import datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

from sqlalchemy import func, text
from sqlmodel import Session, select

try:
    from .google_health import (
        GOOGLE_HEALTH_API,
        GOOGLE_TOKEN_URL,
        GoogleHealthAuthorizationError,
        GoogleHealthDataError,
        _response_json,
        nutrition_export_enabled,
        require_google_health_config,
    )
except ImportError:
    # Production deploys backend/ as a flat module root.
    from google_health import (  # type: ignore[no-redef]
        GOOGLE_HEALTH_API,
        GOOGLE_TOKEN_URL,
        GoogleHealthAuthorizationError,
        GoogleHealthDataError,
        _response_json,
        nutrition_export_enabled,
        require_google_health_config,
    )

logger = logging.getLogger(__name__)

NUTRITION_LOG_ENDPOINT = f"{GOOGLE_HEALTH_API}/users/me/dataTypes/nutrition-log/dataPoints"
LOCAL_ZONE = ZoneInfo("America/New_York")
PAGE_SIZE = 200
LEASE_SECONDS = 300
TEST_MEAL_NAME = "GainLog test meal"

_MEAL_TYPES = {
    "breakfast": "BREAKFAST",
    "lunch": "LUNCH",
    "dinner": "DINNER",
    "snack": "SNACK",
}
# Mirrors the phone's Health Connect mapping for meals saved with a bare date.
_DEFAULT_MEAL_HOURS = {"breakfast": 8, "lunch": 12, "dinner": 18, "snack": 15}
_run_lock = threading.Lock()


class NutritionExportNotStarted(GoogleHealthDataError):
    pass


class NutritionLogRejected(GoogleHealthDataError):
    """Google Health refused one specific log (HTTP 400); retrying cannot help."""

    def __init__(self, message: str, detail: str | None = None):
        super().__init__(message)
        self.detail = detail


def _models():
    try:
        from .main import (
            GoogleHealthConnectionDB,
            GoogleHealthNutritionExportDB,
            GoogleHealthNutritionExportStateDB,
            NutritionSyncEventDB,
        )
    except ImportError:
        from main import (  # type: ignore[no-redef]
            GoogleHealthConnectionDB,
            GoogleHealthNutritionExportDB,
            GoogleHealthNutritionExportStateDB,
            NutritionSyncEventDB,
        )
    return (
        GoogleHealthConnectionDB,
        GoogleHealthNutritionExportDB,
        GoogleHealthNutritionExportStateDB,
        NutritionSyncEventDB,
    )


def _now() -> datetime:
    return datetime.now(timezone.utc)


def meal_start(date_value: str, meal: str, *, now: datetime | None = None) -> datetime:
    """Return the aware local start time for a stored meal date."""
    now = now or _now()
    value = (date_value or "").strip()
    if len(value) == 10:
        try:
            day = datetime.strptime(value, "%Y-%m-%d")
        except ValueError as exc:
            raise GoogleHealthDataError("Meal has an invalid date") from exc
        hour = _DEFAULT_MEAL_HOURS.get((meal or "").lower(), 12)
        start = day.replace(hour=hour, tzinfo=LOCAL_ZONE)
    else:
        try:
            start = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError as exc:
            raise GoogleHealthDataError("Meal has an invalid date") from exc
        if start.tzinfo is None:
            start = start.replace(tzinfo=LOCAL_ZONE)
        elif start.utcoffset() == timedelta(0):
            # A UTC stamp carries no wall-clock offset; show it in local time.
            start = start.astimezone(LOCAL_ZONE)
    # Never send a meal dated in the future (a slot time later today).
    if start > now:
        start = now.astimezone(LOCAL_ZONE)
    return start


def _instant(value: datetime) -> str:
    return value.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _offset(value: datetime) -> str:
    offset = value.utcoffset() or timedelta(0)
    return f"{int(offset.total_seconds())}s"


def _amount(value: Any) -> float:
    try:
        number = float(value or 0)
    except (TypeError, ValueError):
        return 0.0
    return round(number, 2) if number > 0 else 0.0


def build_nutrition_log(entry: dict[str, Any], *, now: datetime | None = None) -> dict[str, Any]:
    """Build the nutrition-log create body for one GainLog meal payload."""
    name = str(entry.get("name") or "").strip()
    if not name:
        raise GoogleHealthDataError("Meal has no name")
    start = meal_start(str(entry.get("date") or ""), str(entry.get("meal") or ""), now=now)
    end = start + timedelta(minutes=1)
    fat = _amount(entry.get("fatG"))
    log: dict[str, Any] = {
        "interval": {
            "startTime": _instant(start),
            "startUtcOffset": _offset(start),
            "endTime": _instant(end),
            "endUtcOffset": _offset(end),
        },
        "foodDisplayName": name[:200],
        "energy": {"kcal": _amount(entry.get("calories"))},
        "energyFromFat": {"kcal": round(fat * 9, 2)},
        "totalCarbohydrate": {"grams": _amount(entry.get("carbsG"))},
        "totalFat": {"grams": fat},
        "nutrients": [
            {"nutrient": "PROTEIN", "quantity": {"grams": _amount(entry.get("proteinG"))}},
        ],
    }
    fiber = _amount(entry.get("fiberG"))
    if fiber > 0:
        log["nutrients"].append(
            {"nutrient": "DIETARY_FIBER", "quantity": {"grams": fiber}}
        )
    meal_type = _MEAL_TYPES.get(str(entry.get("meal") or "").lower())
    if meal_type:
        log["mealType"] = meal_type
    return {"nutritionLog": log}


def _operation_result(response: Any) -> dict[str, Any]:
    """Validate a create/batchDelete Operation without exposing its contents."""
    status = getattr(response, "status_code", None)
    if status in {401, 403}:
        raise GoogleHealthAuthorizationError(
            "Google Health needs to be reconnected with nutrition permission"
        )
    if status == 400:
        code = detail = None
        try:
            error = response.json().get("error", {})
            code = error.get("status")
            detail = error.get("message")
        except Exception:
            pass
        raise NutritionLogRejected(
            f"Google Health rejected the nutrition log ({code or 'HTTP 400'})",
            detail if isinstance(detail, str) else None,
        )
    payload = _response_json(response)
    if payload.get("error"):
        raise GoogleHealthDataError("Google Health rejected the nutrition request")
    if "done" in payload and payload.get("done") is not True:
        raise GoogleHealthDataError("Google Health did not finish the nutrition request")
    result = payload.get("response", payload)
    return result if isinstance(result, dict) else {}


class NutritionLogClient:
    def __init__(self, http: Any, access_token: str):
        self._http = http
        self._headers = {
            "Authorization": f"Bearer {access_token}",
            "Content-Type": "application/json",
        }

    def create(self, body: dict[str, Any]) -> str:
        response = self._http.post(
            NUTRITION_LOG_ENDPOINT, headers=self._headers, json=body, timeout=20,
        )
        name = _operation_result(response).get("name")
        if not isinstance(name, str) or "/dataPoints/" not in name:
            raise GoogleHealthDataError("Google Health returned no nutrition log id")
        return name

    def delete(self, names: list[str]) -> None:
        if not names:
            return
        response = self._http.post(
            f"{NUTRITION_LOG_ENDPOINT}:batchDelete",
            headers=self._headers,
            json={"names": names},
            timeout=20,
        )
        if getattr(response, "status_code", None) == 404:
            # Already removed (for example deleted by hand in Google Health).
            return
        _operation_result(response)


def _client(db: Session, http: Any = None) -> NutritionLogClient:
    if http is None:
        import requests

        http = requests
    connection_model = _models()[0]
    connection = db.get(connection_model, "primary")
    if (
        not connection
        or connection.status != "connected"
        or not connection.encrypted_refresh_token
    ):
        raise GoogleHealthDataError("Google Health is not connected")
    client_id, client_secret, cipher = require_google_health_config()
    refreshed = http.post(
        GOOGLE_TOKEN_URL,
        data={
            "grant_type": "refresh_token",
            "client_id": client_id,
            "client_secret": client_secret,
            "refresh_token": cipher.decrypt(connection.encrypted_refresh_token),
        },
        timeout=15,
    )
    access_token = _response_json(refreshed, authorization=True).get("access_token")
    if not isinstance(access_token, str) or not access_token:
        raise GoogleHealthAuthorizationError(
            "Google Health authorization needs reconnection"
        )
    return NutritionLogClient(http, access_token)


def _require_enabled() -> None:
    if not nutrition_export_enabled():
        raise GoogleHealthDataError("Google Health nutrition export is not enabled")


def _latest_cursor(db: Session) -> int:
    event_model = _models()[3]
    return int(db.exec(select(func.max(event_model.cursor))).one() or 0)


def start_export(db: Session, cursor: int | None = None) -> int:
    """Record where automatic export begins. Earlier meals are not sent."""
    _require_enabled()
    state_model = _models()[2]
    latest = _latest_cursor(db)
    if cursor is None:
        cursor = latest
    if cursor < 0 or cursor > latest:
        raise GoogleHealthDataError("Start cursor is outside the nutrition sync feed")
    state = db.get(state_model, "primary") or state_model()
    state.cursor = cursor
    state.lease_until = None
    state.last_error = None
    db.add(state)
    db.commit()
    return cursor


def export_status(db: Session) -> dict[str, Any]:
    _, export_model, state_model, event_model = _models()
    state = db.get(state_model, "primary")
    pending = 0
    if state is not None:
        pending = int(db.exec(
            select(func.count()).select_from(event_model).where(event_model.cursor > state.cursor)
        ).one() or 0)
    exported = int(db.exec(select(func.count()).select_from(export_model)).one() or 0)
    return {
        "enabled": nutrition_export_enabled(),
        "started": state is not None,
        "cursor": state.cursor if state else None,
        "latest_cursor": _latest_cursor(db),
        "pending_events": pending,
        "exported_meals": exported,
        "skipped_meals": state.skipped_meals if state else 0,
        "last_success_at": state.last_success_at if state else None,
        "last_attempt_at": state.last_attempt_at if state else None,
        "last_error": state.last_error if state else None,
    }


def _acquire_lease(db: Session) -> bool:
    """Single-writer guard across the API process and the hourly timer."""
    now = _now()
    result = db.connection().execute(
        text(
            "UPDATE google_health_nutrition_export_state "
            "SET lease_until = :until, last_attempt_at = :now "
            "WHERE id = 'primary' AND (lease_until IS NULL OR lease_until < :now)"
        ),
        {
            "until": (now + timedelta(seconds=LEASE_SECONDS)).isoformat(),
            "now": now.isoformat(),
        },
    )
    db.commit()
    return result.rowcount == 1


def _release_lease(
    db: Session, *, error: str | None, succeeded: bool, skipped: int = 0,
) -> None:
    state_model = _models()[2]
    state = db.get(state_model, "primary")
    if state is None:
        return
    state.lease_until = None
    state.last_error = error
    state.skipped_meals += skipped
    if succeeded:
        state.last_success_at = _now().isoformat()
    db.add(state)
    db.commit()


def _export_page(
    db: Session, client: NutritionLogClient, cursor: int,
) -> tuple[int, int, int, int, bool]:
    """Export one page of sync events.

    Returns (cursor, written, deleted, skipped, more).
    """
    _, export_model, state_model, event_model = _models()
    rows = db.exec(
        select(event_model)
        .where(event_model.cursor > cursor)
        .order_by(event_model.cursor)
        .limit(PAGE_SIZE + 1)
    ).all()
    has_more = len(rows) > PAGE_SIZE
    page = rows[:PAGE_SIZE]
    if not page:
        return cursor, 0, 0, 0, False

    # Only the newest event per meal matters: create-then-delete inside one
    # page never reaches Google Health at all.
    latest: dict[str, Any] = {}
    for row in page:
        latest[row.entry_id] = row
    written = deleted = skipped = 0
    for row in sorted(latest.values(), key=lambda item: item.cursor):
        mapping = db.get(export_model, row.entry_id)
        if row.operation == "delete":
            if mapping is not None:
                client.delete([mapping.data_point_name])
                db.delete(mapping)
                db.commit()
                deleted += 1
            continue
        if mapping is not None and mapping.exported_cursor >= row.cursor:
            continue  # Already sent by an interrupted earlier run.
        try:
            body = build_nutrition_log(json.loads(row.payload_json or "null") or {})
        except (GoogleHealthDataError, ValueError):
            # A meal that can never be expressed must not block later meals.
            logger.warning("Skipping unexportable meal at sync cursor %s", row.cursor)
            skipped += 1
            continue
        if mapping is not None:
            client.delete([mapping.data_point_name])
            db.delete(mapping)
            db.commit()
        try:
            name = client.create(body)
        except NutritionLogRejected:
            logger.warning("Google Health rejected meal at sync cursor %s", row.cursor)
            skipped += 1
            continue
        db.add(export_model(
            entry_id=row.entry_id,
            data_point_name=name,
            exported_cursor=row.cursor,
            exported_at=_now().isoformat(),
        ))
        db.commit()
        written += 1

    next_cursor = int(page[-1].cursor)
    state = db.get(state_model, "primary")
    state.cursor = next_cursor
    db.add(state)
    db.commit()
    return next_cursor, written, deleted, skipped, has_more


def export_pending_nutrition(db: Session, *, http: Any = None) -> dict[str, Any]:
    """Send every meal change after the export cursor to Google Health."""
    _require_enabled()
    state_model = _models()[2]
    state = db.get(state_model, "primary")
    if state is None:
        raise NutritionExportNotStarted("Google Health nutrition export has not been started")

    totals = {"written": 0, "deleted": 0, "skipped": 0}
    # A change committed while another run holds the lease is picked up by the
    # loop below: after releasing, check once more for anything left behind.
    for _ in range(3):
        with _run_lock:
            if not _acquire_lease(db):
                return {"status": "busy", **totals, "cursor": state.cursor}
            cursor = db.get(state_model, "primary").cursor
            run_skipped = 0
            try:
                if _latest_cursor(db) > cursor:
                    client = _client(db, http)
                    more = True
                    while more:
                        cursor, written, deleted, skipped, more = _export_page(
                            db, client, cursor,
                        )
                        totals["written"] += written
                        totals["deleted"] += deleted
                        totals["skipped"] += skipped
                        run_skipped += skipped
            except Exception as exc:
                db.rollback()
                message = (
                    str(exc) if isinstance(exc, GoogleHealthAuthorizationError)
                    else "Google Health nutrition export failed"
                )
                _release_lease(db, error=message, succeeded=False)
                if isinstance(exc, GoogleHealthDataError):
                    raise
                raise GoogleHealthDataError(message) from exc
            _release_lease(db, error=None, succeeded=True, skipped=run_skipped)
        if _latest_cursor(db) <= cursor:
            break
    return {"status": "ok", **totals, "cursor": cursor}


def run_export_quietly(engine: Any) -> None:
    """Background entry point: never raises, never logs provider data."""
    if not nutrition_export_enabled():
        return
    try:
        with Session(engine) as db:
            export_pending_nutrition(db)
    except NutritionExportNotStarted:
        return
    except Exception as exc:
        logger.warning("Google Health nutrition export failed (%s)", type(exc).__name__)


def create_test_meal(db: Session, *, http: Any = None) -> str:
    """Create one clearly labelled 1 kcal log to prove the write path works."""
    _require_enabled()
    body = build_nutrition_log({
        "date": _now().astimezone(LOCAL_ZONE).isoformat(),
        "meal": "snack",
        "name": TEST_MEAL_NAME,
        # Small non-zero values so every field the export uses is exercised.
        "calories": 1,
        "proteinG": 0.1,
        "carbsG": 0.1,
        "fatG": 0.1,
        "fiberG": 0.1,
    })
    return _client(db, http).create(body)


def delete_data_point(db: Session, name: str, *, http: Any = None) -> None:
    _require_enabled()
    if "/dataTypes/nutrition-log/dataPoints/" not in name:
        raise GoogleHealthDataError("Not a nutrition log data point name")
    _client(db, http).delete([name])


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="GainLog meals to Google Health")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("status")
    commands.add_parser("test-meal")
    delete = commands.add_parser("delete")
    delete.add_argument("name")
    start = commands.add_parser("start")
    start.add_argument("--cursor", type=int, default=None)
    commands.add_parser("run")
    args = parser.parse_args(argv)

    try:
        from .main import engine
    except ImportError:
        from main import engine  # type: ignore[no-redef]

    try:
        with Session(engine) as db:
            if args.command == "status":
                print(json.dumps(export_status(db), indent=2))
            elif args.command == "test-meal":
                print(f"Created test meal: {create_test_meal(db)}")
            elif args.command == "delete":
                delete_data_point(db, args.name)
                print("Deleted.")
            elif args.command == "start":
                print(f"Export starts after cursor {start_export(db, args.cursor)}.")
            elif args.command == "run":
                print(json.dumps(export_pending_nutrition(db)))
        return 0
    except GoogleHealthDataError as exc:
        print(f"Failed: {exc}", file=sys.stderr)
        # Only the synthetic test meal may echo Google's validation message.
        detail = getattr(exc, "detail", None)
        if args.command == "test-meal" and detail:
            print(f"Google said: {detail}", file=sys.stderr)
        return 1
    except Exception as exc:
        print(f"Failed: {type(exc).__name__}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
