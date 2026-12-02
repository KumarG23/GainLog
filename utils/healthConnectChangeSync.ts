export interface HealthConnectRecordIndexEntry {
  recordType: string;
  dates: string[];
}

/**
 * Hermes caps a single object at 196,607 properties ("Property storage exceeds
 * 196607 properties"), and the Health Connect record index grows by roughly a
 * thousand interval records a day. The index is therefore never held in one
 * keyed object: record IDs are spread across bounded Map shards, cloned
 * copy-on-write per page, and persisted as arrays rather than object keys.
 */
export const HEALTH_CONNECT_INDEX_SHARD_COUNT = 64;

function healthConnectStateShardIndex(recordId: string, shardCount: number): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < recordId.length; index += 1) {
    hash ^= recordId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % shardCount;
}

export class HealthConnectRecordIndex {
  shards: Map<string, HealthConnectRecordIndexEntry>[];
  owned: boolean[];

  constructor(
    shards?: Map<string, HealthConnectRecordIndexEntry>[],
  ) {
    this.shards = shards ?? Array.from(
      { length: HEALTH_CONNECT_INDEX_SHARD_COUNT },
      () => new Map<string, HealthConnectRecordIndexEntry>(),
    );
    this.owned = this.shards.map(() => shards === undefined);
  }

  static fromEntries(
    entries: Iterable<readonly [string, HealthConnectRecordIndexEntry]>,
  ): HealthConnectRecordIndex {
    const index = new HealthConnectRecordIndex();
    for (const [recordId, entry] of entries) index.set(recordId, entry);
    return index;
  }

  get size(): number {
    let size = 0;
    for (const shard of this.shards) size += shard.size;
    return size;
  }

  get(recordId: string): HealthConnectRecordIndexEntry | undefined {
    return this.shardFor(recordId).get(recordId);
  }

  has(recordId: string): boolean {
    return this.shardFor(recordId).has(recordId);
  }

  set(recordId: string, entry: HealthConnectRecordIndexEntry): void {
    this.writableShardFor(recordId).set(recordId, entry);
  }

  delete(recordId: string): boolean {
    if (!this.has(recordId)) return false;
    return this.writableShardFor(recordId).delete(recordId);
  }

  *entries(): IterableIterator<[string, HealthConnectRecordIndexEntry]> {
    for (const shard of this.shards) yield* shard.entries();
  }

  /** Cheap snapshot; shards are copied only when the clone first writes them. */
  clone(): HealthConnectRecordIndex {
    this.owned = this.owned.map(() => false);
    return new HealthConnectRecordIndex([...this.shards]);
  }

  private shardPosition(recordId: string): number {
    return healthConnectStateShardIndex(recordId, this.shards.length);
  }

  private shardFor(recordId: string): Map<string, HealthConnectRecordIndexEntry> {
    return this.shards[this.shardPosition(recordId)];
  }

  private writableShardFor(recordId: string): Map<string, HealthConnectRecordIndexEntry> {
    const position = this.shardPosition(recordId);
    if (!this.owned[position]) {
      this.shards[position] = new Map(this.shards[position]);
      this.owned[position] = true;
    }
    return this.shards[position];
  }
}

export interface HealthConnectSyncState {
  changesToken: string;
  records: HealthConnectRecordIndex;
}

/** Version 1 files stored records as one keyed object (legacy, read-only). */
const LEGACY_STATE_FILE_VERSION = 1;
/** Version 3 files store records as bounded arrays of [id, type, dates]. */
export const HEALTH_CONNECT_STATE_FILE_VERSION = 3;

type SerializedIndexEntry = [string, string, string[]];

export function serializeHealthConnectSyncState(state: HealthConnectSyncState): string {
  // Built shard by shard so neither the serializer nor the parser ever sees a
  // single object or array holding the whole index.
  const shards = state.records.shards.map(shard => {
    const rows: SerializedIndexEntry[] = [];
    for (const [recordId, entry] of shard) rows.push([recordId, entry.recordType, entry.dates]);
    return JSON.stringify(rows);
  });
  return `{"version":${HEALTH_CONNECT_STATE_FILE_VERSION},"changesToken":${
    JSON.stringify(state.changesToken)
  },"shards":[${shards.join(',')}]}`;
}

export interface HealthConnectChangeRecord {
  recordType: string;
  metadata?: { id?: string };
  time?: string;
  startTime?: string;
  endTime?: string;
}

export interface HealthConnectChangePage {
  upsertionChanges: Array<{ record: HealthConnectChangeRecord }>;
  deletionChanges: Array<{ recordId: string }>;
  nextChangesToken: string;
  changesTokenExpired: boolean;
  hasMore: boolean;
}

export interface HealthConnectChangePlan {
  changedDates: string[];
  deletedWeightRecordIds: string[];
  requiresRepair: boolean;
  nextState: HealthConnectSyncState;
}

