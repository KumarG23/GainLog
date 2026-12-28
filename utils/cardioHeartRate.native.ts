import { getGrantedPermissions, initialize, readRecords, requestPermission } from 'react-native-health-connect';
import { API_URL } from '../constants/api';
import {
  backfillCardioHeartRate,
  type CardioBackfillResult,
  type CardioBackfillSession,
} from './cardioHeartRateBackfill';
import { hasHealthConnectBackgroundAccess } from './healthConnectSync';
import { readZone2Band } from './zone2Settings';

export interface HeartRatePoint { time: string; beatsPerMinute: number }

const HEART_RATE_READ_PERMISSION = { accessType: 'read' as const, recordType: 'HeartRate' as const };

export async function hasCardioHeartRateReadAccess(
  options: { requireBackground?: boolean } = {},
): Promise<boolean> {
  if (!(await initialize())) return false;
  const granted = await getGrantedPermissions();
  const hasHeartRate = granted.some(
    item => item.accessType === HEART_RATE_READ_PERMISSION.accessType
      && item.recordType === HEART_RATE_READ_PERMISSION.recordType,
  );
  if (!hasHeartRate) return false;
  if (!options.requireBackground) return true;
  return hasHealthConnectBackgroundAccess();
}

export async function readCardioHeartRate(
  start: Date,
  end: Date,
  options: { requestPermissions?: boolean } = {},
): Promise<HeartRatePoint[]> {
  if (!(await initialize())) return [];
  const granted = await getGrantedPermissions();
  const hasAccess = granted.some(
    item => item.accessType === HEART_RATE_READ_PERMISSION.accessType
      && item.recordType === HEART_RATE_READ_PERMISSION.recordType,
  );
  if (!hasAccess) {
    if (options.requestPermissions === false) return [];
    const result = await requestPermission([HEART_RATE_READ_PERMISSION]);
    if (!result.some(
      item => item.accessType === HEART_RATE_READ_PERMISSION.accessType
        && item.recordType === HEART_RATE_READ_PERMISSION.recordType,
    )) {
      return [];
    }
  }
  const samples: HeartRatePoint[] = [];
  let pageToken: string | undefined;
  do {
    const page = await readRecords('HeartRate', {
      timeRangeFilter: { operator: 'between', startTime: start.toISOString(), endTime: end.toISOString() },
      pageSize: 1000, pageToken,
    });
    for (const record of page.records) {
      for (const point of record.samples) {
        if (Date.parse(point.time) >= start.getTime() && Date.parse(point.time) <= end.getTime()) {
          samples.push({ time: point.time, beatsPerMinute: point.beatsPerMinute });
        }
      }
    }
    pageToken = page.pageToken;
  } while (pageToken && samples.length < 5000);
  return samples.slice(0, 5000);
}

/** Automatic lane: never prompts; re-analyzes recent recorded cardio windows whose HR arrived late. */
export async function syncRecentCardioHeartRate(): Promise<CardioBackfillResult> {
  if (!(await hasCardioHeartRateReadAccess())) {
    throw new Error('GainLog needs Health Connect heart rate read permission.');
  }
  return backfillCardioHeartRate({
    fetchWorkouts: async () => {
      const response = await fetch(`${API_URL}/workouts`, { headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(`Workout fetch failed (${response.status})`);
      return (await response.json()) as CardioBackfillSession[];
    },
    readHeartRate: (start, end) => readCardioHeartRate(start, end, { requestPermissions: false }),
    readZone2Band,
    postCardioAnalysis: async (sessionId, payload) => {
      const response = await fetch(`${API_URL}/workouts/${encodeURIComponent(sessionId)}/cardio-analysis`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw new Error(`Cardio HR backfill failed (${response.status})`);
    },
  });
}
