import type { CardioBackfillResult } from './cardioHeartRateBackfill';

export interface HeartRatePoint { time: string; beatsPerMinute: number }

// Platform resolution chooses .native on Android and .web in browsers.
export declare function readCardioHeartRate(
  start: Date,
  end: Date,
  options?: { requestPermissions?: boolean },
): Promise<HeartRatePoint[]>;

export declare function hasCardioHeartRateReadAccess(
  options?: { requireBackground?: boolean },
): Promise<boolean>;

export declare function syncRecentCardioHeartRate(): Promise<CardioBackfillResult>;
