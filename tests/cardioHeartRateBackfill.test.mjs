import test from 'node:test';
import assert from 'node:assert/strict';
import {
  backfillCardioHeartRate,
  selectCardioBackfillCandidates,
} from '../utils/cardioHeartRateBackfill.ts';

const NOW = Date.parse('2026-12-28T15:00:00Z');

test('selects recent recorded cardio workouts with missing or sub-80% HR coverage', () => {
  const sessions = [
    {
      id: 'zero-coverage',
      date: '2026-12-28T07:04:20-05:00',
      exercises: [{
        kind: 'cardio',
        name: 'Treadmill',
        cardioDurationMinutes: 30,
        cardioStartedAt: '2026-12-28T11:33:36.606Z',
        cardioEndedAt: '2026-12-28T12:03:55.029Z',
      }],
      cardioAnalysis: {
        windowSource: 'recorded',
        zone2Minutes: null,
        segments: [{ coverage: 0, zone2Minutes: null }],
      },
    },
    {
      id: 'partial-coverage',
      date: '2026-12-23T07:00:38-05:00',
      exercises: [{
        kind: 'cardio',
        name: 'Treadmill',
        cardioDurationMinutes: 30,
        cardioStartedAt: '2026-12-23T11:29:38.097Z',
        cardioEndedAt: '2026-12-23T11:59:47.540Z',
      }],
      cardioAnalysis: {
        windowSource: 'recorded',
        zone2Minutes: null,
        segments: [{ coverage: 0.779, zone2Minutes: null }],
      },
    },
    {
      id: 'already-complete',
      date: '2026-12-22T07:00:00-05:00',
      exercises: [{
        kind: 'cardio',
        name: 'Treadmill',
        cardioDurationMinutes: 30,
        cardioStartedAt: '2026-12-22T11:30:00Z',
        cardioEndedAt: '2026-12-22T12:00:00Z',
      }],
      cardioAnalysis: {
        windowSource: 'recorded',
        zone2Minutes: 24.5,
        segments: [{ coverage: 0.96, zone2Minutes: 24.5 }],
      },
    },
    {
      id: 'interval-already-covered',
      date: '2026-12-20T07:00:00-05:00',
      exercises: [{
        kind: 'cardio',
        name: 'Elliptical · Interval session',
        cardioDurationMinutes: 30,
        cardioStartedAt: '2026-12-20T11:30:00Z',
        cardioEndedAt: '2026-12-20T12:00:00Z',
      }],
      cardioAnalysis: {
        windowSource: 'recorded',
        zone2Minutes: null,
        segments: [{ coverage: 0.95, zone2Minutes: null }],
      },
    },
    {
      id: 'manual-no-timestamps',
      date: '2026-12-16T06:45:53-05:00',
      exercises: [{
        kind: 'cardio',
        name: 'Elliptical · Interval session',
        cardioDurationMinutes: 40,
        cardioStartedAt: null,
        cardioEndedAt: null,
      }],
      cardioAnalysis: { windowSource: 'unverified', zone2Minutes: null, segments: [] },
    },
    {
      id: 'too-old',
      date: '2026-11-01T07:00:00-05:00',
      exercises: [{
        kind: 'cardio',
        name: 'Treadmill',
        cardioDurationMinutes: 30,
        cardioStartedAt: '2026-11-01T11:30:00Z',
        cardioEndedAt: '2026-11-01T12:00:00Z',
      }],
      cardioAnalysis: null,
    },
  ];

  const candidates = selectCardioBackfillCandidates(sessions, NOW, 30);
  assert.deepEqual(
    candidates.map(c => c.sessionId),
    ['zero-coverage', 'partial-coverage'],
  );
  assert.equal(candidates[0].start.toISOString(), '2026-12-28T11:33:36.606Z');
  assert.equal(candidates[0].end.toISOString(), '2026-12-28T12:03:55.029Z');
});

test('backfillCardioHeartRate skips posting when Health Connect still has no samples and posts when available', async () => {
  const posted = [];
  const result = await backfillCardioHeartRate({
    nowMs: NOW,
    fetchWorkouts: async () => [
      {
        id: 'empty-hc',
        date: '2026-12-28T07:04:20-05:00',
        exercises: [{
          kind: 'cardio',
          name: 'Treadmill',
          cardioDurationMinutes: 30,
          cardioStartedAt: '2026-12-28T11:33:00Z',
          cardioEndedAt: '2026-12-28T12:03:00Z',
        }],
        cardioAnalysis: { windowSource: 'recorded', zone2Minutes: null, segments: [{ coverage: 0 }] },
      },
      {
        id: 'ready-hc',
        date: '2026-12-23T07:00:38-05:00',
        exercises: [{
          kind: 'cardio',
          name: 'Treadmill',
          cardioDurationMinutes: 30,
          cardioStartedAt: '2026-12-23T11:30:00Z',
          cardioEndedAt: '2026-12-23T12:00:00Z',
        }],
        cardioAnalysis: { windowSource: 'recorded', zone2Minutes: null, segments: [{ coverage: 0.779 }] },
      },
    ],
    readHeartRate: async start => (
      start.toISOString().startsWith('2026-12-23')
        ? [{ time: '2026-12-23T11:31:00Z', beatsPerMinute: 122 }]
        : []
    ),
    readZone2Band: async () => ({ lower: 110, upper: 130 }),
    postCardioAnalysis: async (sessionId, payload) => {
      posted.push({ sessionId, payload });
    },
  });

  assert.deepEqual(result, { checked: 2, updated: 1 });
  assert.deepEqual(posted, [{
    sessionId: 'ready-hc',
    payload: {
      zoneLower: 110,
      zoneUpper: 130,
      samples: [{ time: '2026-12-23T11:31:00Z', beatsPerMinute: 122 }],
    },
  }]);
});
