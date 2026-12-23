import { db } from '../lib/supabase';
import { env } from '../config/env';
import { makeLinkToken } from '../lib/webAuth';
import { sendEmail } from '../lib/email';
import { layout } from './mailing';

/**
 * Password reset for the app, the website and the admin dashboard: one RentCreeb-designed email (sent through Resend,
 * not Supabase's default template) with a link to the website's reset page (RESET_LINK_URL, https://rentcreeb.com/reset/password/new).
 * The link is valid for one hour and only once: it is tied to the account's last update, so it stops working as
 * soon as the password changes.
 */
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const maskEmail = (e: string) => e.replace(/^(.)(.*)(.@.*)$/, (_m, a, b, c) => a + '•'.repeat(Math.min(6, b.length)) + c);

/** Always 200 to callers: never reveals whether an account exists. Returns true when an email was sent. */
export async function sendPasswordReset(profileId: string, email: string, firstName?: string | null): Promise<boolean> {
  const { data: u } = await db.auth.admin.getUserById(profileId);
  if (!u.user) return false;
  const token = makeLinkToken('reset', profileId, 3600, u.user.updated_at ?? '');
  const base = env.RESET_LINK_URL;
  const link = `${base}${base.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
  const when = new Date().toLocaleString('en-NG', { timeZone: 'Africa/Lagos', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  return sendEmail(email, 'Reset your RentCreeb password', passwordResetEmailHtml(firstName ?? '', email, link, when), { key: 'email.password_reset' });
}

/** The full email (also used to preview it). */
export const passwordResetEmailHtml = (name: string, email: string, link: string, when: string) =>
  layout(resetEmail(name, email, link, when), { kind: 'service', preheader: 'Use this secure link to choose a new password. It expires in 1 hour.' });

function resetEmail(name: string, email: string, link: string, when: string) {
  const blue = '#2563eb';
  return `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">
  <tr><td align="center" style="padding:4px 0 20px">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
      <td align="center" valign="middle" width="64" height="64" style="width:64px;height:64px;border-radius:32px;background:#eaf0ff;font-size:28px;line-height:64px;text-align:center">&#128274;</td>
    </tr></table>
  </td></tr>
  <tr><td align="center" style="padding:0 0 8px;font-size:24px;line-height:32px;font-weight:bold;color:#111a33">Reset your password</td></tr>
  <tr><td align="center" style="padding:0 8px 24px;font-size:15px;line-height:24px;color:#4b5563">
    Hi ${esc(name || 'there')}, we received a request to reset the password for the RentCreeb account
    <span style="color:#111a33;font-weight:bold;white-space:nowrap">${esc(maskEmail(email))}</span>.
  </td></tr>
  <tr><td align="center" style="padding:0 0 12px">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
      <td align="center" bgcolor="${blue}" style="border-radius:12px;background:${blue}">
        <a href="${esc(link)}" target="_blank" style="display:inline-block;padding:15px 34px;font-size:16px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:12px">Choose a new password</a>
      </td>
    </tr></table>
  </td></tr>
  <tr><td align="center" style="padding:0 0 28px;font-size:13px;line-height:20px;color:#6b7280">
    This link expires in <b style="color:#111a33">1 hour</b> and can only be used once.
  </td></tr>
  <tr><td style="padding:0 0 24px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;background:#f5f8ff;border:1px solid #dbe5ff;border-radius:12px">
      <tr><td style="padding:16px 18px;font-size:13px;line-height:20px;color:#374151">
        <b style="color:#111a33">Didn't ask for this?</b> You can safely ignore this email: your password won't change.
        Never share this link with anyone. RentCreeb staff will never ask for it.
        <div style="padding-top:8px;font-size:12px;color:#6b7280">Requested ${esc(when)} (Lagos time)</div>
      </td></tr>
    </table>
  </td></tr>
  <tr><td style="border-top:1px solid #e5e7eb;padding:18px 0 0;font-size:12px;line-height:18px;color:#6b7280">
    Button not working? Copy and paste this link into your browser:<br>
    <a href="${esc(link)}" style="color:${blue};word-break:break-all;text-decoration:underline">${esc(link)}</a>
  </td></tr>
</table>`;
}
