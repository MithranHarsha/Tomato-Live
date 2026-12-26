import { z } from 'zod';
import { query } from '../../lib/db.js';
import { AppError, badRequest, notFound } from '../../lib/errors.js';
import { fromMinor } from '../../lib/money.js';
import type { AuthUser } from '../auth/types.js';
import { getOrderFor } from '../orders/service.js';
import type { OrderStatus } from '../orders/state-machine.js';
import { loadRiderPosition, loadTrackedOrder, presentTracking } from '../tracking/state.js';
import { analyzeDelay, type DelayReason } from './delays.js';
import { loadTimeline } from './timeline.js';

const minutes = (seconds: number) => Math.round(seconds / 60);

export const STATUS_MEANING: Record<OrderStatus, string> = {
  PLACED: 'waiting for the restaurant to accept the order',
  ACCEPTED: 'the restaurant is preparing the food',
  READY: 'the food is ready and waiting to be picked up by a rider',
  PICKED_UP: 'the rider has the food and is on the way to the customer',
  DELIVERED: 'the order has been delivered',
  CANCELLED: 'the order was cancelled',
};

/** An unpaid order waits for the customer, not for the restaurant. */
const meaningOf = (status: OrderStatus, paid: boolean) =>
  status === 'PLACED' && !paid
    ? 'waiting for the customer to pay; the restaurant cannot accept the order before that'
    : STATUS_MEANING[status];

/** Worded by whether the stage that caused the delay is still going on. */
export const REASON_MEANING: Record<DelayReason, { ongoing: string; over: string }> = {
  RESTAURANT_SLOW_TO_ACCEPT: {
    ongoing: 'the restaurant is taking longer than usual to accept the order',
    over: 'the restaurant took longer than usual to accept the order',
  },
  KITCHEN_DELAY: {
    ongoing: 'the food is taking longer than usual to prepare',
    over: 'the food took longer than usual to prepare',
  },
  NO_RIDER_AVAILABLE: {
    ongoing: 'the food is ready but no rider is free nearby yet',
    over: 'no rider was free nearby when the food was ready',
  },
  RIDERS_DECLINED: {
    ongoing: 'the riders nearby could not take the order, so finding one is taking longer',
    over: 'the riders nearby could not take the order, so finding one took longer',
  },
  RIDER_SLOW_TO_PICKUP: {
    ongoing: 'the rider is taking longer than usual to collect the food',
    over: 'the rider took longer than usual to collect the food',
  },
  RIDER_OFFLINE: {
    ongoing: "we have lost contact with the rider's phone",
    over: "we lost contact with the rider's phone",
  },
  SLOW_DELIVERY: {
    ongoing: 'the ride to the customer is taking longer than usual',
    over: 'the ride to the customer took longer than usual',
  },
};

export interface OrderFacts {
  order_id: string;
  status: OrderStatus;
  status_meaning: string;
  payment_received: boolean;
  total: number;
  rider_assigned: boolean;
  eta_minutes: number | null;
  cancel_reason: string | null;
}

export interface DelayFacts {
  order_id: string;
  status: OrderStatus;
  status_meaning: string;
  payment_received: boolean;
  delayed: boolean;
  late_minutes: number;
  reason: DelayReason | null;
  reason_meaning: string | null;
  eta_minutes: number | null;
}

export interface OrderSummary {
  order_id: string;
  status: OrderStatus;
  payment_received: boolean;
  restaurant: string;
  placed_minutes_ago: number;
}

/** One order as the tools report it. Fails unless the caller is part of the order. */
async function lookUp(user: AuthUser, orderId: string) {
  const order = await getOrderFor(user, orderId);
  const [tracked, timeline] = await Promise.all([loadTrackedOrder(orderId), loadTimeline(orderId)]);
  if (!timeline) throw notFound('Order not found', 'ORDER_NOT_FOUND');
  const position = tracked.riderId ? await loadRiderPosition(tracked.riderId) : null;
  const { rider, eta_seconds } = presentTracking(tracked, position);
  return {
    order,
    timeline,
    status: tracked.status,
    paid: order.payment_status === 'PAID',
    riderOnline: rider?.online ?? false,
    etaMinutes: eta_seconds === null ? null : Math.max(1, minutes(eta_seconds)),
  };
}

