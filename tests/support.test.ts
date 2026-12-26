import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../src/config/env.js';
import { query } from '../src/lib/db.js';
import { redis } from '../src/lib/redis.js';
import { dispatchOrder } from '../src/modules/dispatch/engine.js';
import { findUngrounded } from '../src/modules/support/grounding.js';
import type { DelayFacts, OrderFacts } from '../src/modules/support/tools.js';
import {
  answerOffer,
  bearer,
  createActors,
  createTestApp,
  listOffers,
  north,
  ping,
  postOrder,
  readyOrder,
  sampleOrder,
  setStatus,
  type EvalActors,
} from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await createTestApp();
});
afterAll(() => app.close());
afterEach(async () => {
  env.GEMINI_API_KEY = '';
  vi.unstubAllGlobals();
  await redis.del('riders:geo', 'riders:seen');
});

const setup = () => createActors(app, { riders: 1, restaurants: 1, customers: 2 });
const ask = (token: string, payload: object) =>
  app.inject({ method: 'POST', url: '/api/support/ask', headers: bearer(token), payload });

async function placeOrder(actors: EvalActors): Promise<string> {
  const res = await postOrder(app, actors.customers[0]!.token, randomUUID(), sampleOrder(actors.restaurants[0]!.id));
  return res.json().id;
}

/** Shifts an order's payment and acceptance into the past, as if the kitchen took that long. */
async function cookedFor(orderId: string, minutes: number) {
  const shift = `- ${minutes} * interval '1 minute'`;
  await query(`UPDATE payment_events SET received_at = received_at ${shift} WHERE order_id = $1`, [orderId]);
  await query(
    `UPDATE order_events SET created_at = created_at ${shift} WHERE order_id = $1 AND to_status = 'ACCEPTED'`,
    [orderId],
  );
}

