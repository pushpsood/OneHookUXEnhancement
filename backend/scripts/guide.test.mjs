import { chromium } from 'playwright-core';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../dist/app.js';
import { loadContextualFeatureConfig } from '../dist/contextConfig.js';

test('Chrome on mobile and desktop', { timeout: 95_000 }, async t => {
  const live = process.env.DEPLOY_STAGE === 'gamma';
  const revision = process.env.BUILD_SOURCEVERSION;
  let base = 'https://chatbot.gamma.onehook.club';
  if (!live) {
    const server = createApp({
      contextualConfig: loadContextualFeatureConfig({ ONEHOOK_STAGE: 'gamma' }), corsAllowedOrigins: [],
      publicChat: { client: {}, deployment: 'unused', productContextProvider: async () => assert.fail() },
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    base = 'http://127.0.0.1:' + server.address().port;
  }
  const browser = await chromium.launch({ headless: true, executablePath: process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  for (const width of [390, 1280]) {
    await t.test('Guide at ' + width + 'px', async t => {
      const page = await browser.newPage({ viewport: { width, height: 800 }, isMobile: width < 500, hasTouch: width < 500 });
      t.after(() => page.close());
      const errors = [];
      page.on('pageerror', error => errors.push(error.name));
      page.on('console', message => { if (message.type() === 'error') errors.push('console error'); });
      page.setDefaultTimeout(12_000);
      const documentResponse = await page.goto(base + '/guide/');
      assert.equal(documentResponse.status(), 200);
      if (live) assert.equal(documentResponse.headers()['x-onehook-revision'], revision);
      const noOverflow = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await noOverflow();
      const response = page.waitForResponse(r => r.url() === base + '/api/public/product-chat');
      const start = performance.now();
      await page.getByRole('button', { name: 'Can I just chat?' }).click();
      await page.getByText('Yes. You can use OneHook', { exact: false }).waitFor();
      const ms = Math.round(performance.now() - start);
      console.log('Guide click to visible reply (ms)', ms);
      assert.ok(ms < 5000, 'Quick answer exceeded the regression budget');
      assert.match((await response).headers()['content-type'], /text\/event-stream/);
      if (live) assert.equal((await response).headers()['x-onehook-revision'], revision);
      await page.getByRole('textbox').fill('How do I join?');
      await page.getByRole('button', { name: 'Send question' }).click();
      await page.getByText('Create your account', { exact: false }).waitFor();
      await noOverflow();
      await page.getByRole('button', { name: 'New chat' }).click();
      assert.equal(await page.getByRole('article').count(), 0);
      assert.ok(await page.getByRole('heading').isVisible());
      assert.deepEqual(errors, []);
    });
  }
});