export function createSerialTaskRunner<Argument, Result>(
  task: (argument: Argument) => Promise<Result>,
): (argument: Argument) => Promise<Result> {
  let tail: Promise<void> = Promise.resolve();
  return argument => {
    const result = tail.then(
      () => task(argument),
      () => task(argument),
    );
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year
    && parsed.getUTCMonth() === month - 1
    && parsed.getUTCDate() === day;
}

function validIndexEntry(
  recordType: unknown,
  dates: unknown,
): HealthConnectRecordIndexEntry | null {
  if (
    typeof recordType !== 'string'
    || recordType.length === 0
    || !Array.isArray(dates)
    || dates.length === 0
    || !dates.every(isCalendarDate)
  ) {
    return null;
  }
  return { recordType, dates: [...dates] as string[] };
}

function addParsedEntry(
  records: HealthConnectRecordIndex,
  recordId: unknown,
  entry: HealthConnectRecordIndexEntry | null,
): boolean {
  if (typeof recordId !== 'string' || !recordId || !entry || records.has(recordId)) {
    return false;
  }
  records.set(recordId, entry);
  return true;
}

export function parseHealthConnectSyncState(
  raw: string | null,
): HealthConnectSyncState | null {
  if (raw == null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const candidate = parsed as Record<string, unknown>;
    if (typeof candidate.changesToken !== 'string' || candidate.changesToken.length === 0) {
      return null;
    }
    const records = new HealthConnectRecordIndex();

    if (candidate.version === HEALTH_CONNECT_STATE_FILE_VERSION) {
      if (!Array.isArray(candidate.shards)) return null;
      for (const shard of candidate.shards as unknown[]) {
        if (!Array.isArray(shard)) return null;
        for (const row of shard as unknown[]) {
          if (!Array.isArray(row) || row.length !== 3) return null;
          if (!addParsedEntry(records, row[0], validIndexEntry(row[1], row[2]))) return null;
        }
      }
    } else if (candidate.version === LEGACY_STATE_FILE_VERSION) {
      // Legacy keyed object: JSON.parse already materialized it (it can only
      // exist below the Hermes cap). Stream its keys into shards without
      // building a second keyed copy.
      const legacy = candidate.records;
      if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) return null;
      for (const recordId in legacy as Record<string, unknown>) {
        if (!Object.prototype.hasOwnProperty.call(legacy, recordId)) continue;
        const rawEntry = (legacy as Record<string, unknown>)[recordId];
        if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return null;
        const entry = rawEntry as Record<string, unknown>;
        if (!addParsedEntry(records, recordId, validIndexEntry(entry.recordType, entry.dates))) {
          return null;
        }
      }
    } else {
      return null;
    }

    return { changesToken: candidate.changesToken, records };
  } catch {
    return null;
  }
}

function localDateKey(timestamp: string): string {
  const value = new Date(timestamp);
  if (!Number.isFinite(value.getTime())) {
    throw new Error('Health Connect change record has an invalid timestamp.');
  }
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function calendarDatesBetween(startTimestamp: string, endTimestamp: string): string[] {
  const start = new Date(startTimestamp);
  const end = new Date(endTimestamp);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end < start) {
    throw new Error('Health Connect change record has an invalid interval.');
  }

  const endKey = localDateKey(endTimestamp);
  const cursor = new Date(
    start.getFullYear(),
    start.getMonth(),
    start.getDate(),
    12,
  );
  const dates: string[] = [];
  for (let count = 0; count < 367; count += 1) {
    const key = localDateKey(cursor.toISOString());
    dates.push(key);
    if (key === endKey) return dates;
    cursor.setDate(cursor.getDate() + 1);
  }
  throw new Error('Health Connect change interval exceeds the safety limit.');
}

function affectedDates(record: HealthConnectChangeRecord): string[] {
  if (record.time) return [localDateKey(record.time)];
  if (record.startTime && record.endTime) {
    return calendarDatesBetween(record.startTime, record.endTime);
  }
  throw new Error('Health Connect change record has no usable timestamp.');
}

export function indexHealthConnectRecords(
  records: HealthConnectChangeRecord[],
): HealthConnectRecordIndex {
  const index = new HealthConnectRecordIndex();
  for (const record of records) {
    const recordId = record.metadata?.id;
    if (!recordId) throw new Error('Health Connect record is missing its record ID.');
    const existing = index.get(recordId);
    if (existing && existing.recordType !== record.recordType) {
      throw new Error('Health Connect record ID changed record type.');
    }
    index.set(recordId, {
      recordType: record.recordType,
      dates: [...new Set([
        ...(existing?.dates ?? []),
        ...affectedDates(record),
      ])].sort(),
    });
  }
  return index;
}

