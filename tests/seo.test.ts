/** SEO rules (offline: no database): npx tsx --test tests/seo.test.ts */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { facets, listingIndexability, slug, type InvListing } from '../src/services/seo';

const base = { status: 'approved', listing_visibility: 'public', availability_paused_at: null, seo_exclude: false, owner_id: 'x' };

test('only live, public, confirmed listings may be indexed', async () => {
  assert.deepEqual(await listingIndexability({ ...base, status: 'rented' }), { indexable: false, reason: 'no_longer_available' });
  assert.deepEqual(await listingIndexability({ ...base, status: 'pending' }), { indexable: false, reason: 'not_live' });
  assert.deepEqual(await listingIndexability({ ...base, listing_visibility: 'private' }), { indexable: false, reason: 'not_public' });
  // A paused listing must stay out even when the seo_exclude column doesn't exist yet (the sitemap bug fixed 12-19).
  const { seo_exclude: _drop, ...noExcludeColumn } = base;
  assert.deepEqual(await listingIndexability({ ...noExcludeColumn, availability_paused_at: '2026-12-03T06:30:01Z' }), { indexable: false, reason: 'availability_unconfirmed' });
  assert.deepEqual(await listingIndexability({ ...base, seo_exclude: true }), { indexable: false, reason: 'excluded_by_staff' });
});

test('slugs match the website address rules', () => {
  assert.equal(slug('Lekki Phase 1'), 'lekki-phase-1');
  assert.equal(slug('  Ìkòyí & V.I. '), 'ikoyi-and-v-i');
  assert.equal(slug(null), '');
});

const row = (o: Partial<InvListing>): InvListing => ({ id: Math.random().toString(36), title: 't', city: null, listedIn: 'for-rent', type: 'apartment', state: 'Lagos', area: 'Yaba', lga: null, beds: 2, priceKobo: 100_000_00, period: 'yearly', updatedAt: '2026-12-01T00:00:00Z', images: [], ...o } as InvListing);

test('facet counts and prices come only from real rows', () => {
  const f = facets([row({ priceKobo: 1_000_000_00 }), row({ priceKobo: 3_000_000_00, updatedAt: '2026-12-10T00:00:00Z' }), row({ area: 'Ikeja', priceKobo: 2_000_000_00 })]);
  const lagos = f.find((x) => x.listedIn === 'for-rent' && x.state === 'Lagos' && !x.area && !x.type)!;
  assert.equal(lagos.count, 3);
  assert.deepEqual([lagos.minKobo, lagos.medianKobo, lagos.maxKobo], [1_000_000_00, 2_000_000_00, 3_000_000_00]);
  assert.equal(lagos.lastmod, '2026-12-10T00:00:00Z');
  const yaba2bed = f.find((x) => x.state === 'Lagos' && x.area === 'Yaba' && x.type === 'apartment' && x.beds === 2)!;
  assert.equal(yaba2bed.count, 2);
  // Odd bedroom counts don't create pages.
  assert.ok(!facets([row({ beds: 14 })]).some((x) => x.beds === 14));
});
