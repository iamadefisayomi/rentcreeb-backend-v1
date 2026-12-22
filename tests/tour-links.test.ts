/** Virtual tour links (offline): npx tsx --test tests/tour-links.test.ts */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTourLink } from '../src/lib/tourLinks';

test('Kuula and Matterport links are accepted and tidied', () => {
  assert.equal(parseTourLink('https://kuula.co/share/NQRgc?fs=1')?.url, 'https://kuula.co/share/NQRgc?logo=1&info=1&fs=1&vr=1&thumbs=1');
  assert.equal(parseTourLink('kuula.co/share/collection/7lVLq')?.url, 'https://kuula.co/share/collection/7lVLq?logo=1&info=1&fs=1&vr=1&thumbs=1');
  assert.equal(parseTourLink('https://my.matterport.com/show/?m=SxQL3iGyoDo')?.url, 'https://my.matterport.com/show/?m=SxQL3iGyoDo');
});

test('other sites, look-alike hosts and odd paths are refused (they would be framed in listings)', () => {
  for (const bad of ['https://evil.com/share/NQRgc', 'https://kuula.co.evil.com/share/NQRgc', 'https://kuula.co/profile/someone', 'javascript:alert(1)', 'https://my.matterport.com/show/?m=<x>', 'not a link'])
    assert.equal(parseTourLink(bad), null, bad);
});
