// Imported first by payment tests: a made-up key set before the app's settings load (dotenv never overrides it),
// so the tests never use the real Paystack key.
process.env.PAYSTACK_SECRET_KEY = 'sk_test_unit_only_not_a_real_key';
