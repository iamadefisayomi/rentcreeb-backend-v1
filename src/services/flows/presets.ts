import type { FlowBody } from './schema';

/** Starter flows: copied into a new draft, then edited freely. Nothing here runs by itself. */
const email = (subject: string, html: string) => ({ subject, preheader: null, html, from_name: null, reply_to: null });
const ch = (c: Partial<Record<'inApp' | 'push' | 'email' | 'sms' | 'whatsapp', boolean>>) => ({ inApp: false, push: false, email: false, sms: false, whatsapp: false, ...c });
const base = { audience: { match: 'all' as const, conditions: [] }, options: { reentry: 'once' as const, cooldownDays: 30, quietHours: { start: 21, end: 8 }, goal: null, maxPerRun: 5000, replacesBuiltIn: false } };

export const PRESETS: { key: string; name: string; about: string; flow: FlowBody }[] = [
  {
    key: 'blank_message', name: 'Single message', about: 'One message when something happens. Pick the trigger and write it.',
    flow: { ...base, name: 'New message', description: null, trigger: { type: 'event', event: 'user.signed_up' },
      steps: [{ id: 'send1', type: 'send', kind: 'service', channels: ch({ inApp: true, push: true }), title: '', body: '' }] },
  },
  {
    key: 'welcome', name: 'Welcome series', about: 'Welcome on sign-up, then nudges to verify and (for landlords) to list a first property.',
    flow: {
      ...base, name: 'Welcome series', description: 'New people: welcome, verify identity, first listing.', trigger: { type: 'event', event: 'user.signed_up' },
      options: { ...base.options, goal: null },
      steps: [
        { id: 'welcome', type: 'send', name: 'Welcome', kind: 'service', channels: ch({ inApp: true, push: true, email: true }), title: 'Welcome to RentCreeb, {{first_name|there}} 👋', body: 'Find verified homes, pay rent safely and keep every receipt in one place.',
          email: email('Welcome to RentCreeb, {{first_name|there}} 👋', '<h1>Welcome, {{first_name|there}}!</h1>\n<p>RentCreeb helps you find verified homes, pay rent safely and keep every receipt in one place.</p>\n<p><a class="btn" href="{{app_url}}">Open RentCreeb</a></p>') },
        { id: 'wait1', type: 'wait', amount: 2, unit: 'days', atHour: 10 },
        { id: 'verified', type: 'condition', name: 'Already verified?', check: { match: 'all', conditions: [{ field: 'nin_verified', op: 'is', value: true }] }, onTrue: 'wait2', onFalse: 'next' },
        { id: 'verify', type: 'send', name: 'Verify nudge', kind: 'service', channels: ch({ inApp: true, push: true, email: true }), title: 'Verify your identity in 2 minutes', body: 'Verified people get replies faster and can use protected payments. Verify with your NIN in the app.', link: '/verify' },
        { id: 'wait2', type: 'wait', amount: 3, unit: 'days', atHour: 10 },
        { id: 'landlord', type: 'condition', name: 'Landlord without a listing?', check: { match: 'all', conditions: [{ field: 'role', op: 'in', value: ['landlord', 'estate_manager', 'agent'] }, { field: 'has_listing', op: 'is', value: false }] }, onTrue: 'next', onFalse: 'exit' },
        { id: 'list', type: 'send', name: 'First listing', kind: 'service', channels: ch({ inApp: true, push: true, email: true }), title: 'List your first property', body: 'Listing is free and verified tenants can book inspections straight away.', link: '/listings/new' },
      ],
    },
  },
  {
    key: 'winback', name: 'Win back inactive people', about: 'Every morning, people away 30+ days get a friendly nudge (at most every 60 days).',
    flow: {
      ...base, name: 'Win back inactive people', description: null, trigger: { type: 'segment', hour: 10, weekdays: [] },
      audience: { match: 'all', conditions: [{ field: 'inactive_days', op: 'gte', value: 30 }, { field: 'signed_up_days', op: 'gte', value: 30 }] },
      options: { ...base.options, reentry: 'cooldown', cooldownDays: 60 },
      steps: [{ id: 'nudge', type: 'send', kind: 'service', channels: ch({ push: true, email: true }), title: 'New homes since your last visit', body: 'Hi {{first_name|there}}, there are new verified listings near you. Take a look.' }],
    },
  },
  {
    key: 'verify_nudge', name: 'Identity check reminder', about: 'Daily: people 3+ days in who still haven’t verified. Ends as soon as they verify.',
    flow: {
      ...base, name: 'Identity check reminder', description: null, trigger: { type: 'segment', hour: 11, weekdays: [] },
      audience: { match: 'all', conditions: [{ field: 'nin_verified', op: 'is', value: false }, { field: 'signed_up_days', op: 'gte', value: 3 }] },
      options: { ...base.options, goal: { match: 'all', conditions: [{ field: 'nin_verified', op: 'is', value: true }] } },
      steps: [
        { id: 'r1', type: 'send', kind: 'service', channels: ch({ inApp: true, push: true }), title: 'Finish verifying your identity', body: 'It takes 2 minutes with your NIN and keeps everyone on RentCreeb safe.', link: '/verify' },
        { id: 'w1', type: 'wait', amount: 4, unit: 'days', atHour: 11 },
        { id: 'r2', type: 'send', kind: 'service', channels: ch({ push: true, email: true }), title: 'Still need to verify?', body: 'Landlords reply faster to verified tenants. Verify now in the app.', link: '/verify' },
      ],
    },
  },
  {
    key: 'rent_thanks', name: 'After rent is paid', about: 'A day after rent is paid: thank them and ask for a review.',
    flow: {
      ...base, name: 'After rent is paid', description: null, trigger: { type: 'event', event: 'alert.rent_paid' }, options: { ...base.options, reentry: 'always' },
      steps: [
        { id: 'w', type: 'wait', amount: 1, unit: 'days', atHour: 12 },
        { id: 'thanks', type: 'send', kind: 'service', channels: ch({ inApp: true, push: true }), title: 'Thanks for paying through RentCreeb', body: 'Your receipt is saved in the app. Got a minute to tell us how it went?' },
      ],
    },
  },
  {
    key: 'big_payment', name: 'Tell staff about big payments', about: 'Emails the team when a payment above ₦1,000,000 lands.',
    flow: {
      ...base, name: 'Big payment alert', description: null, trigger: { type: 'event', event: 'alert.payment_success' }, options: { ...base.options, reentry: 'always', quietHours: null },
      audience: { match: 'all', conditions: [{ field: 'event_field', op: 'gte', key: 'amountKobo', value: 100_000_000 }] },
      steps: [{ id: 'staff', type: 'staff', to: [], subject: 'Big payment: {{event.title}}', body: '{{event.body}}' }],
    },
  },
];
