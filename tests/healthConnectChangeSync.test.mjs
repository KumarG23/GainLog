import test from 'node:test';
import assert from 'node:assert/strict';
import * as healthConnectChangeSync from '../utils/healthConnectChangeSync.ts';

import {
  bootstrapHealthConnectChangeSync,
  buildHealthConnectWeightReconcilePayload,
  createSerialTaskRunner,
  HealthConnectRecordIndex,
  HealthConnectRepairRequiredError,
  indexHealthConnectRecords,
  indexHealthConnectWeightRecords,
  loadHealthConnectSyncState,
  parseHealthConnectSyncState,
  planHealthConnectChangePage,
  prepareHealthConnectWeightReconciliation,
  reconcileHealthConnectChangePages,
  runHealthConnectChangeSync,
  serializeHealthConnectSyncState,
  stampHealthConnectRecordType,
} from '../utils/healthConnectChangeSync.ts';

const index = records => HealthConnectRecordIndex.fromEntries(Object.entries(records));
const plain = recordIndex => Object.fromEntries(recordIndex.entries());
const state = (changesToken, records = {}) => ({ changesToken, records: index(records) });
const plainState = value => ({ changesToken: value.changesToken, records: plain(value.records) });

test('change page plans old and new dates while updating the durable record index', () => {
  const before = state('token-1', {
    moved: { recordType: 'Steps', dates: ['2026-08-24'] },
    removed: { recordType: 'Weight', dates: ['2026-08-23'] },
  });
  const plan = planHealthConnectChangePage(before, {
    upsertionChanges: [{
      record: {
        recordType: 'Steps',
        startTime: '2026-08-25T23:30:00-04:00',
        endTime: '2026-08-26T00:15:00-04:00',
        metadata: { id: 'moved' },
      },
    }],
    deletionChanges: [{ recordId: 'removed' }],
    nextChangesToken: 'token-2',
    changesTokenExpired: false,
    hasMore: false,
  });

  assert.deepEqual(plan.changedDates, [
    '2026-08-23',
    '2026-08-24',
    '2026-08-25',
    '2026-08-26',
  ]);
  assert.deepEqual(plan.deletedWeightRecordIds, ['removed']);
  assert.equal(plan.requiresRepair, false);
  assert.deepEqual(plainState(plan.nextState), {
    changesToken: 'token-2',
    records: {
      moved: { recordType: 'Steps', dates: ['2026-08-25', '2026-08-26'] },
    },
  });
  // The trusted input state is untouched until the caller saves the plan.
  assert.deepEqual(plainState(before), {
    changesToken: 'token-1',
    records: {
      moved: { recordType: 'Steps', dates: ['2026-08-24'] },
      removed: { recordType: 'Weight', dates: ['2026-08-23'] },
    },
  });
});


test('expired change tokens preserve the last trusted state and require repair', () => {
  const trusted = state('expired-token', {
    existing: { recordType: 'Weight', dates: ['2026-08-20'] },
  });
  const plan = planHealthConnectChangePage(trusted, {
    upsertionChanges: [{
      record: {
        recordType: 'Weight',
        time: '2026-08-26T07:30:00-04:00',
        metadata: { id: 'new-weight' },
      },
    }],
    deletionChanges: [{ recordId: 'existing' }],
    nextChangesToken: 'untrusted-token',
    changesTokenExpired: true,
    hasMore: false,
  });

  assert.equal(plan.requiresRepair, true);
  assert.deepEqual(plan.changedDates, []);
  assert.deepEqual(plan.deletedWeightRecordIds, []);
  assert.equal(plan.nextState, trusted);
});