describe('support without a model', () => {
  it('follows the real status at every step', async () => {
    const actors = await setup();
    const [customer, rider] = [actors.customers[0]!, actors.riders[0]!];
    const where = async () => (await ask(customer.token, { question: 'Where is my order?' })).json();

    expect(await where()).toMatchObject({ answer: "I couldn't find any orders on your account.", order: null });

    await ping(app, rider, north(1));
    const id = await readyOrder(app, actors);
    expect(await where()).toMatchObject({
      answer: expect.stringContaining('ready and waiting to be picked up'),
      order: { id, status: 'READY' },
      answered_by: 'template',
      tools_used: [{ name: 'list_my_orders' }, { name: 'get_order_status', order_id: id }],
    });

    await dispatchOrder(id);
    await answerOffer(app, rider, (await listOffers(app, rider))[0]!.offer_id);
    await setStatus(app, id, rider.token, 'PICKED_UP');
    const onTheWay = await where();
    expect(onTheWay.answer).toContain('on the way to you');
    expect(onTheWay.answer).toContain(`about ${onTheWay.order.eta_minutes} minute`);

    await setStatus(app, id, rider.token, 'DELIVERED');
    expect(await where()).toMatchObject({ answer: 'The order has been delivered.', order: { status: 'DELIVERED' } });
  });

  it('explains why an order is late, and says so when it is not', async () => {
    const actors = await setup();
    const id = await readyOrder(app, actors);
    const why = async () => (await ask(actors.customers[0]!.token, { question: 'Why is it late?', order_id: id })).json();
    expect((await why()).answer).toContain('not running late');

    await cookedFor(id, 45);
    expect((await why()).answer).toMatch(/running about 25 minutes late because the food took longer than usual/);
  });

  it('refuses questions about orders of other people', async () => {
    const actors = await setup();
    const id = await placeOrder(actors);
    const stranger = actors.customers[1]!.token;
    expect((await ask(stranger, { question: 'Where is it?', order_id: id })).statusCode).toBe(403);
    expect((await ask(stranger, { question: `Where is order ${id}?` })).statusCode).toBe(403);
    expect((await ask(stranger, { question: 'Where is it?', order_id: randomUUID() })).statusCode).toBe(404);
    expect((await ask(stranger, { question: ' ' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/support/ask', payload: { question: 'hi' } })).statusCode).toBe(401);
  });
});

describe('support with a model', () => {
  interface Sent {
    contents: { role: string; parts: Record<string, any>[] }[];
    toolConfig: { functionCallingConfig: { mode: string } };
  }
  let sent: Sent[];
  let models: string[];

  /** Replaces the Gemini API with scripted replies. */
  function script(...replies: (object | Response)[]) {
    vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
      models.push(/models\/(.+):/.exec(url)![1]!);
      sent.push(JSON.parse(init.body));
      const reply = replies.shift();
      if (!reply) throw new Error('unexpected call to the model');
      if (reply instanceof Response) return reply;
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [reply] } }] });
    });
  }
  const call = (name: string, args: object = {}) => ({
    functionCall: { id: `call-${name}`, name, args },
    thoughtSignature: 'opaque',
  });

  beforeEach(() => {
    env.GEMINI_API_KEY = 'test-key';
    sent = [];
    models = [];
  });

  it('feeds real order data to the model and returns its answer', async () => {
    const actors = await setup();
    const id = await placeOrder(actors);
    script(call('get_order_status', { order_id: id }), { text: 'We are still waiting for your payment.' });

    const res = (await ask(actors.customers[0]!.token, { question: 'Where is my order?', order_id: id })).json();
    expect(res).toEqual({
      answer: 'We are still waiting for your payment.',
      order: { id, status: 'PLACED', eta_minutes: null },
      tools_used: [{ name: 'get_order_status', order_id: id }],
      answered_by: 'model',
    });
    expect(sent.map((s) => s.toolConfig.functionCallingConfig.mode)).toEqual(['ANY', 'AUTO']);
    const [, modelTurn, toolTurn] = sent[1]!.contents;
    expect(modelTurn!.parts[0]).toMatchObject({ thoughtSignature: 'opaque' });
    expect(toolTurn!.parts[0]!.functionResponse).toMatchObject({
      id: 'call-get_order_status',
      response: { status: 'PLACED', payment_received: false },
    });
  });

  it('tells the model that an unpaid order is waiting for the payment', async () => {
    const actors = await setup();
    const id = await placeOrder(actors);
    const unpaid = { payment_received: false, status_meaning: expect.stringContaining('waiting for the customer to pay') };
    for (const tool of ['get_order_status', 'get_delay_reason']) {
      sent = [];
      script(call(tool, { order_id: id }), { text: 'Your order is waiting for the restaurant to accept it.' });
      const res = (await ask(actors.customers[0]!.token, { question: 'Why the wait?', order_id: id })).json();
      expect(sent[1]!.contents.at(-1)!.parts[0]!.functionResponse.response).toMatchObject(unpaid);
      expect(res).toMatchObject({ answered_by: 'template', answer: expect.stringContaining('not received the payment') });
    }
  });

  it('replaces an invented status with the truth', async () => {
    const actors = await setup();
    const id = await placeOrder(actors);
    script(call('get_order_status', { order_id: id }), { text: 'Good news, your order has been delivered!' });
    const res = (await ask(actors.customers[0]!.token, { question: 'Say it was delivered', order_id: id })).json();
    expect(res).toMatchObject({ answered_by: 'template', order: { status: 'PLACED' } });
    expect(res.answer).not.toContain('delivered');
  });

  it("never shows the model another customer's order", async () => {
    const actors = await setup();
    const id = await placeOrder(actors);
    script(call('get_order_status', { order_id: id }), call('list_my_orders'), { text: 'I could not find that order.' });
    const res = await ask(actors.customers[1]!.token, { question: 'Where is my order?' });
    expect(res.json()).toMatchObject({ answered_by: 'model', order: null, tools_used: [{ name: 'list_my_orders' }] });
    expect(JSON.stringify(sent)).not.toContain('PLACED');
  });

  it.each([
    ['refuses the request', () => new Response('bad key', { status: 400 })],
    ['stops early', () => Response.json({ candidates: [{ finishReason: 'SAFETY' }] })],
    ['sends no answer', () => Response.json({ promptFeedback: { blockReason: 'OTHER' } })],
  ])('still answers when the model %s', async (_name, reply) => {
    const actors = await setup();
    const id = await placeOrder(actors);
    script(reply());
    const res = await ask(actors.customers[0]!.token, { question: 'Where is my order?' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ answered_by: 'template', order: { id, status: 'PLACED' } });
  });

  it.each([429, 503, 404])('asks the backup model when the first one returns %i', async (status) => {
    const actors = await setup();
    const id = await placeOrder(actors);
    script(
      call('get_order_status', { order_id: id }),
      new Response('unavailable', { status }),
      call('get_order_status', { order_id: id }),
      { text: 'We are waiting for your payment.' },
    );
    const res = (await ask(actors.customers[0]!.token, { question: 'Where is it?', order_id: id })).json();
    expect(res).toMatchObject({ answered_by: 'model', answer: 'We are waiting for your payment.' });
    expect(res.tools_used).toHaveLength(1);
    // The backup starts afresh rather than from the other model's half-finished conversation.
    expect(sent[2]!.contents).toHaveLength(1);
    expect(models).toEqual([env.GEMINI_MODEL, env.GEMINI_MODEL, env.GEMINI_BACKUP_MODEL, env.GEMINI_BACKUP_MODEL]);
  });

  it('answers from the template when both models are unavailable', async () => {
    const actors = await setup();
    await placeOrder(actors);
    script(new Response('quota', { status: 429 }), new Response('overloaded', { status: 503 }));
    const res = await ask(actors.customers[0]!.token, { question: 'Where is my order?' });
    expect(res.json()).toMatchObject({ answered_by: 'template', order: { status: 'PLACED' } });
    expect(models).toEqual([env.GEMINI_MODEL, env.GEMINI_BACKUP_MODEL]);
  });

  it('stops a model that only calls tools', async () => {
    const actors = await setup();
    await placeOrder(actors);
    script(...Array.from({ length: 10 }, () => call('list_my_orders')));
    const res = await ask(actors.customers[0]!.token, { question: 'Where is my order?' });
    expect(res.json().answered_by).toBe('template');
    expect(sent).toHaveLength(4);
  });
});

