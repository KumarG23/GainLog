import type { HeartRatePoint } from './cardioHeartRate';
import type { CardioBackfillResult } from './cardioHeartRateBackfill';

export async function readCardioHeartRate(
  _start: Date,
  _end: Date,
  _options?: { requestPermissions?: boolean },
): Promise<HeartRatePoint[]> {
  return [];
}

export async function hasCardioHeartRateReadAccess(
  _options?: { requireBackground?: boolean },
): Promise<boolean> {
  return false;
}

export async function syncRecentCardioHeartRate(): Promise<CardioBackfillResult> {
  return { checked: 0, updated: 0 };
}
