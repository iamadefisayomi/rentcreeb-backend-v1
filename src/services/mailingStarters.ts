/**
 * Built-in starter templates for Admin → Mailing → Templates ("Add starter templates").
 * Bodies are HTML fragments: services/mailing.ts `layout()` adds the logo, card, footer and unsubscribe links.
 * Styles are inline because many email apps strip <style>. Merge tags: see `merge()` in services/mailing.ts.
 */
export type StarterTemplate = { name: string; subject: string; preheader: string; html: string };

const BTN = 'display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:9px;font-weight:600';
const MUTED = 'color:#5b6680;font-size:13px';
const button = (href: string, text: string) => `<p style="margin:22px 0"><a href="${href}" class="btn" style="${BTN}">${text}</a></p>`;
const box = (inner: string, bg = '#f4f6fb') => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 16px"><tr><td style="background:${bg};border-radius:10px;padding:16px 18px">${inner}</td></tr></table>`;
/** First line of service templates: campaigns started from them default to "service" (services/mailing.ts splitDesign). */
const SERVICE = '<!--rc:design {"kind":"service"}-->\n';
const item = (title: string, text: string) => `<p style="margin:0 0 12px"><strong>${title}</strong><br>${text}</p>`;
/** A listing card with placeholder text the admin replaces before sending. */
const listing = (n: number) => box(
  `<p style="margin:0 0 4px;font-weight:700;font-size:16px">[Listing ${n} title, e.g. 2-bedroom flat, Yaba]</p>` +
  `<p style="margin:0 0 8px;${MUTED}">[Area, City] · [₦ price per year]</p>` +
  `<p style="margin:0"><a href="{{app_url}}" style="color:#2563eb;font-weight:600">View this home →</a></p>`);