test('durable state parser rejects corrupt or incompatible cursor state', () => {
  const valid = JSON.stringify({
    version: 1,
    changesToken: 'token-1',
    records: {
      weight: { recordType: 'Weight', dates: ['2026-08-26'] },
    },
  });

  assert.deepEqual(plainState(parseHealthConnectSyncState(valid)), {
    changesToken: 'token-1',
    records: JSON.parse(valid).records,
  });
  assert.equal(parseHealthConnectSyncState(null), null);
  assert.equal(parseHealthConnectSyncState('{bad json'), null);
  assert.equal(parseHealthConnectSyncState(JSON.stringify({
    version: 2,
    changesToken: 'token-1',
    records: {},
  })), null);
  assert.equal(parseHealthConnectSyncState(JSON.stringify({
    version: 1,
    changesToken: '',
    records: {},
  })), null);
  assert.equal(parseHealthConnectSyncState(JSON.stringify({
    version: 1,
    changesToken: 'token-1',
    records: { broken: { recordType: '', dates: ['not-a-date'] } },
  })), null);
});


test('persisted corrupt state requires repair instead of silent bootstrap', () => {
  assert.equal(loadHealthConnectSyncState(null), null);
  assert.throws(
    () => loadHealthConnectSyncState('{"version":1,"changesToken":"broken"}'),
    HealthConnectRepairRequiredError,
  );
});


test('failed server reconciliation never advances the durable change token', async () => {
  const saved = [];
  const initialState = state('token-1');

  await assert.rejects(
    reconcileHealthConnectChangePages({
      initialState,
      fetchPage: async () => ({
        upsertionChanges: [{
          record: {
            recordType: 'Steps',
            startTime: '2026-08-26T08:00:00-04:00',
            endTime: '2026-08-26T09:00:00-04:00',
            metadata: { id: 'steps-1' },
          },
        }],
        deletionChanges: [],
        nextChangesToken: 'token-2',
        changesTokenExpired: false,
        hasMore: false,
      }),
      reconcileDates: async () => {
        throw new Error('server unavailable');
      },
      deleteWeightRecords: async () => {},
      saveState: async state => saved.push(state),
    }),
    /server unavailable/,
  );

  assert.deepEqual(saved, []);
});


test('successful pages apply remote effects before saving each page token', async () => {
  const events = [];
  const pages = {
    'token-1': {
      upsertionChanges: [],
      deletionChanges: [{ recordId: 'weight-1' }],
      nextChangesToken: 'token-2',
      changesTokenExpired: false,
      hasMore: true,
    },
    'token-2': {
      upsertionChanges: [{
        record: {
          recordType: 'Steps',
          startTime: '2026-08-26T08:00:00-04:00',
          endTime: '2026-08-26T09:00:00-04:00',
          metadata: { id: 'steps-1' },
        },
      }],
      deletionChanges: [],
      nextChangesToken: 'token-3',
      changesTokenExpired: false,
      hasMore: false,
    },
  };

  const result = await reconcileHealthConnectChangePages({
    initialState: state('token-1', {
      'weight-1': { recordType: 'Weight', dates: ['2026-08-23'] },
    }),
    fetchPage: async token => {
      events.push(`fetch:${token}`);
      return pages[token];
    },
    deleteWeightRecords: async ids => events.push(`delete:${ids.join(',')}`),
    reconcileDates: async dates => events.push(`reconcile:${dates.join(',')}`),
    saveState: async state => events.push(`save:${state.changesToken}`),
  });

  assert.deepEqual(events, [
    'fetch:token-1',
    'delete:weight-1',
    'reconcile:2026-08-23',
    'save:token-2',
    'fetch:token-2',
    'reconcile:2026-08-26',
    'save:token-3',
  ]);
  assert.equal(result.pages, 2);
  assert.equal(result.reconciledDates, 2);
  assert.equal(result.deletedWeightRecords, 1);
  assert.equal(result.state.changesToken, 'token-3');
});


test('unknown tombstones require repair without saving an untrusted token', async () => {
  const events = [];

  await assert.rejects(
    reconcileHealthConnectChangePages({
      initialState: state('token-1'),
      fetchPage: async () => ({
        upsertionChanges: [],
        deletionChanges: [{ recordId: 'unknown-record' }],
        nextChangesToken: 'token-2',
        changesTokenExpired: false,
        hasMore: false,
      }),
      deleteWeightRecords: async () => events.push('delete'),
      reconcileDates: async () => events.push('reconcile'),
      saveState: async () => events.push('save'),
    }),
    error => error instanceof HealthConnectRepairRequiredError,
  );

  assert.deepEqual(events, []);
});


