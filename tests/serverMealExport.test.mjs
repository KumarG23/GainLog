import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  fetchServerMealExportActive,
  isServerMealExportActive,
} from '../utils/healthConnectNutrition.ts';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const response = (status, body) => async () => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

test('server meal export is active only when enabled and started', () => {
  assert.equal(isServerMealExportActive({ enabled: true, started: true }), true);
  assert.equal(isServerMealExportActive({ enabled: true, started: false }), false);
  assert.equal(isServerMealExportActive({ enabled: false, started: true }), false);
  assert.equal(isServerMealExportActive({ enabled: 'true', started: 1 }), false);
  assert.equal(isServerMealExportActive(null), false);
  assert.equal(isServerMealExportActive('yes'), false);
});

test('status check reads the server answer', async () => {
  assert.equal(await fetchServerMealExportActive(response(200, { enabled: true, started: true })), true);
  assert.equal(await fetchServerMealExportActive(response(200, { enabled: true, started: false })), false);
});

test('a server without the endpoint keeps the Health Connect export', async () => {
  assert.equal(await fetchServerMealExportActive(response(404, { detail: 'Not Found' })), false);
});

test('an unreachable or failing server never guesses', async () => {
  await assert.rejects(fetchServerMealExportActive(response(503, {})), /status check failed: 503/);
  await assert.rejects(
    fetchServerMealExportActive(async () => { throw new Error('Network request failed'); }),
    /Network request failed/,
  );
});

test('every Health Connect meal write path checks the server first', () => {
  const lane = read('../utils/healthConnectNutritionAutoSync.native.ts');
  const body = name => {
    const start = lane.indexOf(name);
    assert.notEqual(start, -1, name);
    return lane.slice(start, lane.indexOf('\n}\n', start));
  };
  const incremental = body('async function runIncremental');
  assert.ok(
    incremental.indexOf('serverMealExportActive()') < incremental.indexOf('reconcileIncrementalNutrition('),
  );
  const onSave = body('export async function exportNutritionChangesToHealthConnect');
  assert.ok(onSave.indexOf('serverMealExportActive()') < onSave.indexOf('requestNutritionWriteAccess()'));
  const repair = body('export async function repairAllNutritionToHealthConnect');
  assert.ok(repair.indexOf('serverMealExportActive()') < repair.indexOf('reconcileFullNutritionRepair('));
});
