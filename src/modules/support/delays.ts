import { PICKUP_STOP_SECONDS, rideSeconds, travelSeconds } from '../../lib/travel.js';
import { isTerminal } from '../orders/state-machine.js';
import { PREP_SECONDS } from '../tracking/eta.js';
import type { Timeline } from './timeline.js';

export const DELAY_REASONS = [
  'RESTAURANT_SLOW_TO_ACCEPT',
  'KITCHEN_DELAY',
  'NO_RIDER_AVAILABLE',
  'RIDERS_DECLINED',
  'RIDER_SLOW_TO_PICKUP',
  'RIDER_OFFLINE',
  'SLOW_DELIVERY',
] as const;
export type DelayReason = (typeof DELAY_REASONS)[number];

export type StageName = 'acceptance' | 'cooking' | 'rider_assignment' | 'rider_pickup' | 'delivery';

export interface Stage {
  stage: StageName;
  tookSeconds: number;
  expectedSeconds: number;
  inProgress: boolean;
}

export interface DelayAnalysis {
  delayed: boolean;
  lateSeconds: number;
  /** The biggest cause, or null when the order is on time. */
  reason: DelayReason | null;
  /** Whether the stage behind the delay has yet to finish. */
  ongoing: boolean;
  stages: Stage[];
}

const ACCEPT_SECONDS = 5 * 60;
const ASSIGN_SECONDS = 60;
/** Smaller slips are normal variation, not a delay. */
const DELAY_THRESHOLD_SECONDS = 60;

/**
 * Splits an order's history into stages and compares each with how long it should
 * take. The clock starts at payment, because nobody can act on the order before it.
 */
function stagesOf(t: Timeline, now: number): Stage[] {
  const steps: [StageName, Date | null, Date | null, number][] = [
    ['acceptance', t.paidAt, t.acceptedAt, ACCEPT_SECONDS],
    ['cooking', t.acceptedAt, t.readyAt, PREP_SECONDS],
    ['rider_assignment', t.readyAt, t.assignedAt, ASSIGN_SECONDS],
    ['rider_pickup', t.assignedAt, t.pickedUpAt, rideSeconds(t.approachM ?? 0) + PICKUP_STOP_SECONDS],
    ['delivery', t.pickedUpAt, t.deliveredAt, travelSeconds(t.restaurant, t.dropoff)],
  ];
  return steps.flatMap(([stage, from, to, expectedSeconds]) => {
    if (!from) return [];
    const tookSeconds = Math.max(0, ((to?.getTime() ?? now) - from.getTime()) / 1000);
    return [{ stage, tookSeconds, expectedSeconds, inProgress: to === null }];
  });
}

function reasonFor(stage: Stage, t: Timeline, riderOnline: boolean): DelayReason {
  switch (stage.stage) {
    case 'acceptance':
      return 'RESTAURANT_SLOW_TO_ACCEPT';
    case 'cooking':
      return 'KITCHEN_DELAY';
    case 'rider_assignment':
      return t.missedOffers > 0 ? 'RIDERS_DECLINED' : 'NO_RIDER_AVAILABLE';
    case 'rider_pickup':
      return stage.inProgress && !riderOnline ? 'RIDER_OFFLINE' : 'RIDER_SLOW_TO_PICKUP';
    case 'delivery':
      return stage.inProgress && !riderOnline ? 'RIDER_OFFLINE' : 'SLOW_DELIVERY';
  }
}

/**
 * How late an order is and why, worked out from recorded times alone. Time saved
 * in one finished stage makes up for time lost in another. The reason is the stage
 * that overran most.
 */
export function analyzeDelay(t: Timeline, riderOnline: boolean, now = Date.now()): DelayAnalysis {
  if (t.status === 'CANCELLED') return { delayed: false, lateSeconds: 0, reason: null, ongoing: false, stages: [] };

  const stages = stagesOf(t, now);
  const overrun = (s: Stage) => s.tookSeconds - s.expectedSeconds;
  const late = stages.reduce((sum, s) => sum + (s.inProgress ? Math.max(0, overrun(s)) : overrun(s)), 0);
  if (late < DELAY_THRESHOLD_SECONDS) {
    return { delayed: false, lateSeconds: 0, reason: null, ongoing: false, stages };
  }

  const worst = stages.reduce((a, b) => (overrun(b) > overrun(a) ? b : a));
  return {
    delayed: true,
    lateSeconds: Math.round(late),
    reason: reasonFor(worst, t, riderOnline || isTerminal(t.status)),
    ongoing: worst.inProgress,
    stages,
  };
}
