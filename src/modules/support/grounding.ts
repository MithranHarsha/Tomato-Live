import type { OrderStatus } from '../orders/state-machine.js';
import type { ToolBox } from './tools.js';

/** Phrases that state something about an order, and the statuses in which they are true. */
const STATUS_CLAIMS: [RegExp, OrderStatus[]][] = [
  [/(?<!being )\b(delivered|arrived|dropped off)\b/i, ['DELIVERED']],
  [/\bcancel(l?ed|lation)\b/i, ['CANCELLED']],
  [
    /\b(picked up|collected|out for delivery|being delivered|has (your|the) (food|order)|(on (its|the|their) way|en route)(?! to (the (restaurant|kitchen)|collect|pick)))\b/i,
    ['PICKED_UP', 'DELIVERED'],
  ],
  [/\b(food|order|meal|it) is (now )?ready\b/i, ['READY', 'PICKED_UP', 'DELIVERED']],
  [/\b(preparing|prepared|cooking|cooked|in the kitchen)\b/i, ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED']],
];

const LATE = /\b(late|delayed|behind schedule|overdue)\b/i;
const ON_TIME = /\b(on time|on schedule|on track|no delay)\b|\b(not|n['’]t) (\w+ )?(late|delayed)\b/i;

/** Before payment the restaurant has nothing to act on, so an answer has to mention the payment. */
const WAITS_FOR_RESTAURANT = /\b(restaurant|kitchen|accept\w*|confirm\w*)\b/i;
const PAYMENT = /\b(pay|paid|payments?|paying|unpaid)\b/i;

/** A promise of speed, which only an ETA can back up. */
const SOON = /\b(soon|shortly|any (moment|minute)|(few|couple of) (minutes|moments)|right away|momentarily)\b/i;

/** Explanations a model tends to make up. None of the tools can report these. */
const MADE_UP_CAUSE = /\b(traffic|weather|rain\w*|storm\w*|accident|breakdown|broke down|puncture|high demand|busy|rush|staff\w*|technical)\b/i;

/** Clauses about what has not happened, or only might, are not claims that it did. */
const NOT_A_CLAIM = /\b(not|never|no|yet|once|when|if|until|before|after|will|should|would|can|could|to be)\b|(n['’]t|['’]ll)\b/i;

const UUID = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
const NUMBER = /\d+(?:\.\d+)?/g;
const UNITS = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = 'twenty thirty forty fifty sixty'.split(' ');
/** Amounts of time in words, which would slip past the number check. */
const SPELLED_TIME = new RegExp(
  `\\b(?:(half an)|(an?)|(?:(${TENS.join('|')})(?:[ -](${UNITS.join('|')}))?|(${UNITS.join('|')})))[ -](minute|hour)s?\\b`,
  'gi',
);

/** The minutes meant by a SPELLED_TIME match: "twenty-five minutes" is 25, "half an hour" is 30. */
function spelledMinutes([, half, a, tens, unit, single, scale]: RegExpExecArray): number {
  const word = (w: string | undefined) => (w ? UNITS.indexOf(w.toLowerCase()) + 1 : 0);
  const amount = half ? 0.5 : a ? 1 : tens ? (TENS.indexOf(tens.toLowerCase()) + 2) * 10 + word(unit) : word(single);
  return scale!.toLowerCase() === 'hour' ? amount * 60 : amount;
}
const STATUS_NAME = /\b(PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED)\b/g;

/**
 * Checks an answer against what the tools returned. Numbers, statuses, lateness and
 * causes must all match the data. It leans towards refusing, since a refused answer
 * is simply replaced by a templated one.
 *
 * Returns the problem, or null if the answer holds up.
 */
export function findUngrounded(answer: string, results: ToolBox['results']): string | null {
  if (results.length === 0) return 'no order was looked up';
  // Orders looked up by id say what the answer is about; a list alone is the next best thing.
  const byId = results.flatMap((r) => ('order_id' in r ? [r] : []));
  const seen = byId.length > 0 ? byId : results.flatMap((r) => ('orders' in r ? r.orders : []));
  const statuses = new Set(seen.map((o) => o.status));
  const delays = byId.flatMap((r) => ('delayed' in r ? [r.delayed] : []));

  const open = seen.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED');
  const unpaid = open.length > 0 && open.every((o) => !o.payment_received);
  const hasEta = byId.some((o) => o.eta_minutes !== null);

  // The phrases here only cover English.
  if (/[^\P{L}\p{Script=Latin}]/u.test(answer)) return 'not written in English';

  const text = answer.replace(UUID, '');
  const data = JSON.stringify(results).replace(UUID, '');
  const numbers = new Set((data.match(NUMBER) ?? []).map(Number));
  const madeUp =
    (text.match(NUMBER) ?? []).find((n) => !numbers.has(Number(n))) ??
    [...text.matchAll(SPELLED_TIME)].find((m) => !numbers.has(spelledMinutes(m)))?.[0] ??
    (text.match(STATUS_NAME) ?? []).find((s) => !statuses.has(s as OrderStatus));
  if (madeUp) return `"${madeUp}" is not in the data`;

  const cause = MADE_UP_CAUSE.exec(text)?.[0];
  if (cause && !data.toLowerCase().includes(cause.toLowerCase())) return `"${cause}" is not in the data`;

  if (unpaid && WAITS_FOR_RESTAURANT.test(text) && !PAYMENT.test(text)) return 'leaves out that the order is unpaid';
  const promise = SOON.exec(text)?.[0];
  if (promise && open.length > 0 && !hasEta) return `"${promise}", but there is no ETA`;

  for (const clause of text.split(/[.!?;,\n]+|\b(?:and|but|so|because)\b/)) {
    if (ON_TIME.test(clause)) {
      if (delays.includes(true)) return `"${clause.trim()}", but it is late`;
      continue;
    }
    if (NOT_A_CLAIM.test(clause)) continue;
    if (LATE.test(clause) && !delays.includes(true)) return `"${clause.trim()}", but no delay was found`;
    for (const [phrase, truthful] of STATUS_CLAIMS) {
      if (phrase.test(clause) && !truthful.some((s) => statuses.has(s))) return `"${clause.trim()}" is not true`;
    }
  }
  return null;
}