test('change reconciliation stops after the page safety limit', async () => {
  let fetches = 0;
  let saves = 0;

  await assert.rejects(
    reconcileHealthConnectChangePages({
      initialState: state('token-0'),
      fetchPage: async () => {
        fetches += 1;
        return {
          upsertionChanges: [],
          deletionChanges: [],
          nextChangesToken: `token-${fetches}`,
          changesTokenExpired: false,
          hasMore: fetches <= 1_000,
        };
      },
      deleteWeightRecords: async () => {},
      reconcileDates: async () => {},
      saveState: async () => { saves += 1; },
    }),
    /page safety limit/,
  );

  assert.equal(fetches, 1_000);
  assert.equal(saves, 1_000);
});


test('bootstrap mints its token before baseline reconciliation and saves last', async () => {
  const events = [];
  let savedState = null;

  const result = await bootstrapHealthConnectChangeSync({
    fetchInitialPage: async () => {
      events.push('mint');
      return {
        upsertionChanges: [{
          record: {
            recordType: 'Steps',
            startTime: '2026-08-26T08:00:00-04:00',
            endTime: '2026-08-26T09:00:00-04:00',
            metadata: { id: 'steps-1' },
          },
        }],
        deletionChanges: [],
        nextChangesToken: 'token-1',
        changesTokenExpired: false,
        hasMore: false,
      };
    },
    reconcileBaseline: async () => {
      events.push('baseline');
      return index({
        'weight-1': { recordType: 'Weight', dates: ['2026-08-25'] },
      });
    },
    deleteWeightRecords: async ids => events.push(`delete:${ids.join(',')}`),
    reconcileDates: async dates => events.push(`reconcile:${dates.join(',')}`),
    saveState: async state => {
      events.push(`save:${state.changesToken}`);
      savedState = state;
    },
  });

  assert.deepEqual(events, [
    'mint',
    'baseline',
    'reconcile:2026-08-26',
    'save:token-1',
  ]);
  assert.equal(result.pages, 1);
  assert.deepEqual(plain(savedState.records), {
    'weight-1': { recordType: 'Weight', dates: ['2026-08-25'] },
    'steps-1': { recordType: 'Steps', dates: ['2026-08-26'] },
  });
});


test('authoritative repair baseline consumes a concurrent unknown tombstone', async () => {
  const events = [];

  const result = await bootstrapHealthConnectChangeSync({
    fetchInitialPage: async () => ({
      upsertionChanges: [],
      deletionChanges: [{ recordId: 'deleted-during-repair' }],
      nextChangesToken: 'token-after-repair',
      changesTokenExpired: false,
      hasMore: false,
    }),
    reconcileBaseline: async () => {
      events.push('baseline');
      return index({});
    },
    allowUnknownTombstonesAfterBaseline: true,
    deleteWeightRecords: async () => events.push('delete'),
    reconcileDates: async () => events.push('reconcile'),
    saveState: async state => events.push(`save:${state.changesToken}`),
  });

  assert.deepEqual(events, ['baseline', 'save:token-after-repair']);
  assert.equal(result.state.changesToken, 'token-after-repair');
});


test('baseline record indexing deduplicates overlapping record reads', () => {
  const baseline = indexHealthConnectRecords([
    {
      recordType: 'SleepSession',
      startTime: '2026-08-25T22:30:00-04:00',
      endTime: '2026-08-26T06:30:00-04:00',
      metadata: { id: 'sleep-1' },
    },
    {
      recordType: 'SleepSession',
      startTime: '2026-08-25T22:30:00-04:00',
      endTime: '2026-08-26T06:30:00-04:00',
      metadata: { id: 'sleep-1' },
    },
    {
      recordType: 'Weight',
      time: '2026-08-26T07:15:00-04:00',
      metadata: { id: 'weight-1' },
    },
  ]);

  assert.deepEqual(plain(baseline), {
    'sleep-1': {
      recordType: 'SleepSession',
      dates: ['2026-08-25', '2026-08-26'],
    },
    'weight-1': {
      recordType: 'Weight',
      dates: ['2026-08-26'],
    },
  });
});


