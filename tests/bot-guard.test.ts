/** Which user agents the API turns away (offline): npx tsx --test tests/bot-guard.test.ts */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { automatedAgent } from '../src/middleware/botGuard';

test('the app, browsers and our own servers get through', () => {
  for (const ua of [
    'okhttp/4.9.2', // the Android app
    'RentCreeb/12 CFNetwork/1410.0.3 Darwin/22.6.0', // the iOS app
    'Expo/2.31.2 CFNetwork/1410.0.3 Darwin/22.6.0',
    'Mozilla/5.0 (Linux; Android 10; CUBOT X30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'node', // Node's fetch: the website's proxy and our scripts
  ])
    assert.equal(automatedAgent(ua), null, ua);
});

test('scraping tools, headless browsers and crawlers are turned away', () => {
  for (const [ua, why] of [
    ['', 'empty'],
    [undefined, 'empty'],
    ['python-requests/2.31.0', 'scripted'],
    ['Scrapy/2.11 (+https://scrapy.org)', 'scripted'],
    ['curl/8.4.0', 'scripted'],
    ['Wget/1.21', 'scripted'],
    ['Go-http-client/2.0', 'scripted'],
    [
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0 Safari/537.36',
      'scripted',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)',
      'crawler',
    ],
    ['CCBot/2.0 (https://commoncrawl.org/faq/)', 'crawler'],
    ['Mozilla/5.0 (compatible; Bytespider; spider-feedback@bytedance.com)', 'crawler'],
    ['Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)', 'crawler'],
    ['Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', 'crawler'],
  ] as const)
    assert.equal(automatedAgent(ua), why, String(ua));
});
