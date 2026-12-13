/** Upload content checks (offline): npx tsx --test tests/uploads.test.ts */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contentMatches, sniff, storedName } from '../src/routes/uploads.routes';

const bytes = (...parts: (string | number[])[]) => Buffer.concat(parts.map((p) => typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p)));
const JPEG = bytes([0xff, 0xd8, 0xff, 0xe0], '\0\x10JFIF');
const PNG = bytes('\x89PNG\r\n\x1a\n', '\0\0\0\rIHDR');
const WEBP = bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 ');
const HEIC = bytes([0, 0, 0, 0x18], 'ftypheic', [0, 0, 0, 0]);
const MP4 = bytes([0, 0, 0, 0x18], 'ftypisom', [0, 0, 0, 0]);
const MOV = bytes([0, 0, 0, 0x14], 'ftypqt  ', [0, 0, 0, 0]);
const PDF = bytes('%PDF-1.7\n');
const DOCX = bytes('PK\x03\x04', [20, 0]);
const DOC = bytes([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const HTML = bytes('<!DOCTYPE html><script>alert(1)</script>');
const SVG = bytes('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');

test('recognises real files by their bytes', () => {
  assert.equal(sniff(JPEG), 'image/jpeg');
  assert.equal(sniff(PNG), 'image/png');
  assert.equal(sniff(WEBP), 'image/webp');
  assert.equal(sniff(HEIC), 'image/heic');
  assert.equal(sniff(MP4), 'video/mp4');
  assert.equal(sniff(MOV), 'video/quicktime');
  assert.equal(sniff(PDF), 'application/pdf');
  assert.equal(sniff(HTML), null);
});

test('accepts a file only when its content matches the declared type', () => {
  assert.ok(contentMatches('image/jpeg', JPEG));
  assert.ok(contentMatches('image/png', PNG));
  assert.ok(contentMatches('image/heif', HEIC));
  assert.ok(contentMatches('video/mp4', MOV)); // pickers label .mov as mp4 and the other way round
  assert.ok(contentMatches('video/quicktime', MP4));
  assert.ok(contentMatches('application/pdf', PDF));
  assert.ok(contentMatches('application/vnd.openxmlformats-officedocument.wordprocessingml.document', DOCX));
  assert.ok(contentMatches('application/msword', DOC));
  assert.ok(contentMatches('text/plain', bytes('Rent receipt for March\n')));
});

test('refuses web pages and scripts dressed up as photos or documents', () => {
  assert.equal(contentMatches('image/png', HTML), false);
  assert.equal(contentMatches('image/jpeg', SVG), false);
  assert.equal(contentMatches('application/pdf', HTML), false);
  assert.equal(contentMatches('image/png', JPEG), false);
  assert.equal(contentMatches('text/plain', HTML), false);
  assert.equal(contentMatches('text/plain', SVG), false);
  assert.equal(contentMatches('application/msword', DOCX), false);
});

test('the stored extension comes from the verified type, not the file name', () => {
  assert.equal(storedName('evil.html', 'image/png'), 'evil.png');
  assert.equal(storedName('photo.svg', 'image/jpeg'), 'photo.jpg');
  assert.equal(storedName('../../etc/passwd', 'application/pdf'), 'file.pdf');
  assert.equal(storedName('My flat (front).JPEG', 'image/jpeg'), 'My flat front.jpg');
  assert.equal(storedName('lease', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'), 'lease.docx');
  assert.equal(storedName('<script>.mp4', 'video/mp4'), 'script.mp4');
  assert.equal(storedName('.', 'image/webp'), 'file.webp');
});