export const STARTER_TEMPLATES: StarterTemplate[] = [
  {
    name: 'Welcome to RentCreeb',
    subject: 'Welcome to RentCreeb, {{first_name|there}} 👋',
    preheader: 'Find verified homes, trusted agents and reliable artisans, all in one app.',
    html: `<h1>Welcome to RentCreeb, {{first_name|there}}!</h1>
<p>We're glad you're here. RentCreeb makes renting in Nigeria simpler and safer, whether you're looking for a home, letting one out or offering your services.</p>
${box(item('🏠 Find a home', 'Browse listings with real photos, clear prices and verified landlords and agents.') +
  item('🛡️ Rent safely', 'Chat, call and pay inside the app so your money and details stay protected.') +
  item('🔧 Get things fixed', 'Book trusted artisans for plumbing, electrical work, cleaning and more.'))}
<p>Start by completing your profile and verifying your identity. Verified users get faster replies and more trust.</p>
${button('{{app_url}}', 'Open RentCreeb')}
<p>Questions? Just reply to this email. A real person will get back to you.</p>
<p>Welcome aboard,<br>The RentCreeb team</p>`,
  },
  {
    name: 'Monthly newsletter',
    subject: 'Your RentCreeb monthly: [Month] highlights',
    preheader: "What's new on RentCreeb, renting tips and homes worth a look this month.",
    html: `<h1>[Month] on RentCreeb</h1>
<p>Hi {{first_name|there}}, here's your roundup of what happened this month and what's coming next.</p>
<h2>📰 What's new</h2>
<p>[Two or three sentences about a new feature, a city you've launched in, or a milestone.]</p>
<h2>💡 Renting tip of the month</h2>
${box('<p style="margin:0">[A short, practical tip, e.g. "Always inspect a property in person, or by live video call in the app, before paying anything."]</p>')}
<h2>🏙️ Popular this month</h2>
<p>[One line about trending areas or prices, e.g. "Demand for self-contained flats in Ikeja rose 20% this month."]</p>
${button('{{app_url}}', 'See what’s new')}
<p>Until next month,<br>The RentCreeb team</p>`,
  },
  {
    name: 'New listings near you',
    subject: 'New homes just listed in {{attributes.city|your area}}',
    preheader: 'Fresh, verified listings picked for you. Good homes go fast.',
    html: `<h1>Fresh listings for you, {{first_name|there}}</h1>
<p>These homes were just added in {{attributes.city|your area}}. Good homes go fast, so take a look today.</p>
${listing(1)}
${listing(2)}
${listing(3)}
${button('{{app_url}}', 'Browse all listings')}
<p style="${MUTED}">Tip: save your search in the app and turn on notifications to hear about new homes first.</p>`,
  },
  {
    name: 'List your property (landlords & agents)',
    subject: 'Find good tenants faster with RentCreeb',
    preheader: 'List your property for free and reach verified tenants looking right now.',
    html: `<h1>Have a property to let, {{first_name|there}}?</h1>
<p>Thousands of renters search RentCreeb every week. List your property and reach verified tenants who are ready to move.</p>
${box(item('✅ Verified tenants', 'Every renter verifies their identity, so you know who you’re talking to.') +
  item('📸 Listings that stand out', 'Add photos, video and clear pricing in a few minutes.') +
  item('💬 Everything in one place', 'Chat, schedule inspections and manage enquiries right in the app.') +
  item('💳 Secure payments', 'Receive rent through the app with clear records for every payment.'))}
${button('{{app_url}}', 'List a property')}
<p>Managing several properties? Reply to this email and our team will help you get set up.</p>
<p>The RentCreeb team</p>`,
  },
  {
    name: 'Stay safe: avoid rental scams',
    subject: '5 ways to spot a rental scam',
    preheader: 'Never pay before you inspect. Here is how to protect yourself.',
    html: `<h1>Rent safely, {{first_name|there}}</h1>
<p>Rental scams are common, but they're easy to avoid once you know the signs. Here's how to protect yourself:</p>
${box(item('1. Never pay before you inspect', 'Visit the property in person or use a live video call in the app before sending any money.') +
  item('2. Keep chats and payments in RentCreeb', 'If someone asks you to move to WhatsApp or pay into a personal account, be careful.') +
  item('3. Watch for prices that are too good to be true', 'A much lower price than similar homes nearby is a common warning sign.') +
  item('4. Check for the verified badge', 'Verified landlords and agents have confirmed their identity with us.') +
  item('5. Don’t give in to pressure', 'Scammers often push you to "pay now before someone else does". Take your time.'), '#fff7ed')}
<p>If something feels wrong, report the listing or user from the app. Our team reviews every report.</p>
${button('{{app_url}}', 'Open RentCreeb')}
<p>Stay safe,<br>The RentCreeb team</p>`,
  },
  {
    name: 'New feature announcement',
    subject: 'New on RentCreeb: [feature name]',
    preheader: '[One line about what the new feature lets people do.]',
    html: `<p style="margin:0 0 8px"><span style="display:inline-block;background:#dbeafe;color:#1d4ed8;font-size:12px;font-weight:700;padding:4px 10px;border-radius:999px">NEW</span></p>
<h1>[Feature name] is here</h1>
<p>Hi {{first_name|there}}, we've just launched something we think you'll love.</p>
<p>[Two or three sentences explaining the feature and the problem it solves.]</p>
<h2>How it works</h2>
${box(item('1.', '[First step]') + item('2.', '[Second step]') + item('3.', '[Third step]'))}
${button('{{app_url}}', 'Try it now')}
<p style="${MUTED}">Update the app to the latest version if you don't see it yet.</p>
<p>The RentCreeb team</p>`,
  },
  {
    name: 'We miss you (re-engagement)',
    subject: "It's been a while, {{first_name|there}}",
    preheader: "Here's what you've missed on RentCreeb. New homes are waiting.",
    html: `<h1>We miss you, {{first_name|there}}</h1>
<p>It's been a while since you last visited RentCreeb, and a lot has changed:</p>
${box(item('🏠 More homes', 'New verified listings are added every day across more cities.') +
  item('📞 In-app calls', 'Talk to landlords and agents without sharing your phone number.') +
  item('🔧 Trusted artisans', 'Book vetted professionals for repairs and moving help.'))}
${button('{{app_url}}', 'Come back to RentCreeb')}
<p style="${MUTED}">Not interested any more? You can <a href="{{preferences_url}}" style="color:#5b6680">change what emails you get</a> or unsubscribe below.</p>`,
  },

  // ── onboarding ──
  {
    name: 'Verify your identity (NIN reminder)',
    subject: '{{first_name|Hi}}, one quick step to unlock RentCreeb',
    preheader: 'Verify your NIN in about 2 minutes. Verified users get replies up to 3× faster.',
    html: `${SERVICE}<h1>Verify your identity, {{first_name|there}}</h1>
<p>You're almost set up. Verifying your identity with your NIN takes about two minutes and shows landlords, agents and tenants that you're real.</p>
${box(item('✅ More trust', 'A verified badge appears on your profile and listings.') +
  item('⚡ Faster replies', 'People answer verified users first.') +
  item('🔓 Full access', 'Book inspections, pay rent and list properties without limits.'))}
<p><strong>You'll need:</strong> your 11-digit NIN and a clear selfie in good light.</p>
${button('{{app_url}}', 'Verify my identity')}
<p style="${MUTED}">We only keep the last 3 digits of your NIN. Your selfie is used for this check and then deleted.</p>`,
  },
  {
    name: 'Complete your profile',
    subject: 'Finish setting up your RentCreeb profile',
    preheader: 'Add a photo and a few details so people know who they are dealing with.',
    html: `<h1>Your profile is nearly done</h1>
<p>Hi {{first_name|there}}, complete profiles get noticed. It only takes a minute:</p>
${box(item('📷 Add a profile photo', 'A friendly, clear photo builds trust straight away.') +
  item('📱 Confirm your phone number', 'So you never miss an inspection or a payment update.') +
  item('📝 Tell people about yourself', 'A short bio or your agency details help people choose you.'))}
${button('{{app_url}}', 'Complete my profile')}
<p>The RentCreeb team</p>`,
  },

  // ── waitlist & launches ──
  {
    name: "We're live! (launch for the waitlist)",
    subject: "RentCreeb is live, {{first_name|there}}. You're in! 🎉",
    preheader: 'Thanks for waiting. Download the app and be among the first to find a home.',
    html: `<p style="margin:0 0 8px"><span style="display:inline-block;background:#dcfce7;color:#15803d;font-size:12px;font-weight:700;padding:4px 10px;border-radius:999px">NOW LIVE</span></p>
<h1>The wait is over, {{first_name|there}}!</h1>
<p>Thank you for joining the RentCreeb waitlist. The app is now open, and as one of our earliest supporters you're among the first to get in.</p>
${box(item('1. Download the app', 'Get RentCreeb from the App Store or Google Play.') +
  item('2. Sign up with this email', 'Use <strong>{{email}}</strong> so we can recognise you.') +
  item('3. Verify and start exploring', 'Browse verified homes, chat with landlords and book inspections.'))}
${button('{{app_url}}', 'Get RentCreeb')}
<p>Tell a friend who's looking for a place. Good homes go fast.</p>
<p>With thanks,<br>The RentCreeb team</p>`,
  },

  // ── product promotion ──
  {
    name: 'RentKeepa: save towards your rent',
    subject: 'Rent smarter. Save consistently. Stay housed.',
    preheader: 'RentKeepa turns your yearly rent into a simple savings plan, so rent day comes without the scramble.',
    html: `<h1>Prepare for rent, one step at a time</h1>
<p>Hi {{first_name|there}}, most of us earn monthly but pay rent yearly. <strong>RentKeepa</strong> by RentCreeb turns that big payment into a structured savings plan, so you are ready before rent is due.</p>
${box(item('🎯 Set a rent goal', 'Your rent, your renewal date, anything you have already saved and extras like moving or agency fees.') +
  item('🧮 Get a plan that fits your income', 'Save daily, weekly, monthly, on your own schedule, or whenever you have money. We work out the amount.') +
  item('📈 Track your readiness', 'See what is saved, what is left and whether you are on track, with friendly reminders along the way.') +
  item('🏠 Pay your rent', 'Apply your savings to rent when it is due, or move them to your wallet any time.'))}
${button('{{app_url}}', 'Create my rent goal')}
<p style="${MUTED}">RentKeepa is a savings tool, not a loan, and RentCreeb is not a lender. You can pause or change your plan at any time.</p>`,
  },
  {
    name: 'Artisans wanted (recruitment)',
    subject: 'Get more jobs with RentCreeb, {{first_name|there}}',
    preheader: 'Plumbers, electricians, painters, cleaners: landlords and tenants are looking for you.',
    html: `<h1>Skilled hands needed</h1>
<p>Landlords, estate managers and tenants on RentCreeb need reliable artisans every day. Join and start getting jobs near you.</p>
${box(item('🔧 Jobs come to you', 'Get alerts for repair jobs in the areas you serve.') +
  item('💰 Paid safely', 'Payment is held securely and released when the job is done.') +
  item('⭐ Build your name', 'Good reviews bring you more work.'))}
<p><strong>Who can join:</strong> plumbers, electricians, carpenters, painters, AC technicians, cleaners, movers and more.</p>
${button('{{app_url}}', 'Register as an artisan')}
<p>The RentCreeb team</p>`,
  },
  {
    name: 'Upgrade your plan (agents & landlords)',
    subject: 'Reach more tenants with a RentCreeb plan',
    preheader: 'More listings, top placement and insights that help you let faster.',
    html: `<h1>Let your properties faster</h1>
<p>Hi {{first_name|there}}, a RentCreeb plan gives your listings the visibility they deserve.</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 16px"><tr>
<td class="rc-col" width="50%" valign="top" style="padding:0 6px 0 0">${box(item('📋 More listings', 'List every property you manage.'))}</td>
<td class="rc-col" width="50%" valign="top" style="padding:0 0 0 6px">${box(item('🚀 Better placement', 'Show up higher in search results.'))}</td>
</tr><tr>
<td class="rc-col" width="50%" valign="top" style="padding:0 6px 0 0">${box(item('📊 Listing insights', 'See views, saves and enquiries.'))}</td>
<td class="rc-col" width="50%" valign="top" style="padding:0 0 0 6px">${box(item('✅ Verified badge', 'Stand out as a trusted professional.'))}</td>
</tr></table>
${button('{{app_url}}', 'See plans')}
<p style="${MUTED}">[Optional: add a limited-time offer here, e.g. "20% off your first 3 months until 31 December."]</p>`,
  },
  {
    name: 'Refer a friend',
    subject: 'Know someone looking for a home?',
    preheader: 'Share RentCreeb with friends and family who are house hunting.',
    html: `<h1>Share the good news</h1>
<p>Hi {{first_name|there}}, finding a trustworthy home shouldn't be hard. If you know someone who's house hunting, letting out a property or offering repair services, tell them about RentCreeb.</p>
${box('<p style="margin:0"><strong>Just forward this email</strong> or share the link below. [Optional: describe your referral reward here.]</p>', '#ecfdf5')}
${button('{{app_url}}', 'Share RentCreeb')}
<p>Thank you for helping us make renting safer for everyone.</p>
<p>The RentCreeb team</p>`,
  },
  {
    name: 'Feedback survey',
    subject: 'Quick question, {{first_name|there}}: how are we doing?',
    preheader: 'Two minutes of your time helps us make RentCreeb better.',
    html: `<h1>How are we doing?</h1>
<p>Hi {{first_name|there}}, we're building RentCreeb for you, and your opinion shapes what we do next.</p>
<p><strong>How likely are you to recommend RentCreeb to a friend?</strong></p>
<p style="margin:0 0 18px">${Array.from({ length: 11 }, (_, i) => `<a href="[survey link]?score=${i}" style="display:inline-block;width:30px;line-height:30px;margin:0 2px 4px 0;text-align:center;border:1px solid #d3d9e5;border-radius:6px;color:#111a33;text-decoration:none;font-weight:600">${i}</a>`).join('')}</p>
<p style="${MUTED}">0 = not at all likely · 10 = extremely likely</p>
${button('[survey link]', 'Take the 2-minute survey')}
<p>Or just reply to this email. We read every answer.</p>`,
  },
  {
    name: 'Moving-in checklist (tenants)',
    subject: 'Your moving-in checklist 📦',
    preheader: 'Everything to check before and after you get the keys.',
    html: `<h1>Moving soon, {{first_name|there}}?</h1>
<p>Here's a checklist to make your move smooth and protect your deposit.</p>
<h2>Before you pay</h2>
<ul><li>Inspect the home in person or by live video in the app.</li><li>Confirm the landlord or agent is verified.</li><li>Read the tenancy agreement and check every fee.</li></ul>
<h2>On moving day</h2>
<ul><li>Take dated photos of every room, meter and any damage.</li><li>Test taps, switches, sockets, locks and the water supply.</li><li>Note meter readings and keep them in the app.</li></ul>
<h2>After you move in</h2>
<ul><li>Report repairs through the app so there's a record.</li><li>Set a RentKeepa plan for next year's rent.</li></ul>
${button('{{app_url}}', 'Open RentCreeb')}`,
  },

  // ── seasonal ──
  {
    name: "Season's greetings",
    subject: "Season's greetings from RentCreeb 🎄",
    preheader: 'Thank you for being part of RentCreeb this year.',
    html: `<div style="text-align:center"><p style="font-size:40px;margin:0 0 8px">🎄✨</p>
<h1>Happy holidays, {{first_name|there}}!</h1>
<p>Thank you for being part of RentCreeb this year. Whether you found a home, let one out or fixed one up, we're grateful you trusted us.</p>
<p>[One or two lines about what's coming in the new year.]</p>
<p>Wishing you and your family a joyful season and a prosperous New Year.</p>
${button('{{app_url}}', 'Visit RentCreeb')}
<p>Warm wishes,<br>The RentCreeb team</p></div>`,
  },

  // ── service (account news: sent to every app user, even without marketing consent) ──
  {
    name: 'Terms & privacy update (service)',
    subject: "We're updating our Terms and Privacy Policy",
    preheader: 'A summary of what is changing and when.',
    html: `${SERVICE}<h1>Updates to our terms</h1>
<p>Hi {{first_name|there}}, we're updating our Terms of Service and Privacy Policy. The changes take effect on <strong>[date]</strong>.</p>
<h2>What's changing</h2>
<ul><li>[Change 1, in plain words]</li><li>[Change 2]</li><li>[Change 3]</li></ul>
<p>You don't need to do anything. By continuing to use RentCreeb after [date], you agree to the updated terms.</p>
${button('https://rentcreeb.com/terms', 'Read the full terms')}
<p style="${MUTED}">Questions? Reply to this email and our team will help.</p>`,
  },
  {
    name: 'Planned maintenance (service)',
    subject: 'RentCreeb will be briefly unavailable on [date]',
    preheader: 'Planned maintenance to make the app faster and more reliable.',
    html: `${SERVICE}<h1>Planned maintenance</h1>
<p>Hi {{first_name|there}}, we're making improvements to RentCreeb.</p>
${box(item('🗓️ When', '[Day, date], from [start time] to [end time] (WAT)') + item('📱 What to expect', 'The app may be unavailable or slow during this time. Payments in progress are safe.'), '#fff7ed')}
<p>Thank you for your patience. We'll be back before you know it.</p>
<p>The RentCreeb team</p>`,
  },
  {
    name: 'Account security tips (service)',
    subject: 'Keep your RentCreeb account safe',
    preheader: 'RentCreeb will never ask for your password, PIN or OTP.',
    html: `${SERVICE}<h1>Your account, protected</h1>
<p>Hi {{first_name|there}}, scammers sometimes pretend to be RentCreeb. Here's how to stay safe:</p>
${box(item('🔐 We never ask for your OTP, PIN or password', 'Not by phone, chat, SMS or email. Anyone who asks is a scammer.') +
  item('💬 Keep payments in the app', 'Never pay into a personal account because someone asked you to.') +
  item('🔗 Check links', 'Our emails only link to rentcreeb.com and the RentCreeb app.'), '#fff7ed')}
<p>If you notice anything strange on your account, reply to this email or contact support in the app straight away.</p>
${button('{{app_url}}', 'Open RentCreeb')}`,
  },
];