test('valid persisted state uses incremental changes without rebootstrap', async () => {
  const events = [];

  const result = await runHealthConnectChangeSync({
    currentState: state('token-1'),
    fetchInitialPage: async () => {
      events.push('mint');
      throw new Error('must not mint');
    },
    reconcileBaseline: async () => {
      events.push('baseline');
      return index({});
    },
    fetchPage: async token => {
      events.push(`fetch:${token}`);
      return {
        upsertionChanges: [],
        deletionChanges: [],
        nextChangesToken: 'token-2',
        changesTokenExpired: false,
        hasMore: false,
      };
    },
    deleteWeightRecords: async () => {},
    reconcileDates: async () => {},
    saveState: async state => events.push(`save:${state.changesToken}`),
  });

  assert.deepEqual(events, ['fetch:token-1', 'save:token-2']);
  assert.equal(result.state.changesToken, 'token-2');
});


test('bootstrap continues through additional change pages', async () => {
  const saved = [];
  let fetches = 0;

  const result = await bootstrapHealthConnectChangeSync({
    fetchInitialPage: async () => ({
      upsertionChanges: [],
      deletionChanges: [],
      nextChangesToken: 'token-1',
      changesTokenExpired: false,
      hasMore: true,
    }),
    reconcileBaseline: async () => index({}),
    fetchPage: async token => {
      fetches += 1;
      assert.equal(token, 'token-1');
      return {
        upsertionChanges: [],
        deletionChanges: [],
        nextChangesToken: 'token-2',
        changesTokenExpired: false,
        hasMore: false,
      };
    },
    reconcileDates: async () => {},
    deleteWeightRecords: async () => {},
    saveState: async state => saved.push(state.changesToken),
  });

  assert.equal(fetches, 1);
  assert.deepEqual(saved, ['token-1', 'token-2']);
  assert.equal(result.pages, 2);
  assert.equal(result.state.changesToken, 'token-2');
});


test('forced repair ignores the persisted token and bootstraps a replacement state', async () => {
  const events = [];

  const result = await runHealthConnectChangeSync({
    currentState: state('expired-token'),
    forceBootstrap: true,
    fetchInitialPage: async () => {
      events.push('mint');
      return {
        upsertionChanges: [],
        deletionChanges: [],
        nextChangesToken: 'fresh-token',
        changesTokenExpired: false,
        hasMore: false,
      };
    },
    reconcileBaseline: async () => {
      events.push('repair');
      return index({});
    },
    fetchPage: async token => {
      events.push(`stale:${token}`);
      throw new Error('must not read the expired token');
    },
    reconcileDates: async () => {},
    deleteWeightRecords: async () => {},
    saveState: async state => events.push(`save:${state.changesToken}`),
  });

  assert.deepEqual(events, ['mint', 'repair', 'save:fresh-token']);
  assert.equal(result.state.changesToken, 'fresh-token');
});


test('weight repair payload retains only Health Connect weight identities', () => {
  assert.deepEqual(buildHealthConnectWeightReconcilePayload(
    index({
      'weight-2': { recordType: 'Weight', dates: ['2026-08-22'] },
      'steps-1': { recordType: 'Steps', dates: ['2026-08-21'] },
      'weight-1': { recordType: 'Weight', dates: ['2026-08-21'] },
    }),
    '2026-08-21T04:00:00.000Z',
    '2026-08-23T04:00:00.000Z',
    2,
  ), {
    startTime: '2026-08-21T04:00:00.000Z',
    endTime: '2026-08-23T04:00:00.000Z',
    observedRecordCount: 2,
    sourceRecordIds: [
      'health-connect:weight:weight-1',
      'health-connect:weight:weight-2',
    ],
  });
});


