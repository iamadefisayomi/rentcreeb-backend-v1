-- Two-factor sign-in: after the password (or Google / Apple), a 6-digit code sent by SMS or email.
-- profiles.two_factor_method: null = off, 'sms' or 'email' = on. Changed only by the API after a code check
-- (PATCH /users/me does not accept it, and profiles have no client write policy).
alter table profiles add column if not exists two_factor_method text check (two_factor_method in ('sms', 'email'));
alter table profiles add column if not exists two_factor_enabled_at timestamptz;

-- Codes for signing in (login_2fa) and for turning 2FA on or off (two_factor).
alter table otp_codes drop constraint if exists otp_codes_purpose_check;
alter table otp_codes add constraint otp_codes_purpose_check
  check (purpose in ('phone_verify', 'booking_confirm', 'booking_inspection', 'login_2fa', 'two_factor'));
