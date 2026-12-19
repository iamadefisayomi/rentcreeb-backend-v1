import { db } from '../lib/supabase';

/**
 * Standard agreement templates (migration 065). Each one is a list of clauses with {{placeholders}}. A user sees the
 * templates for their role, can save their own edited copy (one per template, in `agreement_templates`) and reset it
 * to the standard. The app's own flows (tenancy agreement, guarantor undertaking, notices) start from the user's copy
 * when they have one.
 *
 * Starting points written for Nigerian practice, not legal advice: the app says so beside every template, and they
 * should be reviewed by a Nigerian property lawyer before launch (notice periods follow the Lagos Tenancy Law 2011,
 * s.13 and s.16; other States differ and the clauses say "subject to the law of the State").
 */
export type Clause = { heading: string; body: string };
export type TemplateRole = 'tenant' | 'landlord' | 'estate_manager' | 'agent' | 'developer' | 'artisan' | 'investor';
export type TemplateDef = {
  key: string; title: string; summary: string; category: string; roles: TemplateRole[];
  /** Who signs at the end, in order (the PDF prints a signature block for each). */
  signatories: string[];
  clauses: Clause[];
};

const OWNERS: TemplateRole[] = ['landlord', 'estate_manager', 'agent'];

export const TEMPLATES: TemplateDef[] = [
  // ───────── Tenancy ─────────
  {
    key: 'tenancy_agreement', title: 'Tenancy Agreement', category: 'Tenancy', roles: OWNERS, signatories: ['Landlord', 'Tenant'],
    summary: 'Residential letting: rent, deposit, repairs, notice and renewal.',
    clauses: [
      { heading: 'Parties', body: 'This agreement is made on {{date}} between {{landlord_name}} ("the Landlord") and {{tenant_name}} ("the Tenant").' },
      { heading: 'Premises', body: 'The Landlord lets to the Tenant the residential premises at {{property_address}} ("the Premises"), together with the fixtures and fittings listed in the move-in condition report.' },
      { heading: 'Term', body: 'The tenancy begins on {{start_date}} and ends on {{end_date}}, unless renewed or ended earlier under this agreement.' },
      { heading: 'Rent', body: 'The rent is ₦{{rent_amount}} {{rent_frequency}}, payable in advance on or before each due date through the RentCreeb app or as otherwise agreed in writing. RentCreeb issues a receipt for every payment. Any approved instalment plan agreed in the app forms part of this agreement.' },
      { heading: 'Caution deposit', body: 'The Tenant pays a refundable caution deposit of ₦{{caution_amount}}. It is returned within 30 days after the tenancy ends, less the reasonable cost of repairing damage beyond fair wear and tear, as shown by comparing the move-in and move-out condition reports. Any deduction is explained in writing.' },
      { heading: 'Use of the premises', body: 'The Tenant will use the Premises as a private residence only, keep it clean and in good condition, and not cause a nuisance to neighbours. No illegal activity is permitted.' },
      { heading: "Tenant's obligations", body: "The Tenant will pay rent and agreed bills on time, report repairs promptly through the app, allow the Landlord reasonable access for inspection or repairs after at least 24 hours' notice (except in an emergency), and not make structural changes without written consent." },
      { heading: "Landlord's obligations", body: 'The Landlord will allow the Tenant quiet enjoyment of the Premises, keep the structure, roof, plumbing and electrical installations in good repair, and carry out repairs within a reasonable time after they are reported.' },
      { heading: 'Repairs', body: "Repairs are requested and tracked in the RentCreeb app. Damage caused by the Tenant, their household or visitors beyond fair wear and tear is repaired at the Tenant's cost." },
      { heading: 'Subletting', body: "The Tenant may not sublet, assign or part with possession of the Premises without the Landlord's written consent." },
      { heading: 'Ending the tenancy', body: "Either party may end the tenancy at the end of the term by giving at least {{notice_days}} days' written notice (notice given in the app counts as written notice), subject to any longer notice required by the law of {{state}} State. The Tenant will leave the Premises in the condition recorded at move-in, fair wear and tear excepted." },
      { heading: 'Renewal', body: "The tenancy may be renewed on terms both parties accept in the app. Until a renewal is accepted, the terms of this agreement continue to apply for any period the Tenant remains with the Landlord's consent." },
      { heading: 'Governing law', body: 'This agreement is governed by the laws of {{state}} State and the Federal Republic of Nigeria. Nothing in it removes any right the Tenant or Landlord has under those laws.' },
      { heading: 'Electronic signatures', body: "Both parties agree to sign electronically in the RentCreeb app. An electronic signature recorded with the date, time and a fingerprint of the agreement's contents is as binding as a handwritten one." },
    ],
  },
  {
    key: 'guarantor_undertaking', title: 'Guarantor Undertaking', category: 'Tenancy', roles: OWNERS, signatories: ['Guarantor'],
    summary: 'A guarantor promises to cover the tenant’s unpaid rent and damage, up to a limit.',
    clauses: [
      { heading: 'Parties', body: 'This undertaking is given on {{date}} by {{guarantor_name}} of {{guarantor_address}} ("the Guarantor") to {{landlord_name}} ("the Landlord") in respect of the tenancy of {{tenant_name}} ("the Tenant").' },
      { heading: 'The tenancy', body: 'The Tenant rents {{property_address}} at ₦{{rent_amount}} {{rent_frequency}}, from {{start_date}} to {{end_date}}, under a tenancy agreement the Guarantor may read in full before signing.' },
      { heading: 'Relationship', body: 'The Guarantor is the Tenant’s {{guarantor_relationship}} and works as {{guarantor_occupation}}. The Guarantor confirms that this information is true.' },
      { heading: 'Guarantee', body: 'If the Tenant fails to pay rent or agreed charges when due, or causes damage to the premises beyond fair wear and tear, the Guarantor will pay the amount owed within 14 days of a written demand from the Landlord that shows how it was worked out.' },
      { heading: 'Limit', body: 'The Guarantor’s total liability under this undertaking will not exceed ₦{{liability_cap}}, plus any reasonable legal costs the Landlord incurs in recovering that amount.' },
      { heading: 'Notice to the Guarantor', body: 'The Landlord will tell the Guarantor in writing, at {{guarantor_phone}} or {{guarantor_email}}, within 30 days of any rent arrears of more than one payment, so the Guarantor can help resolve them early.' },
      { heading: 'Duration', body: 'This undertaking covers the current term of the tenancy. It covers a renewal only if the Guarantor agrees to it in writing. Amounts that fell due while it was in force remain payable after it ends.' },
      { heading: 'Changes', body: 'A change to the rent or other terms of the tenancy does not increase the Guarantor’s liability unless the Guarantor agrees to it in writing.' },
      { heading: 'Ending the guarantee', body: 'The Guarantor may withdraw from this undertaking for future periods by giving the Landlord written notice before a renewal is agreed. The Guarantor remains liable for amounts already owed.' },
      { heading: 'Governing law', body: 'This undertaking is governed by the laws of {{state}} State and the Federal Republic of Nigeria.' },
      { heading: 'Electronic signature', body: 'The Guarantor signs electronically through RentCreeb. The signature is recorded with the date, time and a fingerprint of this document’s contents and is as binding as a handwritten one.' },
    ],
  },
  {
    key: 'offer_letter', title: 'Letter of Offer (Rent)', category: 'Tenancy', roles: OWNERS, signatories: ['Landlord / Agent', 'Prospective tenant'],
    summary: 'Offers a home to an applicant before the tenancy agreement is signed.',
    clauses: [
      { heading: 'Offer', body: 'Following your application dated {{application_date}}, {{landlord_name}} is pleased to offer {{tenant_name}} a tenancy of {{property_address}} on the terms below.' },
      { heading: 'Rent and charges', body: 'Rent: ₦{{rent_amount}} {{rent_frequency}}. Caution deposit: ₦{{caution_amount}}. Service charge: ₦{{service_charge}}. Agency and legal fees: ₦{{fees_amount}}. Every payment is receipted on RentCreeb.' },
      { heading: 'Term', body: 'The tenancy will start on {{start_date}} for a term ending on {{end_date}}.' },
      { heading: 'Conditions', body: 'This offer depends on satisfactory references, a signed guarantor undertaking where required, and the signing of the tenancy agreement.' },
      { heading: 'Acceptance', body: 'To accept, sign this letter and pay the amounts due by {{offer_expiry}}. If not accepted by then, the offer lapses and the home may be offered to someone else.' },
      { heading: 'Refunds', body: 'If the Landlord withdraws this offer after you accept it, every amount you paid is refunded in full within 7 days.' },
    ],
  },
  // ───────── Notices ─────────
  {
    key: 'notice_to_quit', title: 'Notice to Quit', category: 'Notices', roles: OWNERS, signatories: ['Landlord / Agent'],
    summary: 'The landlord’s written notice ending the tenancy and asking the tenant to give up possession.',
    clauses: [
      { heading: 'To', body: '{{tenant_name}}, the tenant of {{property_address}} ("the Premises").' },
      { heading: 'Notice', body: 'I, {{landlord_name}}, your landlord, give you notice to quit and deliver up possession of the Premises on or before {{quit_date}}, being the end of your tenancy and not less than {{notice_days}} days from the date of service of this notice.' },
      { heading: 'Reason', body: '{{reason}}' },
      { heading: 'Notice period', body: 'This notice is given in line with the notice your tenancy requires and the law of {{state}} State (for example, under the Lagos Tenancy Law 2011: one month for a monthly tenancy, three months for a quarterly or half-yearly tenancy, and six months for a yearly tenancy).' },
      { heading: 'Rent until you leave', body: 'Rent remains payable up to the date you give up possession. Any rent paid for a period after that date will be refunded.' },
      { heading: 'Deposit and condition', body: 'Please leave the Premises in the condition recorded at move-in, fair wear and tear excepted. Your caution deposit will be settled after the move-out inspection, with any deduction explained in writing.' },
      { heading: 'If you do not leave', body: 'If you remain in possession after {{quit_date}}, I will serve a 7 days’ notice of my intention to apply to court to recover possession, as the law requires. No one may evict you without a court order.' },
      { heading: 'Service', body: 'Served on {{date}} through the RentCreeb app (in-app message and SMS) and, where needed, by delivery to the Premises.' },
    ],
  },
  {
    key: 'notice_recover_possession', title: "7 Days' Notice of Owner's Intention to Recover Possession", category: 'Notices', roles: OWNERS, signatories: ['Landlord / Agent'],
    summary: 'Served after a notice to quit has expired, before going to court.',
    clauses: [
      { heading: 'To', body: '{{tenant_name}}, the tenant of {{property_address}} ("the Premises").' },
      { heading: 'Notice', body: 'I, {{landlord_name}}, the owner of the Premises, give you notice that your tenancy was determined by the notice to quit served on {{ntq_date}}, which expired on {{quit_date}}.' },
      { heading: 'Intention to recover possession', body: 'Unless you peaceably deliver up possession of the Premises to me or my agent on or before {{recovery_date}} (7 days after service of this notice), I shall apply to the court to recover possession of the Premises and claim the rent and mesne profits owed.' },
      { heading: 'Your rights', body: 'This notice does not by itself allow anyone to remove you or your belongings. Possession can only be recovered with a court order. You may seek independent legal advice.' },
      { heading: 'Service', body: 'Served on {{date}} through the RentCreeb app (in-app message and SMS) and, where needed, by delivery to the Premises.' },
    ],
  },
  {
    key: 'tenant_notice', title: 'Notice of Intention to Leave', category: 'Notices', roles: ['tenant'], signatories: ['Tenant'],
    summary: 'The tenant’s written notice that they will move out.',
    clauses: [
      { heading: 'To', body: '{{landlord_name}}, landlord of {{property_address}} ("the Premises").' },
      { heading: 'Notice', body: 'I, {{tenant_name}}, give you notice that I will end my tenancy and give up possession of the Premises on {{vacate_date}}, which is at least {{notice_days}} days from today.' },
      { heading: 'Rent and handover', body: 'I will pay rent up to the date I leave, arrange a move-out inspection through RentCreeb, and return all keys on the day I leave.' },
      { heading: 'Deposit', body: 'Please return my caution deposit, less any deduction explained in writing, to the account I give in the app. My forwarding address is {{forwarding_address}}.' },
      { heading: 'Date', body: 'Given on {{date}} through the RentCreeb app.' },
    ],
  },
  // ───────── Shared living ─────────
  {
    key: 'joint_tenancy', title: 'Joint Tenancy Agreement', category: 'Shared living', roles: ['landlord', 'estate_manager'], signatories: ['Landlord', 'Each tenant'],
    summary: 'Several people rent one home together, each named as a tenant.',
    clauses: [
      { heading: 'Parties', body: 'This agreement is between {{landlord_name}} ("the Landlord") and {{tenant_names}} (together "the Tenants"). Each Tenant is named as a tenant of the Premises.' },
      { heading: 'Premises', body: '{{property_address}}, {{state}} State ("the Premises"). Shared areas: {{shared_areas}}.' },
      { heading: 'Term', body: 'From {{start_date}} until {{end_date}}, unless renewed or ended earlier under this agreement.' },
      { heading: 'Rent and shares', body: 'The total rent is ₦{{rent_amount}} {{rent_frequency}}. Each Tenant’s share is: {{shares}}. Each share is recorded separately on RentCreeb.' },
      { heading: 'Liability', body: 'As between the Tenants, each is responsible for their own share. The Landlord’s rights under the law are not reduced by this split, and a Tenant who pays more than their share may recover the difference from the Tenant who did not pay.' },
      { heading: 'Household rules', body: 'Everyone keeps shared spaces clean and respects others’ privacy and quiet enjoyment. {{house_rules}}' },
      { heading: 'Leaving', body: 'A Tenant who wants to leave gives at least {{notice_days}} days’ notice in the app and remains responsible for their share until an approved replacement takes over or the term ends.' },
      { heading: 'Disputes', body: 'The parties will first try to settle disagreements in good faith, then through RentCreeb’s dispute process, before going to court.' },
    ],
  },
  {
    key: 'approved_occupancy', title: 'Approved Additional Occupancy Agreement', category: 'Shared living', roles: ['tenant', 'landlord', 'estate_manager'], signatories: ['Primary tenant', 'Occupant', 'Landlord (consent)'],
    summary: 'A tenant brings in a flatmate with the landlord’s consent; not a sublease.',
    clauses: [
      { heading: 'Parties', body: 'This agreement is between {{tenant_name}} ("the Primary Tenant") and {{occupant_name}} ("the Occupant"), with the consent of {{landlord_name}} ("the Landlord").' },
      { heading: 'Nature of the arrangement', body: 'The Primary Tenant remains the tenant under their tenancy with the Landlord. The Occupant joins the household with the Landlord’s consent. This is not a sublease or assignment and gives the Occupant no tenancy with the Landlord.' },
      { heading: 'Premises and room', body: '{{property_address}}. The Occupant uses {{room}} and shares {{shared_areas}}.' },
      { heading: 'Contribution', body: 'The Occupant contributes ₦{{share_amount}} {{rent_frequency}} towards the rent, and a refundable deposit of ₦{{deposit_amount}}, recorded on RentCreeb.' },
      { heading: 'Bills', body: 'Utilities and shared costs are split as follows: {{bills_split}}.' },
      { heading: 'Household rules', body: '{{house_rules}}' },
      { heading: 'Leaving', body: 'Either party gives at least {{notice_days}} days’ notice in the app. The Occupant’s deposit is returned within 14 days of leaving, less any deduction explained in writing.' },
    ],
  },
  {
    key: 'room_licence', title: 'Shared Accommodation (Room) Agreement', category: 'Shared living', roles: ['landlord', 'estate_manager'], signatories: ['Landlord', 'Occupant'],
    summary: 'A room in a shared home, with use of the common areas.',
    clauses: [
      { heading: 'Parties', body: 'This agreement is between {{landlord_name}} ("the Landlord") and {{occupant_name}} ("the Occupant").' },
      { heading: 'Room and shared areas', body: 'The Occupant has the use of {{room}} at {{property_address}} and shares {{shared_areas}} with the other occupants.' },
      { heading: 'Term', body: 'From {{start_date}} until {{end_date}}.' },
      { heading: 'Room charge', body: '₦{{rent_amount}} {{rent_frequency}}, payable in advance through RentCreeb, with a refundable deposit of ₦{{deposit_amount}}.' },
      { heading: 'Included services', body: '{{included_services}}' },
      { heading: 'House rules', body: '{{house_rules}}' },
      { heading: 'Access', body: 'The Landlord may enter the room only after 24 hours’ notice, except in an emergency.' },
      { heading: 'Ending', body: 'Either party may end this agreement with at least {{notice_days}} days’ notice in the app, subject to the law of {{state}} State.' },
    ],
  },
  // ───────── Management & agency ─────────
  {
    key: 'management_agreement', title: 'Property Management Agreement', category: 'Management', roles: ['landlord', 'estate_manager', 'developer', 'investor'], signatories: ['Owner', 'Property manager'],
    summary: 'An owner appoints a manager to let, collect rent and maintain a property.',
    clauses: [
      { heading: 'Parties', body: 'This agreement is made on {{date}} between {{owner_name}} ("the Owner") and {{manager_name}} ("the Manager").' },
      { heading: 'Property', body: 'The Owner appoints the Manager to manage {{property_address}} ("the Property").' },
      { heading: 'Services', body: 'The Manager will: find and screen tenants, prepare tenancy agreements, collect rent and service charges, arrange repairs and maintenance, carry out inspections, and report to the Owner. Specific services: {{services}}.' },
      { heading: 'Fees', body: 'The Manager’s fee is {{fee}}. No other fee or commission is payable unless the Owner agrees in writing.' },
      { heading: 'Rent collection', body: 'Rent is collected through RentCreeb and remitted to the Owner within {{remit_days}} days of receipt, less the agreed fee and approved expenses, with a statement for each payment.' },
      { heading: 'Spending limit', body: 'The Manager may spend up to ₦{{spending_limit}} on any single repair without the Owner’s approval, except in an emergency. Every expense is backed by a receipt.' },
      { heading: 'Reports', body: 'The Manager reports to the Owner {{report_frequency}} on rent, arrears, repairs and occupancy.' },
      { heading: 'Term and ending', body: 'This agreement starts on {{start_date}} and continues until either party ends it with {{notice_days}} days’ written notice. On ending, the Manager hands over all records, keys and money held for the Owner within 14 days.' },
      { heading: 'Governing law', body: 'This agreement is governed by the laws of {{state}} State and the Federal Republic of Nigeria.' },
    ],
  },
  {
    key: 'agent_mandate', title: 'Letter of Authority (Agent Mandate)', category: 'Agency', roles: ['landlord', 'estate_manager', 'agent', 'investor'], signatories: ['Owner', 'Agent'],
    summary: 'The owner authorises an agent to market and let or sell a property.',
    clauses: [
      { heading: 'Authority', body: 'I, {{owner_name}}, the owner of {{property_address}} ("the Property"), authorise {{agent_name}} ("the Agent") to market the Property and introduce prospective {{deal_type}} on my behalf.' },
      { heading: 'Terms', body: 'Asking price or rent: ₦{{price}}. The Agent may not accept an offer, collect money or sign any agreement for me unless I approve it in writing.' },
      { heading: 'Exclusivity', body: 'This mandate is {{exclusivity}} and runs from {{start_date}} to {{end_date}}.' },
      { heading: 'Commission', body: 'On a completed deal with a person the Agent introduced, the Agent earns a commission of {{commission}}, payable only after the deal completes.' },
      { heading: 'Conduct', body: 'The Agent will describe the Property accurately, keep my personal information private, and pass every offer to me promptly.' },
      { heading: 'Ending', body: 'Either of us may end this mandate with 7 days’ written notice. Commission remains payable on a deal with a person the Agent introduced before it ended, if that deal completes within 90 days.' },
    ],
  },
  {
    key: 'commission_agreement', title: 'Commission Sharing Agreement', category: 'Agency', roles: ['agent'], signatories: ['Each party'],
    summary: 'How a commission is split between the agents on a deal.',
    clauses: [
      { heading: 'Parties', body: 'This agreement is between {{party_names}} (each "a Party").' },
      { heading: 'The deal', body: 'It covers the {{deal_type}} of {{property_address}} to {{client_name}}.' },
      { heading: 'Commission', body: 'The total commission is ₦{{commission_amount}}, paid by {{commission_payer}}.' },
      { heading: 'Split', body: 'The commission is shared as follows: {{split}}. RentCreeb collects the commission and pays each Party their share when the deal completes.' },
      { heading: 'Conditions', body: 'No share is payable if the deal does not complete. A refund to the client is borne by the Parties in the same proportions.' },
      { heading: 'Disputes', body: 'The Parties will settle disagreements in good faith, then through RentCreeb’s dispute process, before going to court.' },
    ],
  },
  {
    key: 'collaboration_agreement', title: 'Agent Collaboration Agreement', category: 'Agency', roles: ['agent', 'developer'], signatories: ['Each party'],
    summary: 'Co-brokerage, referrals, property sharing or partnership between professionals.',
    clauses: [
      { heading: 'Parties', body: 'This agreement is between {{party_one}} and {{party_two}} (each "a Party").' },
      { heading: 'Purpose', body: 'The Parties will work together on: {{collaboration_type}}, covering {{scope}}.' },
      { heading: 'Responsibilities', body: '{{party_one}} will {{party_one_duties}}. {{party_two}} will {{party_two_duties}}.' },
      { heading: 'Fees and splits', body: 'Any fee or commission earned is shared as follows: {{split}}.' },
      { heading: 'Clients', body: 'Neither Party will deal directly with a client introduced by the other, without that Party, for 12 months after the introduction.' },
      { heading: 'Confidentiality', body: 'Each Party keeps the other’s client and property information private and uses it only for this collaboration.' },
      { heading: 'Term', body: 'From {{start_date}} until {{end_date}}, or until either Party gives 14 days’ written notice.' },
    ],
  },
  // ───────── Sales & development ─────────
  {
    key: 'reservation_agreement', title: 'Reservation Agreement', category: 'Sales', roles: ['developer', 'agent'], signatories: ['Seller / Developer', 'Buyer'],
    summary: 'Holds a unit or plot for a buyer for a fee, before the contract of sale.',
    clauses: [
      { heading: 'Parties', body: 'This agreement is made on {{date}} between {{seller_name}} ("the Seller") and {{buyer_name}} ("the Buyer").' },
      { heading: 'Reserved unit', body: 'The Seller reserves {{unit}} at {{property_address}} for the Buyer at a price of ₦{{price}}.' },
      { heading: 'Reservation fee', body: 'The Buyer pays a reservation fee of ₦{{reservation_fee}}, which counts towards the price.' },
      { heading: 'Reservation period', body: 'The unit is held until {{reservation_expiry}}. The contract of sale is to be signed within that period.' },
      { heading: 'Refund', body: '{{refund_terms}}' },
      { heading: 'No other sale', body: 'While the reservation lasts, the Seller will not sell or reserve the unit to anyone else.' },
    ],
  },
  {
    key: 'sale_agreement', title: 'Contract of Sale', category: 'Sales', roles: ['developer', 'agent', 'landlord', 'investor'], signatories: ['Seller', 'Buyer'],
    summary: 'Sale of a property or plot: price, payment plan, title and handover.',
    clauses: [
      { heading: 'Parties', body: 'This contract is made on {{date}} between {{seller_name}} ("the Seller") and {{buyer_name}} ("the Buyer").' },
      { heading: 'Property', body: 'The Seller sells and the Buyer buys {{property_description}} at {{property_address}} ("the Property").' },
      { heading: 'Price', body: 'The purchase price is ₦{{price}}.' },
      { heading: 'Payment', body: 'The price is paid as follows: {{payment_plan}}. Each payment is receipted on RentCreeb.' },
      { heading: 'Title', body: 'The Seller confirms that it has good title to the Property, evidenced by {{title_document}}, free from any claim except as disclosed in writing to the Buyer.' },
      { heading: 'Default', body: 'If the Buyer misses a payment by more than {{grace_days}} days, the Seller may give 30 days’ written notice to pay. If it is still unpaid, the Seller may end this contract and refund the amounts paid less {{forfeit}}.' },
      { heading: 'Completion and handover', body: 'The Property is handed over on {{handover_date}} or within 14 days of full payment, whichever is later, with the documents of title.' },
      { heading: 'Costs', body: 'Each party pays its own legal fees. {{costs_split}}' },
      { heading: 'Governing law', body: 'This contract is governed by the laws of {{state}} State and the Federal Republic of Nigeria, including the Land Use Act.' },
    ],
  },
  {
    key: 'sales_mandate', title: 'Sales Mandate', category: 'Development', roles: ['developer'], signatories: ['Developer', 'Agent / Agency'],
    summary: 'A developer appoints an agent or agency to sell units in a project.',
    clauses: [
      { heading: 'Appointment', body: '{{developer_name}} ("the Developer") appoints {{agent_name}} ("the Agent") to market and sell units in {{project_name}} at {{property_address}}.' },
      { heading: 'Prices', body: 'Units are sold at the Developer’s published prices. The Agent may not offer a discount without the Developer’s written approval.' },
      { heading: 'Commission', body: 'The Agent earns {{commission}} of the price of each unit sold to a buyer it introduced, paid after the buyer pays {{commission_trigger}}.' },
      { heading: 'Payments', body: 'All buyer payments go directly to the Developer’s account. The Agent may not collect money from buyers.' },
      { heading: 'Term', body: 'From {{start_date}} to {{end_date}}, {{exclusivity}}.' },
    ],
  },
  {
    key: 'jv_agreement', title: 'Joint Venture Agreement', category: 'Development', roles: ['developer', 'investor'], signatories: ['Landowner / Partner', 'Developer'],
    summary: 'A landowner and developer build together and share the result.',
    clauses: [
      { heading: 'Parties', body: 'This agreement is made on {{date}} between {{landowner_name}} ("the Landowner") and {{developer_name}} ("the Developer").' },
      { heading: 'Land and project', body: 'The Landowner contributes the land at {{property_address}}, covered by {{title_document}}. The Developer will design, fund and build {{project_description}}.' },
      { heading: 'Sharing', body: 'The completed units or sale proceeds are shared {{sharing_ratio}} between the Landowner and the Developer.' },
      { heading: 'Timeline', body: 'Work starts by {{start_date}} and completes by {{completion_date}}. If it has not started within {{start_grace}} months, the Landowner may end this agreement.' },
      { heading: 'Approvals', body: 'The Developer obtains all building approvals. The Landowner signs any document needed for them.' },
      { heading: 'Risk and insurance', body: 'The Developer bears the construction cost and insures the works until handover.' },
      { heading: 'Disputes', body: 'Disputes go first to mediation and then to arbitration under the Arbitration and Mediation Act 2023, seated in {{state}} State.' },
    ],
  },
  {
    key: 'landowner_authorisation', title: 'Landowner Authorisation', category: 'Development', roles: ['developer'], signatories: ['Landowner'],
    summary: 'The landowner authorises the developer to develop and market the land.',
    clauses: [
      { heading: 'Authorisation', body: 'I, {{landowner_name}}, owner of the land at {{property_address}} covered by {{title_document}}, authorise {{developer_name}} to apply for approvals for, develop and market {{project_name}} on that land.' },
      { heading: 'Scope', body: '{{scope}}' },
      { heading: 'Limits', body: 'This authorisation does not transfer ownership of the land or allow anyone to mortgage it.' },
      { heading: 'Duration', body: 'Valid from {{start_date}} to {{end_date}}, unless I withdraw it earlier in writing.' },
    ],
  },
  {
    key: 'handover_certificate', title: 'Handover Certificate', category: 'Development', roles: ['developer'], signatories: ['Developer', 'Buyer'],
    summary: 'Records that a buyer received a finished unit, keys and documents.',
    clauses: [
      { heading: 'Handover', body: 'On {{date}}, {{developer_name}} handed over {{unit}} at {{property_address}} to {{buyer_name}}.' },
      { heading: 'Items handed over', body: 'Keys and access cards: {{keys}}. Documents: {{documents}}. Meter numbers and readings: {{meters}}.' },
      { heading: 'Snag list', body: 'Defects noted at handover, to be fixed by the Developer within {{snag_days}} days: {{snags}}.' },
      { heading: 'Defects period', body: 'The Developer repairs defects in workmanship that appear within {{defects_months}} months of handover.' },
    ],
  },
  // ───────── Services ─────────
  {
    key: 'maintenance_contract', title: 'Maintenance Service Contract', category: 'Services', roles: ['artisan', 'landlord', 'estate_manager'], signatories: ['Customer', 'Service provider'],
    summary: 'Regular servicing (generator, AC, borehole, cleaning…) for a fixed fee.',
    clauses: [
      { heading: 'Parties', body: 'This contract is made on {{date}} between {{customer_name}} ("the Customer") and {{provider_name}} ("the Provider").' },
      { heading: 'Services', body: 'The Provider will service {{equipment}} at {{property_address}} {{visit_frequency}}. Scope: {{scope}}.' },
      { heading: 'Fee', body: '₦{{fee}} {{fee_frequency}}, paid through RentCreeb. Parts are charged separately at cost with the Customer’s prior approval.' },
      { heading: 'Call-outs', body: 'Breakdowns between visits are attended to within {{response_hours}} hours of being reported in the app.' },
      { heading: 'Workmanship', body: 'Work is guaranteed for {{warranty_days}} days. The Provider fixes faulty workmanship at no charge.' },
      { heading: 'Term', body: 'From {{start_date}} to {{end_date}}. Either party may end it with 30 days’ notice in the app.' },
    ],
  },
  {
    key: 'service_agreement', title: 'Job Service Agreement', category: 'Services', roles: ['artisan'], signatories: ['Customer', 'Artisan'],
    summary: 'One job: scope, price, timeline and warranty.',
    clauses: [
      { heading: 'Parties', body: 'This agreement is made on {{date}} between {{customer_name}} ("the Customer") and {{provider_name}} ("the Artisan").' },
      { heading: 'Work', body: 'The Artisan will carry out: {{scope}} at {{property_address}}.' },
      { heading: 'Price', body: 'The agreed price is ₦{{price}}, held in RentCreeb escrow and released when the Customer confirms the job is done. Materials: {{materials}}.' },
      { heading: 'Timeline', body: 'Work starts on {{start_date}} and finishes by {{end_date}}.' },
      { heading: 'Changes', body: 'Any change to the work or price is agreed in the app before it is done.' },
      { heading: 'Warranty', body: 'The Artisan guarantees the work for {{warranty_days}} days after completion.' },
      { heading: 'Safety and property', body: 'The Artisan works safely and repairs any damage they cause to the Customer’s property.' },
    ],
  },
  // ───────── Short let ─────────
  {
    key: 'shortlet_house_rules', title: 'Short-let House Rules & Booking Terms', category: 'Short let', roles: ['landlord', 'estate_manager', 'agent'], signatories: ['Host', 'Guest'],
    summary: 'Check-in, house rules, deposit and cancellation for a short stay.',
    clauses: [
      { heading: 'Booking', body: '{{guest_name}} books {{property_address}} from {{check_in}} to {{check_out}} for {{guests}} guests.' },
      { heading: 'Check-in and check-out', body: 'Check-in from {{check_in_time}}; check-out by {{check_out_time}}.' },
      { heading: 'House rules', body: '{{house_rules}}' },
      { heading: 'Caution deposit', body: 'A refundable caution deposit of ₦{{caution_amount}} is held and returned within 48 hours of check-out, less the cost of any damage shown with photos.' },
      { heading: 'Cancellation', body: '{{cancellation_policy}}' },
      { heading: 'Power and utilities', body: '{{utilities}}' },
    ],
  },
];