test('raw weight baselines are indexed with the Weight discriminator', () => {
  const weightIndex = indexHealthConnectWeightRecords([{
    metadata: { id: 'renpho-weight-1' },
    time: '2026-08-26T07:00:00-04:00',
  }]);

  assert.deepEqual(plain(weightIndex), {
    'renpho-weight-1': {
      recordType: 'Weight',
      dates: ['2026-08-26'],
    },
  });
  assert.deepEqual(buildHealthConnectWeightReconcilePayload(
    weightIndex,
    '2026-08-26T04:00:00.000Z',
    '2026-08-27T04:00:00.000Z',
    1,
  ).sourceRecordIds, ['health-connect:weight:renpho-weight-1']);
});


test('read-record baselines are stamped and survive a durable state round trip', () => {
  const records = stampHealthConnectRecordType('Weight', [{
    metadata: { id: 'renpho-weight-1' },
    time: '2026-08-26T07:00:00-04:00',
  }]);
  const stamped = {
    changesToken: 'token-1',
    records: indexHealthConnectRecords(records),
  };

  assert.deepEqual(
    plainState(parseHealthConnectSyncState(serializeHealthConnectSyncState(stamped))),
    plainState(stamped),
  );
});


test('an observed weight without an id cannot authorize destructive reconciliation', () => {
  const identified = {
    metadata: { id: 'renpho-weight-1' },
    time: '2026-08-26T07:00:00-04:00',
  };
  const prepared = prepareHealthConnectWeightReconciliation(
    [identified, {
      metadata: {},
      time: '2026-08-26T07:01:00-04:00',
    }],
    '2026-08-26T04:00:00.000Z',
    '2026-08-27T04:00:00.000Z',
  );

  assert.deepEqual(prepared.records, [identified]);
  assert.deepEqual(prepared.payload, {
    startTime: '2026-08-26T04:00:00.000Z',
    endTime: '2026-08-27T04:00:00.000Z',
    observedRecordCount: 2,
    sourceRecordIds: ['health-connect:weight:renpho-weight-1'],
  });
});


test('repair-required foreground sync retries once with a bounded authoritative repair', async () => {
  const calls = [];
  const result = await healthConnectChangeSync.runHealthConnectRepairFallback(
    { repairIfRequired: true, days: 2 },
    async options => {
      calls.push(options);
      if (calls.length === 1) throw new HealthConnectRepairRequiredError();
      return 'repaired';
    },
  );

  assert.equal(result, 'repaired');
  assert.deepEqual(calls, [
    { repairIfRequired: true, days: 2 },
    { repairIfRequired: false, repair: true, days: 90 },
  ]);
});


test('serial task runner queues repair behind an active automatic sync', async () => {
  const events = [];
  let releaseAutomatic;
  const automaticGate = new Promise(resolve => { releaseAutomatic = resolve; });
  const runSerially = createSerialTaskRunner(async name => {
    events.push(`start:${name}`);
    if (name === 'automatic') await automaticGate;
    events.push(`finish:${name}`);
    return name;
  });

  const automatic = runSerially('automatic');
  await Promise.resolve();
  const repair = runSerially('repair');
  await Promise.resolve();

  assert.deepEqual(events, ['start:automatic']);
  releaseAutomatic();
  assert.deepEqual(await Promise.all([automatic, repair]), ['automatic', 'repair']);
  assert.deepEqual(events, [
    'start:automatic',
    'finish:automatic',
    'start:repair',
    'finish:repair',
  ]);
});


