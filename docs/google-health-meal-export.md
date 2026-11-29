# Server-side meal export to Google Health

Meals are sent from the backend to the Google Health API (`nutrition-log`) as
soon as they are saved, so a meal logged from Discord or any other client shows
up in Google Health without the phone opening GainLog.

Before this, the only route was phone → Health Connect → Google Health, which
only ran when the GainLog app was opened or its hourly background task fired.

## How it works

- `backend/google_health_nutrition.py` follows the `nutrition_sync_event` feed
  with its own cursor (`google_health_nutrition_export_state`).
- Each exported meal's Google data point name is stored in
  `google_health_nutrition_export`, so edits and deletes can find it.
- Free-text logs cannot be edited in Google Health: an edit deletes the old log
  and creates a new one.
- Create, edit and delete on `/nutrition/` trigger an export after the response.
  The hourly `gainlog-google-health-sync` timer retries anything left pending.
- A meal Google refuses with HTTP 400 is skipped and counted (`skippedMeals`);
  it does not block later meals. Auth and server errors leave meals pending.

## Turning it on

1. Add `GAINLOG_GOOGLE_HEALTH_NUTRITION_EXPORT=1` to `/etc/gainlog.env` and
   restart the `gainlog` service (this also creates the two new tables).
2. Reconnect Google Health (`/integrations/google-health/oauth/start`) and
   approve the new "add nutrition data" permission. The OAuth client's consent
   screen must list `.../auth/googlehealth.nutrition.writeonly`.
3. Prove the write path with one labelled 1 kcal log, then remove it:

   ```
   python -m google_health_nutrition test-meal
   python -m google_health_nutrition delete <name printed above>
   ```

4. Start automatic export. Only meals logged after this point are sent; earlier
   meals already reached Google Health through Health Connect.

   ```
   python -m google_health_nutrition start
   python -m google_health_nutrition status
   ```

Run the commands from the backend directory with the service's environment
loaded. `GET /integrations/google-health/nutrition-export/status` reports the
same progress over the API.

## Known limits

- **Double entries.** While the phone still exports meals to Health Connect,
  every new meal reaches Google Health twice. The app does not yet switch its
  Health Connect meal export off by itself; that is the follow-up change.
  Removing GainLog's nutrition write permission in Health Connect stops the
  doubles in the meantime, but a meal saved in the app then asks for the
  permission again and shows an export error banner.
- No client-supplied id: if the server crashes between Google accepting a log
  and the mapping being saved, that one meal is sent twice.
- Meals saved with a bare date use the same slot times as the phone
  (breakfast 08:00, lunch 12:00, snack 15:00, dinner 18:00), never in the future.
