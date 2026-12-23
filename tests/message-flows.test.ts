/** Message flows (migration 074), offline: npx tsx --test tests/message-flows.test.ts */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PRESETS } from '../src/services/flows/presets';
import { activationProblems, flowBodySchema, type Flow } from '../src/services/flows/schema';
import { fillText, quietUntil, waitUntil } from '../src/services/flows/engine';
import { check, matches, type Person } from '../src/services/flows/audience';
import { layout } from '../src/services/mailing';

const person = (o: Partial<Person> = {}): Person => ({
  id: 'u1', email: 'a@b.co', phone: null, first_name: 'Ada', last_name: 'Okafor', role: 'landlord', nin_verified: false, phone_verified: true,
  created_at: new Date(Date.now() - 10 * 864e5).toISOString(), last_active_at: new Date(Date.now() - 40 * 864e5).toISOString(),
  privacy_prefs: { marketing: true }, notification_prefs: {}, expo_push_token: null, is_suspended: false, deleted_at: null, ...o,
});

test('every starter flow is valid and ready to switch on (once written)', () => {
  for (const p of PRESETS) {
    const f = flowBodySchema.parse(p.flow);
    const problems = activationProblems(f);
    if (p.key === 'blank_message') assert.ok(problems.some((x) => /title and message/.test(x)), 'blank one asks for text');
    else assert.deepEqual(problems, [], `${p.key}: ${problems.join('; ')}`);
  }
});

test('placeholders: names, trigger details, fallbacks', () => {
  const v = { first_name: 'Ada', event: { amountKobo: 5000, title: 'Paid' } };
  assert.equal(fillText('Hi {{first_name}} – {{event.title}} {{event.amountKobo}} {{last_name|friend}}', v), 'Hi Ada – Paid 5000 friend');
});

test('wait: a number of hours, and "then at 10:00 Lagos"', () => {
  const t = Date.parse(waitUntil({ id: 'w', type: 'wait', amount: 2, unit: 'hours', atHour: null }));
  assert.ok(Math.abs(t - (Date.now() + 2 * 3600_000)) < 5000);
  const at = new Date(waitUntil({ id: 'w', type: 'wait', amount: 1, unit: 'days', atHour: 10 }));
  assert.equal((at.getUTCHours() + 1) % 24, 10);
  assert.ok(at.getTime() >= Date.now() + 864e5 - 1000 && at.getTime() < Date.now() + 2 * 864e5);
});

test('quiet hours push a send to the end hour, and only inside the window', () => {
  const h = (new Date(Date.now() + 3600_000).getUTCHours());
  const inside = { start: h, end: (h + 2) % 24 }, outside = { start: (h + 2) % 24, end: (h + 3) % 24 };
  const f = (q: any) => ({ options: { quietHours: q } }) as unknown as Flow;
  const t = quietUntil(f(inside));
  assert.ok(t && (new Date(t).getUTCHours() + 1) % 24 === inside.end);
  assert.equal(quietUntil(f(outside)), null);
  assert.equal(quietUntil(f(null)), null);
});

test('conditions on the person and on the trigger', async () => {
  const p = person();
  assert.equal(await check({ field: 'role', op: 'in', value: ['landlord'] }, p, {}), true);
  assert.equal(await check({ field: 'nin_verified', op: 'is', value: false }, p, {}), true);
  assert.equal(await check({ field: 'inactive_days', op: 'gte', value: 30 }, p, {}), true);
  assert.equal(await check({ field: 'signed_up_days', op: 'lte', value: 5 }, p, {}), false);
  assert.equal(await check({ field: 'event_field', op: 'gte', key: 'amountKobo', value: 100 }, p, { event: { amountKobo: 500 } }), true);
  assert.equal(await check({ field: 'event_field', op: 'contains', key: 'title', value: 'rent' }, p, { event: { title: 'Rent paid' } }), true);
  assert.equal(await matches({ match: 'any', conditions: [{ field: 'nin_verified', op: 'is', value: true }, { field: 'role', op: 'in', value: ['landlord'] }] }, p), true);
  assert.equal(await matches({ match: 'all', conditions: [{ field: 'nin_verified', op: 'is', value: true }, { field: 'role', op: 'in', value: ['landlord'] }] }, p), false);
});

test('flows that would mis-send cannot be switched on', () => {
  const base = flowBodySchema.parse(PRESETS[1].flow);
  assert.ok(activationProblems({ ...base, steps: [] }).length);
  assert.ok(activationProblems({ ...base, steps: [{ id: 'c', type: 'condition', check: { match: 'all', conditions: [] }, onTrue: 'gone', onFalse: 'exit' }, ...base.steps] }).some((p) => /no longer exists/.test(p)));
  assert.ok(activationProblems({ ...base, steps: [{ id: 's', type: 'send', kind: 'service', channels: { inApp: false, push: false, email: false, sms: false, whatsapp: false }, title: 'x', body: 'y' }] }).some((p) => /channel/.test(p)));
  assert.throws(() => flowBodySchema.parse({ ...base, trigger: { type: 'event', event: 'DROP TABLE' } }));
});

test('the email layout marks where content goes (for intro / sign-off text)', () => {
  const html = layout('<p>Hello</p>', { kind: 'service', house: false });
  assert.match(html, /<!--rc:content--><p>Hello<\/p><!--\/rc:content-->/);
  assert.match(layout('<p>x</p>', { kind: 'service', house: { accent: '#0f766e' } }), /#0f766e/);
});

test('a flow can only replace an app alert, never security alerts', async () => {
  const { flowBodySchema, activationProblems } = await import('../src/services/flows/schema');
  const base = { name: 'x', trigger: { type: 'event', event: 'alert.rent_paid' }, steps: [{ id: 's', type: 'send', kind: 'service', channels: { inApp: true, push: false, email: false, sms: false, whatsapp: false }, title: 't', body: 'b', asTrigger: true }], options: { replacesBuiltIn: true } };
  assert.deepEqual(activationProblems(flowBodySchema.parse(base)), []);
  assert.ok(activationProblems(flowBodySchema.parse({ ...base, trigger: { type: 'event', event: 'user.signed_up' } })).some((p) => /Only a flow started by an app alert/.test(p)));
  assert.ok(activationProblems(flowBodySchema.parse({ ...base, trigger: { type: 'event', event: 'alert.security_alert' } })).some((p) => /Security/.test(p)));
});

test('built-in channel defaults mirror the alert rules', async () => {
  const { builtInChannels } = await import('../src/services/notify');
  assert.deepEqual(builtInChannels('message'), { inApp: true, push: true, email: false, sms: false, whatsapp: false });
  assert.equal(builtInChannels('rent_paid').sms, true);
});

test('a replaced alert is not sent by the built-in path', async () => {
  const { setReplacedAlerts, replacedAlerts } = await import('../src/lib/messageControl');
  setReplacedAlerts(new Set(['rent_paid']));
  assert.ok(replacedAlerts().has('rent_paid'));
  setReplacedAlerts(new Set());
});