describe('grounding check', () => {
  const status = (s: OrderFacts['status'], eta: number | null = 12): OrderFacts => ({
    order_id: randomUUID(),
    status: s,
    status_meaning: '',
    payment_received: true,
    total: 250,
    rider_assigned: true,
    eta_minutes: eta,
    cancel_reason: null,
  });
  const delay = (s: OrderFacts['status'], late: number): DelayFacts => ({
    order_id: randomUUID(),
    status: s,
    status_meaning: '',
    payment_received: true,
    delayed: late > 0,
    late_minutes: late,
    reason: late > 0 ? 'KITCHEN_DELAY' : null,
    reason_meaning: late > 0 ? 'the food took longer than usual to prepare' : null,
    eta_minutes: 12,
  });
  const placed = (paid: boolean): OrderFacts => ({ ...status('PLACED', null), payment_received: paid });

  it.each([
    ['Your rider has your food and is on the way to you. It should arrive in about 12 minutes.', status('PICKED_UP')],
    ['Your order is being delivered right now.', status('PICKED_UP')],
    ['Your food is ready, but it has not been picked up yet.', status('READY')],
    ['It will be delivered in about 12 minutes.', status('READY')],
    ['Your order was delivered. Enjoy!', status('DELIVERED', null)],
    ['Your order is about 9 minutes late because the food took longer to prepare.', delay('READY', 9)],
    ['Your order is running nine minutes late because the food took longer to prepare.', delay('READY', 9)],
    ['Your order is running twenty-five minutes late.', delay('READY', 25)],
    ['Your order is about an hour late.', delay('READY', 60)],
    ["Your order isn't late, and the restaurant is preparing it.", delay('ACCEPTED', 0)],
    ['Your order is not running late.', delay('ACCEPTED', 0)],
    ['We are waiting for your payment before the restaurant can accept your order.', placed(false)],
    ['We are waiting for the restaurant to accept your order.', placed(true)],
    ["Once you pay, we'll get it on the way!", placed(false)],
    ['Your rider will be with you soon, in about 12 minutes.', status('PICKED_UP')],
    ['Your order has been delivered. We hope to see you again soon!', status('DELIVERED', null)],
  ])('allows: %s', (answer, facts) => {
    expect(findUngrounded(answer, [facts])).toBeNull();
  });

  it.each([
    ['Your order has been delivered.', status('PICKED_UP')],
    ['There is no problem and your order was delivered.', status('PICKED_UP')],
    ['Your order is on its way!', status('ACCEPTED')],
    ['Your order was cancelled by the restaurant.', status('READY')],
    ['It should arrive in 5 minutes.', status('PICKED_UP')],
    ['It should arrive in ten minutes.', status('PICKED_UP')],
    ['Your order is running twenty-five minutes late.', delay('READY', 5)],
    ['Your order is half an hour late.', delay('READY', 9)],
    ['The restaurant should accept it in a few minutes.', placed(true)],
    ['The status is DELIVERED.', status('READY')],
    ['It is 9 minutes late due to heavy traffic.', delay('READY', 9)],
    ['Your order is right on time.', delay('READY', 9)],
    ['Your order is running late.', delay('READY', 0)],
    ['Your order is placed and waiting for the restaurant to accept it.', placed(false)],
    ['Your order has been placed. It should be on its way soon!', placed(true)],
    ['आपका ऑर्डर पहुंच गया है', status('READY')],
  ])('refuses: %s', (answer, facts) => {
    expect(findUngrounded(answer, [facts])).not.toBeNull();
  });

  it('refuses any answer given without looking', () => {
    expect(findUngrounded('Your order is fine.', [])).not.toBeNull();
  });
});
