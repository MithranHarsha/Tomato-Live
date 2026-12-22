import { z } from 'zod';
import { LatLng, Uuid } from '../../lib/schemas.js';
import { ORDER_STATUSES } from './state-machine.js';

export const CreateOrderBody = z.object({
  restaurant_id: Uuid,
  items: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(120),
        quantity: z.number().int().min(1).max(50),
        price: z.number().positive().max(100_000).multipleOf(0.01).describe('Unit price, up to two decimals'),
      }),
    )
    .min(1)
    .max(50),
  delivery_location: LatLng.optional().describe("Defaults to the customer's saved location"),
  notes: z.string().trim().max(500).optional(),
});
export type CreateOrderInput = z.infer<typeof CreateOrderBody>;

export const ChangeStatusBody = z.object({
  status: z.enum(ORDER_STATUSES),
  reason: z.string().trim().min(1).max(300).optional().describe('Shown in the order history, e.g. why it was cancelled'),
});

// Loose: the parsed value replaces request.headers, so other headers must survive.
export const IdempotencyHeaders = z.looseObject({
  'idempotency-key': z.string().trim().min(1).max(255).describe('Unique per order attempt; reuse it when retrying'),
});

export const OrderSchema = z
  .object({
    id: z.string(),
    status: z.enum(ORDER_STATUSES),
    payment_status: z.enum(['PENDING', 'PAID']),
    total: z.number(),
    customer_id: z.string(),
    restaurant_id: z.string(),
    rider_id: z.string().nullable(),
    items: z.array(z.object({ name: z.string(), quantity: z.number(), price: z.number() })),
    delivery_location: z.object({ lat: z.number(), lng: z.number() }),
    notes: z.string().nullable(),
    history: z.array(
      z.object({
        status: z.enum(ORDER_STATUSES),
        by: z.string(),
        reason: z.string().nullable(),
        at: z.string(),
      }),
    ),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .meta({ id: 'Order' });