// --- Hermes object-property cap (RangeError: Property storage exceeds 196607 properties) ---
// Node/V8 has no such cap, so these tests assert the structural invariant that
// keeps Hermes safe: no Map, keyed object or array ever holds the whole index.
const HERMES_PROPERTY_CAP = 196_607;
const syntheticId = n => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const syntheticEntry = n => ({
  recordType: ['Steps', 'Distance', 'ActiveCaloriesBurned', 'TotalCaloriesBurned'][n % 4],
  dates: [`2026-${String(6 + (n % 6)).padStart(2, '0')}-${String(1 + (n % 28)).padStart(2, '0')}`],
});
const largeState = (count, changesToken = 'token-large') => ({
  changesToken,
  records: HealthConnectRecordIndex.fromEntries(
    Array.from({ length: count }, (_, n) => [syntheticId(n), syntheticEntry(n)]),
  ),
});
const legacyV1File = (count, changesToken) => {
  const records = {};
  for (let n = 0; n < count; n += 1) records[syntheticId(n)] = syntheticEntry(n);
  return JSON.stringify({ version: 1, changesToken, records });
};
const assertBoundedShards = (recordIndex, serialized) => {
  for (const shard of recordIndex.shards) {
    assert.ok(shard.size < HERMES_PROPERTY_CAP / 8, `shard holds ${shard.size} records`);
  }
  if (serialized) {
    const file = JSON.parse(serialized);
    assert.equal(file.version, 3);
    assert.equal(Object.keys(file).length, 3);
    for (const rows of file.shards) assert.ok(rows.length < HERMES_PROPERTY_CAP / 8);
  }
};
const weighInPage = (changesToken, nextChangesToken, extraSteps) => ({
  upsertionChanges: [
    {
      record: {
        recordType: 'Weight',
        time: '2026-11-29T07:05:00-05:00',
        metadata: { id: 'renpho-2026-11-29' },
      },
    },
    ...Array.from({ length: extraSteps }, (_, n) => ({
      record: {
        recordType: 'Steps',
        startTime: '2026-11-29T08:00:00-05:00',
        endTime: '2026-11-29T08:15:00-05:00',
        metadata: { id: `steps-new-${changesToken}-${n}` },
      },
    })),
  ],
  deletionChanges: [],
  nextChangesToken,
  changesTokenExpired: false,
  hasMore: false,
});

test('a record index twice the Hermes property cap saves, loads and reloads intact', () => {
  const count = HERMES_PROPERTY_CAP * 2;
  const original = largeState(count);
  assertBoundedShards(original.records);

  const firstSave = serializeHealthConnectSyncState(original);
  assertBoundedShards(original.records, firstSave);
  const loaded = parseHealthConnectSyncState(firstSave);
  assert.equal(loaded.changesToken, 'token-large');
  assert.equal(loaded.records.size, count);
  assertBoundedShards(loaded.records);
  for (const n of [0, 1, HERMES_PROPERTY_CAP, count - 1]) {
    assert.deepEqual(loaded.records.get(syntheticId(n)), syntheticEntry(n));
  }

  // Save → reload is stable, so repeated syncs never drift or duplicate IDs.
  const secondSave = serializeHealthConnectSyncState(loaded);
  assert.equal(secondSave, firstSave);
  assert.equal(parseHealthConnectSyncState(secondSave).records.size, count);
});

test('a page that pushes the index past the Hermes cap plans copy-on-write', () => {
  const before = largeState(HERMES_PROPERTY_CAP - 10, 'token-1');
  const untouched = before.records.shards.map(shard => shard);
  const plan = planHealthConnectChangePage(before, weighInPage('token-1', 'token-2', 50));

  assert.equal(plan.requiresRepair, false);
  assert.deepEqual(plan.changedDates, ['2026-11-29']);
  assert.equal(plan.nextState.records.size, HERMES_PROPERTY_CAP + 41);
  assert.equal(plan.nextState.changesToken, 'token-2');
  assertBoundedShards(plan.nextState.records);

  // The trusted state is not mutated; untouched shards are shared, not copied.
  assert.equal(before.records.size, HERMES_PROPERTY_CAP - 10);
  assert.equal(before.records.has('renpho-2026-11-29'), false);
  assert.deepEqual(before.records.shards, untouched);
  const shared = plan.nextState.records.shards.filter((shard, i) => shard === untouched[i]);
  assert.ok(shared.length > 0 && shared.length < untouched.length);
});

