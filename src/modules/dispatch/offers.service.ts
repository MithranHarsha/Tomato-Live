import { batch } from '../../lib/batch.js';
import { query, withTransaction } from '../../lib/db.js';
import { conflict, notFound } from '../../lib/errors.js';
import type { Point } from '../../lib/geo.js';
import { lockOrder } from '../orders/repository.js';
import { publishOrderChanged, publishRouteChanged } from '../tracking/events.js';

type OfferStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'WITHDRAWN';

export interface OpenOffer {
  offer_id: string;
  order_id: string;
  distance_m: number;
  batched: boolean;
  expires_at: Date;
  pickup: Point;
  dropoff: Point;
}

// Riders poll this constantly and mostly have no offers, so checks arriving together share a query.
export const listOpenOffers = batch<string, OpenOffer[]>(async (riderIds) => {
  const { rows } = await query<
    Omit<OpenOffer, 'pickup' | 'dropoff'> & { rider_id: string } & Record<'plat' | 'plng' | 'dlat' | 'dlng', number>
  >(
    `SELECT f.rider_id, f.id AS offer_id, f.order_id, f.distance_m, f.batched, f.expires_at,
            r.lat AS plat, r.lng AS plng, o.delivery_lat AS dlat, o.delivery_lng AS dlng
     FROM offers f
     JOIN orders o ON o.id = f.order_id
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE f.rider_id = ANY($1::uuid[]) AND f.status = 'PENDING' AND f.expires_at > clock_timestamp()
     ORDER BY f.created_at`,
    [[...new Set(riderIds)]],
  );
  const byRider = new Map<string, OpenOffer[]>(riderIds.map((id) => [id, []]));
  for (const { rider_id, plat, plng, dlat, dlng, ...offer } of rows) {
    byRider.get(rider_id)!.push({
      ...offer,
      pickup: { lat: plat, lng: plng },
      dropoff: { lat: dlat, lng: dlng },
    });
  }
  return riderIds.map((id) => byRider.get(id)!);
}, 20);

const CLOSED_OFFER: Record<Exclude<OfferStatus, 'PENDING'>, [message: string, code: string]> = {
  ACCEPTED: ['Offer was already accepted', 'OFFER_ALREADY_ACCEPTED'],
  REJECTED: ['Offer was already rejected', 'OFFER_ALREADY_REJECTED'],
  EXPIRED: ['Offer has expired', 'OFFER_EXPIRED'],
  WITHDRAWN: ['Order was cancelled', 'OFFER_WITHDRAWN'],
};

/**
 * Assigns the order to the rider, or fails without changing anything.
 *
 * Locks are taken in the same order everywhere (order, offer, rider), so accepts,
 * timeouts and cancellations of one order run one at a time and cannot deadlock.
 * Expiry is judged here by the database clock, so a late accept is refused even if
 * the worker has not processed the timeout yet.
 */
export async function acceptOffer(riderId: string, offerId: string): Promise<string> {
  const orderId = await withTransaction(async (client) => {
    const found = await query<{ order_id: string }>(
      'SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2',
      [offerId, riderId],
      client,
    );
    if (!found.rows[0]) throw notFound('Offer not found', 'OFFER_NOT_FOUND');
    const orderId = found.rows[0].order_id;

    const order = await lockOrder(orderId, client);
    const locked = await query<{ status: OfferStatus; overdue: boolean }>(
      'SELECT status, expires_at <= clock_timestamp() AS overdue FROM offers WHERE id = $1 FOR UPDATE',
      [offerId],
      client,
    );
    const offer = locked.rows[0];
    if (!order || !offer) throw notFound('Offer not found', 'OFFER_NOT_FOUND');
    if (offer.status !== 'PENDING') throw conflict(...CLOSED_OFFER[offer.status]);
    if (offer.overdue) throw conflict(...CLOSED_OFFER.EXPIRED);
    if (order.status !== 'READY' || order.rider_id) {
      throw conflict('Order is no longer available', 'ORDER_UNAVAILABLE');
    }

    const loaded = await query(
      'UPDATE riders SET active_orders = active_orders + 1 WHERE id = $1 AND active_orders < capacity',
      [riderId],
      client,
    );
    if (loaded.rowCount === 0) throw conflict('You are already at capacity', 'RIDER_AT_CAPACITY');

    await query('UPDATE orders SET rider_id = $2, updated_at = now() WHERE id = $1', [orderId, riderId], client);
    await query(
      `UPDATE offers SET status = 'ACCEPTED', responded_at = clock_timestamp() WHERE id = $1`,
      [offerId],
      client,
    );
    return orderId;
  });
  publishOrderChanged(orderId);
  publishRouteChanged(riderId);
  return orderId;
}

/** Turns an offer down so the order can move on without waiting for the timeout. */
export async function rejectOffer(riderId: string, offerId: string): Promise<string> {
  const { rows } = await query<{ order_id: string }>(
    `UPDATE offers SET status = 'REJECTED', responded_at = clock_timestamp()
     WHERE id = $1 AND rider_id = $2 AND status = 'PENDING'
     RETURNING order_id`,
    [offerId, riderId],
  );
  if (rows[0]) return rows[0].order_id;

  const existing = await query<{ status: Exclude<OfferStatus, 'PENDING'> }>(
    'SELECT status FROM offers WHERE id = $1 AND rider_id = $2',
    [offerId, riderId],
  );
  if (!existing.rows[0]) throw notFound('Offer not found', 'OFFER_NOT_FOUND');
  throw conflict(...CLOSED_OFFER[existing.rows[0].status]);
}