export function stampHealthConnectRecordType<
  T extends Omit<HealthConnectChangeRecord, 'recordType'>,
>(recordType: string, records: T[]): Array<T & { recordType: string }> {
  return records.map(record => ({ ...record, recordType }));
}

export function indexHealthConnectWeightRecords(
  records: Omit<HealthConnectChangeRecord, 'recordType'>[],
): HealthConnectRecordIndex {
  return indexHealthConnectRecords(stampHealthConnectRecordType('Weight', records));
}

export function buildHealthConnectWeightReconcilePayload(
  records: HealthConnectRecordIndex,
  startTime: string,
  endTime: string,
  observedRecordCount: number,
) {
  return {
    startTime,
    endTime,
    observedRecordCount,
    sourceRecordIds: [...records.entries()]
      .filter(([, entry]) => entry.recordType === 'Weight')
      .map(([recordId]) => `health-connect:weight:${recordId}`)
      .sort(),
  };
}

export function prepareHealthConnectWeightReconciliation<
  T extends Omit<HealthConnectChangeRecord, 'recordType'>,
>(observedRecords: T[], startTime: string, endTime: string) {
  const records = observedRecords.filter(
    (record): record is T & { metadata: { id: string } } => (
      typeof record.metadata?.id === 'string' && record.metadata.id.length > 0
    ),
  );
  return {
    records,
    payload: buildHealthConnectWeightReconcilePayload(
      indexHealthConnectWeightRecords(records),
      startTime,
      endTime,
      observedRecords.length,
    ),
  };
}

export function planHealthConnectChangePage(
  state: HealthConnectSyncState,
  page: HealthConnectChangePage,
  allowUnknownTombstones = false,
): HealthConnectChangePlan {
  if (page.changesTokenExpired) {
    return {
      changedDates: [],
      deletedWeightRecordIds: [],
      requiresRepair: true,
      nextState: state,
    };
  }

  // Entries are replaced, never mutated, so a copy-on-write clone keeps the
  // caller's state intact if this page later fails to reconcile.
  const records = state.records.clone();
  const changedDates = new Set<string>();
  const deletedWeightRecordIds = new Set<string>();
  let requiresRepair = false;

  for (const change of page.upsertionChanges) {
    const recordId = change.record.metadata?.id;
    if (!recordId) {
      throw new Error('Health Connect upsertion is missing its record ID.');
    }
    for (const day of records.get(recordId)?.dates ?? []) changedDates.add(day);
    const dates = affectedDates(change.record);
    for (const day of dates) changedDates.add(day);
    records.set(recordId, {
      recordType: change.record.recordType,
      dates,
    });
  }

  for (const change of page.deletionChanges) {
    const existing = records.get(change.recordId);
    if (!existing) {
      if (!allowUnknownTombstones) requiresRepair = true;
      continue;
    }
    for (const day of existing.dates) changedDates.add(day);
    if (existing.recordType === 'Weight') {
      deletedWeightRecordIds.add(change.recordId);
    }
    records.delete(change.recordId);
  }

  return {
    changedDates: [...changedDates].sort(),
    deletedWeightRecordIds: [...deletedWeightRecordIds].sort(),
    requiresRepair,
    nextState: {
      changesToken: page.nextChangesToken,
      records,
    },
  };
}

export class HealthConnectRepairRequiredError extends Error {
  constructor() {
    super('Health Connect full repair is required before cursor advancement.');
    this.name = 'HealthConnectRepairRequiredError';
  }
}

interface HealthConnectRepairFallbackOptions {
  repair?: boolean;
  repairIfRequired?: boolean;
  days?: number;
}

export async function runHealthConnectRepairFallback<
  Result,
  Options extends HealthConnectRepairFallbackOptions,
>(
  options: Options,
  run: (nextOptions: Options) => Promise<Result>,
): Promise<Result> {
  try {
    return await run(options);
  } catch (error) {
    if (
      options.repairIfRequired
      && !options.repair
      && error instanceof HealthConnectRepairRequiredError
    ) {
      return run({
        ...options,
        days: 90,
        repair: true,
        repairIfRequired: false,
      });
    }
    throw error;
  }
}

export function loadHealthConnectSyncState(
  raw: string | null,
): HealthConnectSyncState | null {
  if (raw == null) return null;
  const state = parseHealthConnectSyncState(raw);
  if (!state) throw new HealthConnectRepairRequiredError();
  return state;
}

interface ReconcileHealthConnectChangePagesDependencies {
  initialState: HealthConnectSyncState;
  fetchPage: (changesToken: string) => Promise<HealthConnectChangePage>;
  reconcileDates: (dates: string[]) => Promise<void>;
  deleteWeightRecords: (recordIds: string[]) => Promise<void>;
  saveState: (state: HealthConnectSyncState) => Promise<void>;
  allowUnknownTombstones?: boolean;
}

