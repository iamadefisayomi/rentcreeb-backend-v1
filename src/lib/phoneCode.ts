import { sendSms } from './sms';
import { sendWhatsappCode, whatsappOtpOn } from './whatsapp';

/**
 * Sends a one-time code to a phone: by WhatsApp first when WHATSAPP_OTP=on (cheaper, reaches DND numbers), and by
 * SMS when WhatsApp is off or didn't take it (no WhatsApp on that number, template not approved, Meta down).
 */
export async function sendPhoneCode(phone: string, code: string, smsText: string): Promise<'whatsapp' | 'sms'> {
  if (whatsappOtpOn() && (await sendWhatsappCode(phone, code)).ok) return 'whatsapp';
  await sendSms(phone, smsText);
  return 'sms';
}
