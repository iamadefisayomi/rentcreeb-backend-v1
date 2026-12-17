/**
 * RentCreeb's email addresses (all on rentcreeb.com). Two real inboxes receive everything:
 *   admin@   ← billings@, privacy@, legal@, security@, careers@, partners@, press@, alerts@
 *   support@ ← hello@, enquiry@, verify@, trust@, news@
 * no-reply@ (EMAIL_FROM) sends sign-in codes, password resets and other automatic mail.
 *
 * `sender` on sendEmail picks one of these as the From address (with its display name) and, unless a replyTo is
 * given, as the reply-to, so a reply reaches the right team.
 */
export const MAILBOXES = {
  billing: { address: 'billings@rentcreeb.com', name: 'RentCreeb Billing' },
  support: { address: 'support@rentcreeb.com', name: 'RentCreeb Support' },
  privacy: { address: 'privacy@rentcreeb.com', name: 'RentCreeb Privacy' },
  careers: { address: 'careers@rentcreeb.com', name: 'RentCreeb Careers' },
  verify: { address: 'verify@rentcreeb.com', name: 'RentCreeb Verification' },
  security: { address: 'security@rentcreeb.com', name: 'RentCreeb Security' },
  trust: { address: 'trust@rentcreeb.com', name: 'RentCreeb Trust & Safety' },
  legal: { address: 'legal@rentcreeb.com', name: 'RentCreeb Legal' },
  partners: { address: 'partners@rentcreeb.com', name: 'RentCreeb Partnerships' },
  press: { address: 'press@rentcreeb.com', name: 'RentCreeb Press' },
  news: { address: 'news@rentcreeb.com', name: 'RentCreeb' },
  hello: { address: 'hello@rentcreeb.com', name: 'RentCreeb' },
} as const;
export type Mailbox = keyof typeof MAILBOXES;

/** Which mailbox sends the email for each notification type (others come from no-reply@). */
const BY_TYPE: Record<string, Mailbox> = {};
const add = (box: Mailbox, types: string[]) => types.forEach((t) => { BY_TYPE[t] = box; });
add('billing', ['payment_success', 'rent_paid', 'rent_reminder', 'late_fee', 'bill', 'utility', 'subscription_active', 'subscription_expiring', 'subscription_expired',
  'payment_released', 'escrow_released', 'withdrawal_update', 'wallet_adjustment', 'refund', 'rentsave', 'cotenancy_payment']);
add('verify', ['verified', 'verification', 'verification_failed', 'verification_update', 'verification_retry']);
add('security', ['security_alert']);
add('trust', ['scam_alert', 'dispute', 'report_submitted', 'report_update', 'report_countered', 'account_restored']);
add('support', ['support', 'support_update']);
export const mailboxForType = (type: string): Mailbox | undefined => BY_TYPE[type];
