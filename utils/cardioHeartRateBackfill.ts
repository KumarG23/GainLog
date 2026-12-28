export interface CardioBackfillExercise {
  kind?: string;
  name?: string;
  cardioDurationMinutes?: number | null;
  cardioStartedAt?: string | null;
  cardioEndedAt?: string | null;
}

export interface CardioBackfillSegment {
  coverage?: number | null;
  zone2Minutes?: number | null;
}

export interface CardioBackfillAnalysis {
  windowSource?: string | null;
  zone2Minutes?: number | null;
  segments?: CardioBackfillSegment[] | null;
}

export interface CardioBackfillSession {
  id: string;
  date: string;
  exercises?: CardioBackfillExercise[] | null;
  cardioAnalysis?: CardioBackfillAnalysis | null;
}

export interface CardioBackfillCandidate {
  sessionId: string;
  start: Date;
  end: Date;
}

export interface CardioBackfillResult {
  checked: number;
  updated: number;
}

export const CARDIO_HR_BACKFILL_DAYS = 30;
export const CARDIO_HR_MIN_COVERAGE = 0.8;

function isIntervalCardioName(name: string | undefined): boolean {
  if (!name) return false;
  return name.includes('Interval session') || name.includes('Hard interval');
}

function needsBackfill(
  cardioExercises: CardioBackfillExercise[],
  analysis: CardioBackfillAnalysis | null | undefined,
): boolean {
  if (!analysis || analysis.windowSource !== 'recorded') return true;
  const segments = analysis.segments ?? [];
  if (segments.length === 0) return true;
  if (segments.some(seg => seg.coverage == null || seg.coverage < CARDIO_HR_MIN_COVERAGE)) {
    return true;
  }
  const hasNonInterval = cardioExercises.some(ex => !isIntervalCardioName(ex.name));
  if (hasNonInterval && analysis.zone2Minutes == null) return true;
  return false;
}

/**
 * Selects recent workouts whose recorded cardio windows still lack sufficient
 * HeartRate sample coverage (commonly because Pixel Watch -> Health Connect
 * sync finishes several minutes after the workout is saved).
 */
export function selectCardioBackfillCandidates(
  sessions: CardioBackfillSession[],
  nowMs: number,
  days: number = CARDIO_HR_BACKFILL_DAYS,
): CardioBackfillCandidate[] {
  const cutoffMs = nowMs - days * 86_400_000;
  const candidates: CardioBackfillCandidate[] = [];

  for (const session of sessions) {
    const sessionMs = Date.parse(session.date);
    if (!Number.isFinite(sessionMs) || sessionMs < cutoffMs) continue;

    const cardioExercises = (session.exercises ?? []).filter(
      ex => ex.kind === 'cardio' && (ex.cardioDurationMinutes ?? 0) > 0,
    );
    if (cardioExercises.length === 0) continue;

    const windows: { startMs: number; endMs: number }[] = [];
    let allValid = true;
    for (const ex of cardioExercises) {
      if (!ex.cardioStartedAt || !ex.cardioEndedAt) {
        allValid = false;
        break;
      }
      const startMs = Date.parse(ex.cardioStartedAt);
      const endMs = Date.parse(ex.cardioEndedAt);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
        allValid = false;
        break;
      }
      windows.push({ startMs, endMs });
    }
    if (!allValid || windows.length === 0) continue;

    if (!needsBackfill(cardioExercises, session.cardioAnalysis)) continue;

    const minStart = Math.min(...windows.map(w => w.startMs));
    const maxEnd = Math.max(...windows.map(w => w.endMs));
    candidates.push({
      sessionId: session.id,
      start: new Date(minStart),
      end: new Date(maxEnd),
    });
  }

  return candidates;
}

export async function backfillCardioHeartRate(deps: {
  fetchWorkouts: () => Promise<CardioBackfillSession[]>;
  readHeartRate: (start: Date, end: Date) => Promise<{ time: string; beatsPerMinute: number }[]>;
  readZone2Band: () => Promise<{ lower: number; upper: number }>;
  postCardioAnalysis: (
    sessionId: string,
    payload: { zoneLower: number; zoneUpper: number; samples: { time: string; beatsPerMinute: number }[] },
  ) => Promise<void>;
  nowMs?: number;
  days?: number;
}): Promise<CardioBackfillResult> {
  const sessions = await deps.fetchWorkouts();
  const candidates = selectCardioBackfillCandidates(
    sessions,
    deps.nowMs ?? Date.now(),
    deps.days ?? CARDIO_HR_BACKFILL_DAYS,
  );
  if (candidates.length === 0) {
    return { checked: 0, updated: 0 };
  }

  const band = await deps.readZone2Band();
  let updated = 0;

  for (const candidate of candidates) {
    const samples = await deps.readHeartRate(candidate.start, candidate.end);
    if (samples.length === 0) continue;
    await deps.postCardioAnalysis(candidate.sessionId, {
      zoneLower: band.lower,
      zoneUpper: band.upper,
      samples,
    });
    updated += 1;
  }

  return { checked: candidates.length, updated };
}
