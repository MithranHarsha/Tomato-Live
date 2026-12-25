import { query } from '../../lib/db.js';
import type { Job } from './route.js';

/** Unfinished orders of each rider, in the order they accepted them. */
export async function loadJobs(riderIds: string[]): Promise<Map<string, Job[]>> {
  const jobs = new Map<string, Job[]>(riderIds.map((id) => [id, []]));
  if (riderIds.length === 0) return jobs;
  const { rows } = await query<{
    id: string;
    rider_id: string;
    collected: boolean;
    plat: number;
    plng: number;
    dlat: number;
    dlng: number;
  }>(
    `SELECT o.id, o.rider_id, o.status = 'PICKED_UP' AS collected,
            r.lat AS plat, r.lng AS plng, o.delivery_lat AS dlat, o.delivery_lng AS dlng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     JOIN offers f ON f.order_id = o.id AND f.status = 'ACCEPTED'
     WHERE o.rider_id = ANY($1::uuid[]) AND o.status IN ('READY', 'PICKED_UP')
     ORDER BY f.responded_at, o.id`,
    [riderIds],
  );
  for (const row of rows) {
    jobs.get(row.rider_id)!.push({
      orderId: row.id,
      pickup: row.collected ? null : { lat: row.plat, lng: row.plng },
      dropoff: { lat: row.dlat, lng: row.dlng },
    });
  }
  return jobs;
}
