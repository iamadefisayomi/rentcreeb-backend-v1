// Test-only API server: same app, no scheduler, and no outbound SMS / push / email (pre-set env wins over .env).
for (const k of ['SMARTSMS_USERNAME', 'SMARTSMS_API_KEY', 'AT_API_KEY', 'RESEND_API_KEY', 'SMTP_HOST', 'SMTP_PASS', 'SENDGRID_API_KEY', 'BREVO_API_KEY']) process.env[k] = '';
const { Expo } = await import('expo-server-sdk');
(Expo.prototype as any).sendPushNotificationsAsync = async (msgs: unknown[]) => msgs.map(() => ({ status: 'ok', id: 'e2e-suppressed' }));
const { createApp } = await import('../src/app');
createApp().listen(4011, '127.0.0.1', () => console.log('e2e API on 4011 (no scheduler, no SMS/push/email)'));
