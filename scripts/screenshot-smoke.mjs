// The Dockerfile runs this as the node user: the image build fails when Chromium cannot take a screenshot.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from '/usr/local/lib/node_modules/playwright/index.mjs';

const PNG = '89504e470d0a1a0a';
const SIZES = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

assert.equal(process.getuid(), 1000, 'the smoke test must run as the node user');
const server = createServer((_req, res) => res.setHeader('Content-Type', 'text/html').end('<h1>Screenshot smoke test</h1>'));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await chromium.launch({ timeout: 30_000 });
  for (const viewport of SIZES) {
    const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const image = await page.screenshot();
    assert.equal(image.subarray(0, 8).toString('hex'), PNG);
    assert.deepEqual({ width: image.readUInt32BE(16), height: image.readUInt32BE(20) }, viewport);
    await page.close();
  }
  console.log(`Chromium ${browser.version()} takes screenshots`);
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
}