test('in-place upgrade from the 1.1.37 keyed-object state file keeps every record', () => {
  // 1.1.37 could only ever persist an index below the cap (the crash happens
  // on the next page), so the upgrade fixture sits just under it.
  const count = HERMES_PROPERTY_CAP - 1;
  const legacy = legacyV1File(count, 'token-legacy');
  const upgraded = loadHealthConnectSyncState(legacy);

  assert.equal(upgraded.changesToken, 'token-legacy');
  assert.equal(upgraded.records.size, count);
  assertBoundedShards(upgraded.records);
  assert.deepEqual(upgraded.records.get(syntheticId(count - 1)), syntheticEntry(count - 1));

  // The exact failing scenario: the next page crosses the cap, then the new
  // file format round-trips and is preferred on the following launch.
  const plan = planHealthConnectChangePage(upgraded, weighInPage('token-legacy', 'token-next', 100));
  const saved = serializeHealthConnectSyncState(plan.nextState);
  assertBoundedShards(plan.nextState.records, saved);
  const reloaded = loadHealthConnectSyncState(saved);
  assert.equal(reloaded.changesToken, 'token-next');
  assert.equal(reloaded.records.size, count + 101);
  assert.deepEqual(reloaded.records.get('renpho-2026-11-29'), {
    recordType: 'Weight',
    dates: ['2026-11-29'],
  });
  assert.deepEqual(reloaded.records.get(syntheticId(0)), syntheticEntry(0));
});

test('state files with duplicate or malformed v3 rows are rejected for repair', () => {
  const good = serializeHealthConnectSyncState(state('token-1', {
    one: { recordType: 'Weight', dates: ['2026-11-29'] },
  }));
  const file = JSON.parse(good);
  const populated = file.shards.findIndex(rows => rows.length > 0);
  const duplicate = structuredClone(file);
  duplicate.shards[(populated + 1) % duplicate.shards.length].push(['one', 'Weight', ['2026-11-29']]);
  const malformed = structuredClone(file);
  malformed.shards[populated][0] = ['one', 'Weight', ['not-a-date']];

  assert.equal(parseHealthConnectSyncState(JSON.stringify(duplicate)), null);
  assert.equal(parseHealthConnectSyncState(JSON.stringify(malformed)), null);
  assert.throws(
    () => loadHealthConnectSyncState(JSON.stringify(malformed)),
    HealthConnectRepairRequiredError,
  );
});

test('a failed reconciliation on a large upgraded state keeps the cursor and retries idempotently', async () => {
  let persisted = legacyV1File(HERMES_PROPERTY_CAP - 1, 'token-legacy');
  const page = weighInPage('token-legacy', 'token-after', 25);
  const reconciled = [];
  let serverUp = false;

  const runOnce = () => runHealthConnectChangeSync({
    currentState: loadHealthConnectSyncState(persisted),
    fetchInitialPage: async () => { throw new Error('must not rebootstrap'); },
    reconcileBaseline: async () => { throw new Error('must not rebaseline'); },
    fetchPage: async token => {
      assert.equal(token, 'token-legacy');
      return page;
    },
    reconcileDates: async dates => {
      reconciled.push(dates);
      if (!serverUp) throw new Error('Health Connect import failed: 502 Bad Gateway');
    },
    deleteWeightRecords: async () => {},
    saveState: async next => { persisted = serializeHealthConnectSyncState(next); },
  });

  await assert.rejects(runOnce(), /502 Bad Gateway/);
  const afterFailure = loadHealthConnectSyncState(persisted);
  assert.equal(afterFailure.changesToken, 'token-legacy');
  assert.equal(afterFailure.records.has('renpho-2026-11-29'), false);

  serverUp = true;
  const result = await runOnce();
  assert.equal(result.state.changesToken, 'token-after');
  assert.deepEqual(reconciled, [['2026-11-29'], ['2026-11-29']]);

  const afterRetry = loadHealthConnectSyncState(persisted);
  assert.equal(afterRetry.changesToken, 'token-after');
  assert.equal(afterRetry.records.size, HERMES_PROPERTY_CAP - 1 + 26);
  assert.equal(
    [...afterRetry.records.entries()].filter(([id]) => id === 'renpho-2026-11-29').length,
    1,
  );
});
