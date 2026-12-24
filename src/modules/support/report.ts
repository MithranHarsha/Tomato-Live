import { onlineRiders } from '../riders/location-store.js';
import { analyzeDelay, type DelayReason } from './delays.js';
import { loadRecentTimelines } from './timeline.js';

const toMinutes = (seconds: number) => Math.round(seconds / 60);

/** Late orders with their causes, worst first, and totals per cause. */
export async function delayReport(hours: number, limit: number) {
  const timelines = await loadRecentTimelines(hours);
  const riderIds = [...new Set(timelines.flatMap((t) => t.riderId ?? []))];
  const online = await onlineRiders(riderIds);

  const late = timelines
    .map((t) => ({ t, delay: analyzeDelay(t, t.riderId !== null && online.has(t.riderId)) }))
    .filter(({ delay }) => delay.delayed)
    .sort((a, b) => b.delay.lateSeconds - a.delay.lateSeconds);

  const totals = new Map<DelayReason, { count: number; seconds: number }>();
  for (const { delay } of late) {
    const total = totals.get(delay.reason!) ?? { count: 0, seconds: 0 };
    totals.set(delay.reason!, { count: total.count + 1, seconds: total.seconds + delay.lateSeconds });
  }

  return {
    orders_checked: timelines.length,
    delayed: late.length,
    by_reason: [...totals]
      .map(([reason, { count, seconds }]) => ({ reason, count, average_late_minutes: toMinutes(seconds / count) }))
      .sort((a, b) => b.count - a.count),
    orders: late.slice(0, limit).map(({ t, delay }) => ({
      order_id: t.id,
      status: t.status,
      reason: delay.reason!,
      late_minutes: toMinutes(delay.lateSeconds),
      stages: delay.stages.map((s) => ({
        stage: s.stage,
        took_minutes: toMinutes(s.tookSeconds),
        expected_minutes: toMinutes(s.expectedSeconds),
        in_progress: s.inProgress,
      })),
    })),
  };
}