export const templateByKey = (key: string) => TEMPLATES.find((t) => t.key === key) ?? null;
export const templatesForRole = (role: string) => TEMPLATES.filter((t) => (t.roles as string[]).includes(role));

const LABELS: Record<string, string> = {
  date: 'Date', landlord_name: 'Landlord’s name', tenant_name: 'Tenant’s name', tenant_names: 'Tenants’ names', property_address: 'Property address',
  start_date: 'Start date', end_date: 'End date', rent_amount: 'Rent (₦)', rent_frequency: 'Rent period (e.g. per year)', caution_amount: 'Caution deposit (₦)',
  notice_days: 'Notice period (days)', state: 'State', guarantor_name: 'Guarantor’s name', guarantor_address: 'Guarantor’s address',
  guarantor_relationship: 'Relationship to the tenant', guarantor_occupation: 'Guarantor’s occupation', guarantor_phone: 'Guarantor’s phone',
  guarantor_email: 'Guarantor’s email', liability_cap: 'Maximum liability (₦)', quit_date: 'Date to give up possession', reason: 'Reason',
  ntq_date: 'Date the notice to quit was served', recovery_date: 'Date to deliver up possession', vacate_date: 'Move-out date', forwarding_address: 'Forwarding address',
  owner_name: 'Owner’s name', manager_name: 'Manager’s name', agent_name: 'Agent’s name', developer_name: 'Developer’s name', buyer_name: 'Buyer’s name',
  seller_name: 'Seller’s name', customer_name: 'Customer’s name', provider_name: 'Service provider’s name', guest_name: 'Guest’s name',
  occupant_name: 'Occupant’s name', landowner_name: 'Landowner’s name', client_name: 'Client’s name', price: 'Price (₦)', fee: 'Fee',
  service_charge: 'Service charge (₦)', fees_amount: 'Agency and legal fees (₦)', offer_expiry: 'Offer valid until', application_date: 'Application date',
};
const labelFor = (k: string) => LABELS[k] ?? k.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

