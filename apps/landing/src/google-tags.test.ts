import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { googleTags, googleTagsSnippet } from './google-tags.ts';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('GA4 and GTM use the noscratch property and container on production hosts only', () => {
  assert.deepEqual(googleTags, {
    measurementId: 'G-FRLK3TET4N',
    containerId: 'GTM-WPTT7RH5',
    hosts: ['noscratch.nowly.co.jp', 'slack-terminal.nowly.co.jp'],
  });
  assert.match(googleTagsSnippet, /if\(hosts\.indexOf\(location\.hostname\)<0\)return;/);
  assert.ok(googleTagsSnippet.includes('["noscratch.nowly.co.jp","slack-terminal.nowly.co.jp"],"G-FRLK3TET4N","GTM-WPTT7RH5"'));
  assert.match(googleTagsSnippet, /allow_google_signals:false,allow_ad_personalization_signals:false/);
});

test('the root layout renders the tags in head, so / and /privacy both load them', () => {
  const layout = read('../app/layout.tsx');
  const head = layout.slice(layout.indexOf('<head>'), layout.indexOf('</head>'));
  assert.equal(head.match(/<GoogleTags \/>/g)?.length, 1);
  assert.match(read('../app/google-tags.tsx'), /dangerouslySetInnerHTML=\{\{ __html: googleTagsSnippet \}\}/);
});

test('privacy policy discloses the Google Analytics and Google Tag Manager transfer', () => {
  const privacy = read('../app/privacy/page.tsx');
  assert.match(privacy, /Google アナリティクスと Google タグ マネージャー/);
  assert.match(privacy, /https:\/\/policies\.google\.com\/technologies\/partner-sites/);
  assert.match(privacy, /https:\/\/tools\.google\.com\/dlpage\/gaoptout/);
});

test('the snippet loads gtag and GTM on production hosts and does nothing elsewhere', async () => {
  const { runInNewContext } = await import('node:vm');
  const run = (hostname: string) => {
    const appended: string[] = [];
    const window: { dataLayer?: unknown[] } = {};
    const document = { createElement: () => ({}), head: { appendChild: (s: { src: string }) => appended.push(s.src) } };
    runInNewContext(googleTagsSnippet, { window, document, location: { hostname } });
    return { appended, dataLayer: window.dataLayer ?? [] };
  };
  for (const host of googleTags.hosts) {
    const result = run(host);
    assert.deepEqual(result.appended, [
      'https://www.googletagmanager.com/gtag/js?id=G-FRLK3TET4N',
      'https://www.googletagmanager.com/gtm.js?id=GTM-WPTT7RH5',
    ]);
    assert.equal(result.dataLayer.length, 3);
  }
  for (const host of ['localhost', 'slack-terminal-downloads.workers.dev']) {
    assert.deepEqual(run(host), { appended: [], dataLayer: [] });
  }
});

test('privacy policy lists what enhanced measurement sends and carries the release date', () => {
  const privacy = read('../app/privacy/page.tsx');
  assert.match(privacy, /スクロール、リンクのクリック、ファイルのダウンロード/);
  assert.match(privacy, /IP アドレス/);
  assert.match(privacy, /更新日：2026年11月14日/);
});
