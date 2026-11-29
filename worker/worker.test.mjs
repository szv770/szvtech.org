// node worker/worker.test.mjs — the Cloudflare Worker router, with a fake ASSETS binding
import assert from 'node:assert/strict';
import fs from 'node:fs';
import worker, { API, rewrite } from './index.js';

const seen = [];
const env = { ASSETS: { fetch: async (req) => {
  const p = new URL(req.url).pathname; seen.push(p);
  if (p === '/404.html') return new Response('<h1>404 page</h1>', { status: 200, headers: { 'Content-Type': 'text/html' } });
  if (p === '/missing/') return new Response('', { status: 404 });
  return new Response('asset ' + p, { status: 200, headers: { 'Content-Type': 'text/html' } });
} } };
const get = (path, init) => worker.fetch(new Request('https://szvtech.org' + path, init), env);

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log('ok', name); };

await t('every api/*.js endpoint is wired into the worker', () => {
  const files = fs.readdirSync(new URL('../api/', import.meta.url)).filter((f) => f.endsWith('.js') && !f.startsWith('_')).map((f) => f.slice(0, -3)).sort();
  assert.deepEqual(Object.keys(API).sort(), files);
});
await t('static pages come from ASSETS with noindex header', async () => {
  const r = await get('/mic/');
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'asset /mic/');
  assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow');
});
await t('/api/now runs the Node-style handler', async () => {
  const r = await get('/api/now');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.ok(Math.abs(j.now - Date.now()) < 5000 || Math.abs((j.t || j.ms || j.now) - Date.now()) < 5000, JSON.stringify(j));
  assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.match(r.headers.get('cache-control') || '', /no-store/);
});
await t('/api/ip reads Cloudflare location from request.cf', async () => {
  const req = new Request('https://szvtech.org/api/ip', { headers: { 'cf-connecting-ip': '203.0.113.7' } });
  Object.defineProperty(req, 'cf', { value: { city: 'Brooklyn', country: 'US', timezone: 'America/New_York', latitude: '40.67', longitude: '-73.94' } });
  const r = await worker.fetch(req, env);
  const j = await r.json();
  const s = JSON.stringify(j);
  assert.ok(s.includes('203.0.113.7') && s.includes('Brooklyn'), s);
});
await t('decoy paths rewrite to /sys/ and keep the address', async () => {
  for (const p of ['/admin', '/wp-admin/x', '/.env', '/api/admin', '/phpmyadmin']) {
    seen.length = 0;
    const r = await get(p);
    assert.equal(r.status, 200, p);
    assert.deepEqual(seen, ['/sys/'], p);
  }
});
await t('/url/<code> goes to the go function', () => {
  const r = rewrite('/url/abc_1');
  assert.equal(r.path, '/api/go'); assert.equal(r.query.get('c'), 'abc_1');
});
await t('private/unknown api names get the 404 page', async () => {
  for (const p of ['/api/_notes-lib.js', '/api/nope', '/api/_speed']) {
    const r = await get(p);
    assert.equal(r.status, 404, p);
    assert.match(await r.text(), /404 page/);
  }
});
await t('HEAD has no body, POST body reaches handler', async () => {
  const r = await get('/api/now', { method: 'HEAD' });
  assert.equal(r.status, 200); assert.equal((await r.text()).length, 0);
  const p = await get('/api/notes', { method: 'POST', body: JSON.stringify({ x: 1 }), headers: { 'content-type': 'application/json' } });
  assert.ok(p.status >= 400 && p.status < 600 && p.status !== 500, 'notes without DB answers cleanly, got ' + p.status);
});
console.log(`\n${n} passed`);