/** The placeholders used in a set of clauses, in order of first use, with labels for the fill-in form. */
export function placeholders(clauses: Clause[]) {
  const seen = new Set<string>();
  for (const c of clauses) for (const m of `${c.heading} ${c.body}`.matchAll(/\{\{(\w+)\}\}/g)) seen.add(m[1]);
  return [...seen].map((key) => ({ key, label: labelFor(key) }));
}
const BLANK = '______________';
/** Puts values into the placeholders; a missing value prints as a blank line to fill in by hand. */
export const fill = (text: string, v: Record<string, string | null | undefined>) => text.replace(/\{\{(\w+)\}\}/g, (_, k) => (v[k] != null && String(v[k]).trim() ? String(v[k]).trim() : BLANK));
export const fillClauses = (clauses: Clause[], v: Record<string, string | null | undefined>): Clause[] => clauses.map((c) => ({ heading: fill(c.heading, v), body: fill(c.body, v) }));

/** The user's saved copy of a template, or null (missing table before migration 065 counts as none). */
export async function savedTemplate(userId: string, key: string): Promise<{ title: string; clauses: Clause[]; updated_at: string } | null> {
  const { data, error } = await db.from('agreement_templates').select('title, clauses, updated_at').eq('owner_id', userId).eq('template_key', key).maybeSingle();
  if (error || !data) return null;
  return data as any;
}
/** What a user starts from: their own copy if saved, else the standard. */
export async function clausesFor(userId: string, key: string): Promise<{ title: string; clauses: Clause[]; custom: boolean }> {
  const def = templateByKey(key);
  if (!def) throw new Error(`Unknown template ${key}`);
  const mine = await savedTemplate(userId, key);
  return mine ? { title: mine.title || def.title, clauses: mine.clauses, custom: true } : { title: def.title, clauses: def.clauses, custom: false };
}