export interface HealthConnectChangeReconcileResult {
  pages: number;
  reconciledDates: number;
  deletedWeightRecords: number;
  state: HealthConnectSyncState;
}

export async function reconcileHealthConnectChangePages(
  dependencies: ReconcileHealthConnectChangePagesDependencies,
): Promise<HealthConnectChangeReconcileResult> {
  let state = dependencies.initialState;
  let pages = 0;
  let reconciledDates = 0;
  let deletedWeightRecords = 0;
  let hasMore = false;

  do {
    const page = await dependencies.fetchPage(state.changesToken);
    const plan = planHealthConnectChangePage(
      state,
      page,
      dependencies.allowUnknownTombstones,
    );
    if (plan.requiresRepair) throw new HealthConnectRepairRequiredError();
    if (plan.deletedWeightRecordIds.length > 0) {
      await dependencies.deleteWeightRecords(plan.deletedWeightRecordIds);
    }
    if (plan.changedDates.length > 0) {
      await dependencies.reconcileDates(plan.changedDates);
    }
    await dependencies.saveState(plan.nextState);
    state = plan.nextState;
    pages += 1;
    reconciledDates += plan.changedDates.length;
    deletedWeightRecords += plan.deletedWeightRecordIds.length;
    hasMore = page.hasMore;
    if (hasMore && pages >= 1_000) {
      throw new Error('Health Connect change sync exceeded the page safety limit.');
    }
  } while (hasMore);

  return {
    pages,
    reconciledDates,
    deletedWeightRecords,
    state,
  };
}

interface BootstrapHealthConnectChangeSyncDependencies {
  fetchInitialPage: () => Promise<HealthConnectChangePage>;
  fetchPage: (changesToken: string) => Promise<HealthConnectChangePage>;
  reconcileBaseline: () => Promise<HealthConnectRecordIndex>;
  reconcileDates: (dates: string[]) => Promise<void>;
  deleteWeightRecords: (recordIds: string[]) => Promise<void>;
  saveState: (state: HealthConnectSyncState) => Promise<void>;
  allowUnknownTombstonesAfterBaseline?: boolean;
}

export async function bootstrapHealthConnectChangeSync(
  dependencies: BootstrapHealthConnectChangeSyncDependencies,
): Promise<HealthConnectChangeReconcileResult> {
  const page = await dependencies.fetchInitialPage();
  const baselineRecords = await dependencies.reconcileBaseline();
  const baselineState: HealthConnectSyncState = {
    changesToken: page.nextChangesToken,
    records: baselineRecords,
  };
  const plan = planHealthConnectChangePage(
    baselineState,
    page,
    dependencies.allowUnknownTombstonesAfterBaseline,
  );
  if (plan.requiresRepair) throw new HealthConnectRepairRequiredError();
  if (plan.deletedWeightRecordIds.length > 0) {
    await dependencies.deleteWeightRecords(plan.deletedWeightRecordIds);
  }
  if (plan.changedDates.length > 0) {
    await dependencies.reconcileDates(plan.changedDates);
  }
  await dependencies.saveState(plan.nextState);
  const firstResult = {
    pages: 1,
    reconciledDates: plan.changedDates.length,
    deletedWeightRecords: plan.deletedWeightRecordIds.length,
    state: plan.nextState,
  };
  if (!page.hasMore) return firstResult;

  const continuation = await reconcileHealthConnectChangePages({
    initialState: plan.nextState,
    fetchPage: dependencies.fetchPage,
    reconcileDates: dependencies.reconcileDates,
    deleteWeightRecords: dependencies.deleteWeightRecords,
    saveState: dependencies.saveState,
    allowUnknownTombstones: dependencies.allowUnknownTombstonesAfterBaseline,
  });
  return {
    pages: firstResult.pages + continuation.pages,
    reconciledDates: firstResult.reconciledDates + continuation.reconciledDates,
    deletedWeightRecords:
      firstResult.deletedWeightRecords + continuation.deletedWeightRecords,
    state: continuation.state,
  };
}

interface RunHealthConnectChangeSyncDependencies
  extends BootstrapHealthConnectChangeSyncDependencies {
  currentState: HealthConnectSyncState | null;
  forceBootstrap?: boolean;
}

export async function runHealthConnectChangeSync(
  dependencies: RunHealthConnectChangeSyncDependencies,
): Promise<HealthConnectChangeReconcileResult> {
  if (dependencies.currentState && !dependencies.forceBootstrap) {
    return reconcileHealthConnectChangePages({
      initialState: dependencies.currentState,
      fetchPage: dependencies.fetchPage,
      reconcileDates: dependencies.reconcileDates,
      deleteWeightRecords: dependencies.deleteWeightRecords,
      saveState: dependencies.saveState,
    });
  }
  return bootstrapHealthConnectChangeSync(dependencies);
}