async function getOrderStatus(user: AuthUser, orderId: string): Promise<OrderFacts> {
  const { order, timeline, status, paid, etaMinutes } = await lookUp(user, orderId);
  return {
    order_id: orderId,
    status,
    status_meaning: meaningOf(status, paid),
    payment_received: paid,
    total: fromMinor(order.total_minor),
    rider_assigned: order.rider_id !== null,
    eta_minutes: etaMinutes,
    cancel_reason: timeline.cancelReason,
  };
}

async function getDelayReason(user: AuthUser, orderId: string): Promise<DelayFacts> {
  const { timeline, status, paid, riderOnline, etaMinutes } = await lookUp(user, orderId);
  const delay = analyzeDelay(timeline, riderOnline);
  return {
    order_id: orderId,
    status,
    status_meaning: meaningOf(status, paid),
    payment_received: paid,
    delayed: delay.delayed,
    late_minutes: minutes(delay.lateSeconds),
    reason: delay.reason,
    reason_meaning: delay.reason && REASON_MEANING[delay.reason][delay.ongoing ? 'ongoing' : 'over'],
    eta_minutes: etaMinutes,
  };
}

/** The caller's latest orders, unfinished ones first. */
async function listMyOrders(user: AuthUser): Promise<{ orders: OrderSummary[] }> {
  const { rows } = await query<OrderSummary>(
    `SELECT o.id AS order_id, o.status, o.payment_status = 'PAID' AS payment_received, r.name AS restaurant,
            round(extract(epoch FROM now() - o.created_at) / 60)::int AS placed_minutes_ago
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE $1 IN (o.customer_id, o.restaurant_id, o.rider_id)
     ORDER BY (o.status IN ('DELIVERED', 'CANCELLED')), o.created_at DESC
     LIMIT 5`,
    [user.sub],
  );
  return { orders: rows };
}

const ORDER_ID_PARAMS = {
  type: 'object',
  properties: { order_id: { type: 'string', description: 'The order id (a UUID)' } },
  required: ['order_id'],
};

/** What the model is told about each tool. */
export const TOOL_DECLARATIONS = [
  {
    name: 'get_order_status',
    description: 'Current status, payment, rider and estimated minutes until delivery of one order.',
    parametersJsonSchema: ORDER_ID_PARAMS,
  },
  {
    name: 'get_delay_reason',
    description: 'Whether an order is running late, by how many minutes, and why.',
    parametersJsonSchema: ORDER_ID_PARAMS,
  },
  {
    name: 'list_my_orders',
    description: "The customer's most recent orders with their status. Use it to find an order id.",
    parametersJsonSchema: { type: 'object', properties: {} },
  },
];

const OrderArgs = z.object({ order_id: z.uuid() });

/**
 * Runs the tools for one question and keeps what they returned. All are read-only
 * and use the caller's own permissions, so whatever a question talks the model
 * into, it can only ever see the caller's orders.
 */
export class ToolBox {
  readonly calls: { name: string; order_id?: string }[] = [];
  readonly results: (OrderFacts | DelayFacts | { orders: OrderSummary[] })[] = [];

  constructor(private readonly user: AuthUser) {}

  async status(orderId: string): Promise<OrderFacts> {
    return this.record('get_order_status', orderId, await getOrderStatus(this.user, orderId));
  }

  async delay(orderId: string): Promise<DelayFacts> {
    return this.record('get_delay_reason', orderId, await getDelayReason(this.user, orderId));
  }

  async list(): Promise<OrderSummary[]> {
    const result = await listMyOrders(this.user);
    this.calls.push({ name: 'list_my_orders' });
    this.results.push(result);
    return result.orders;
  }

  /** The latest facts about each order looked up by id. */
  get orders(): Map<string, OrderFacts | DelayFacts> {
    return new Map(this.results.flatMap((r) => ('order_id' in r ? [[r.order_id, r] as const] : [])));
  }

  /** Runs a call the model asked for. Mistakes are reported back so it can correct them. */
  async run(name: string, args: unknown): Promise<object> {
    try {
      if (name === 'list_my_orders') return { orders: await this.list() };
      const parsed = OrderArgs.safeParse(args);
      if (!parsed.success) throw badRequest('order_id must be a UUID');
      if (name === 'get_order_status') return await this.status(parsed.data.order_id);
      if (name === 'get_delay_reason') return await this.delay(parsed.data.order_id);
      throw badRequest(`Unknown tool ${name}`);
    } catch (err) {
      if (err instanceof AppError) return { error: err.message };
      throw err;
    }
  }

  private record<T extends OrderFacts | DelayFacts>(name: string, orderId: string, result: T): T {
    this.calls.push({ name, order_id: orderId });
    this.results.push(result);
    return result;
  }
}