const fmtDay = (d?: string | null) => (d ? new Date(`${String(d).slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : null);
export const longDate = (d?: string | null) => fmtDay(d) ?? BLANK;
const PER = { monthly: 'per month', quarterly: 'per quarter (every 3 months)', yearly: 'per year' } as Record<string, string>;
/** Notice the law expects for each rent period (Lagos Tenancy Law 2011, s.13): monthly 1 month, quarterly 3 months, yearly 6 months. */
export const statutoryNoticeDays = (frequency: string) => (frequency === 'monthly' ? 30 : frequency === 'quarterly' ? 90 : 180);

/** Placeholder values that come from a tenancy row (with properties, units, landlord and tenant joined). */
export function tenancyValues(t: any): Record<string, string> {
  const naira = (k: unknown) => (Number(k) / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 });
  const name = (p: any) => [p?.first_name, p?.last_name].filter(Boolean).join(' ');
  const unit = t.unit_label ?? t.units?.label;
  return {
    date: longDate(new Date().toISOString()),
    landlord_name: name(t.landlord) || 'The Landlord', tenant_name: name(t.tenant) || t.invite_name || 'The Tenant',
    property_address: [unit, t.properties?.title, t.properties?.address].filter(Boolean).join(', '),
    rent_amount: naira(t.rent_kobo), rent_frequency: PER[t.frequency] ?? t.frequency, start_date: longDate(t.lease_start), end_date: fmtDay(t.lease_end) ?? 'the end of the agreed term',
    caution_amount: t.properties?.caution_fee_kobo ? naira(t.properties.caution_fee_kobo) : '', state: t.properties?.state || 'Lagos',
    notice_days: String(statutoryNoticeDays(t.frequency)),
  };
}
