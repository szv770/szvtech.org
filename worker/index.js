/* ==========================================================================
   SZVTECH on Cloudflare Workers — the one piece of server code.

   The site is still static files + small `api/<name>.js` functions written
   in Vercel/Node style (`export default function handler(req, res)`). This
   Worker runs in front of every request and does what Vercel used to do:

     1. site-wide headers from vercel.json  (X-Robots-Tag: noindex, nofollow)
     2. rewrites from vercel.json           (/admin, /.env … → /sys decoy,
                                             /url/<code> → /api/go?c=<code>)
     3. /api/<name> → runs api/<name>.js through a tiny Node-style req/res shim
     4. everything else → the static files (env.ASSETS), 404.html for misses

   vercel.json stays the single source of truth for rules, so the local
   devserver (tools/devserver.mjs) and production behave the same.
   Adding an endpoint: create api/<name>.js AND add it to API below
   (worker/worker.test.mjs fails if you forget).
   ========================================================================== */

import rules from '../vercel.json' with { type: 'json' };
import go from '../api/go.js';
import ip from '../api/ip.js';
import iss from '../api/iss.js';
import links from '../api/links.js';
import notes from '../api/notes.js';
import now from '../api/now.js';
import weather from '../api/weather.js';
import zmanim from '../api/zmanim.js';

export const API = { go, ip, iss, links, notes, now, weather, zmanim };

const MAX_BODY = 256 * 1024;        // the API libs cap far lower; this is a backstop
const HANDLER_TIMEOUT_MS = 25000;

/* ---------- vercel.json rules (path-to-regexp subset, same as devserver) ---------- */
export function toRe(src) {
  const names = [];
  let re = '', i = 0;
  while (i < src.length) {
    const m = /^:([A-Za-z_]\w*)(\((?:[^()\\]|\\.)*\))?/.exec(src.slice(i));
    if (m) { names.push(m[1]); re += m[2] ? m[2] : '([^/]+)'; i += m[0].length; continue; }
    if (src.startsWith('(.*)', i)) { re += '(.*)'; i += 4; continue; }
    re += src[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); i++;
  }
  const out = new RegExp('^' + re + '$'); out.names = names; return out;
}
const REWRITES = (rules.rewrites || []).map((r) => ({ re: toRe(r.source), dest: r.destination }));
const HEADERS = (rules.headers || []).map((h) => ({ re: toRe(h.source), headers: h.headers }));

/** Apply the first matching rewrite. Returns { path, query } (query = extra params or null). */
export function rewrite(pathname) {
  for (const r of REWRITES) {
    const m = r.re.exec(pathname);
    if (!m) continue;
    let dest = r.dest;
    (r.re.names || []).forEach((n, i) => { dest = dest.split(':' + n).join(encodeURIComponent(m[i + 1])); });
    const [p, q] = dest.split('?');
    return { path: p, query: q ? new URLSearchParams(q) : null };
  }
  return { path: pathname, query: null };
}

function withSiteHeaders(resp, pathname) {
  const extra = [];
  for (const h of HEADERS) if (h.re.test(pathname)) extra.push(...h.headers);
  if (!extra.length) return resp;
  const out = new Response(resp.body, resp);   // headers become mutable
  for (const { key, value } of extra) out.headers.set(key, value);
  return out;
}

/* ---------- Node/Vercel-style req/res shim ---------- */
const enc = new TextEncoder();
function cfHeaders(request, url) {
  const h = {};
  request.headers.forEach((v, k) => { h[k] = v; });
  const ipAddr = h['cf-connecting-ip'];
  if (ipAddr && !h['x-forwarded-for']) h['x-forwarded-for'] = ipAddr;
  if (!h['x-forwarded-proto']) h['x-forwarded-proto'] = url.protocol.replace(':', '');
  // Cloudflare puts visitor location on request.cf; api/ip.js reads the cf-* header names
  const cf = request.cf || {};
  const geo = {
    'cf-ipcountry': cf.country, 'cf-ipcity': cf.city, 'cf-region': cf.region, 'cf-region-code': cf.regionCode,
    'cf-postal-code': cf.postalCode, 'cf-ipcontinent': cf.continent, 'cf-iplatitude': cf.latitude,
    'cf-iplongitude': cf.longitude, 'cf-timezone': cf.timezone, 'cf-ipasn': cf.asn, 'cf-ipasorg': cf.asOrganization,
  };
  for (const [k, v] of Object.entries(geo)) if (v != null && v !== '' && h[k] == null) h[k] = String(v);
  return h;
}

export async function runHandler(handler, request, url, extraQuery = null) {
  const headers = cfHeaders(request, url);
  const query = Object.fromEntries(url.searchParams);
  if (extraQuery) for (const [k, v] of extraQuery) query[k] = v;
  let body;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const buf = await request.arrayBuffer();
    if (buf.byteLength > MAX_BODY) return new Response(JSON.stringify({ error: 'too large' }), { status: 413, headers: { 'Content-Type': 'application/json' } });
    body = new TextDecoder().decode(buf);
  }
  const qs = new URLSearchParams(query).toString();
  const req = {
    method: request.method, url: url.pathname + (qs ? '?' + qs : ''), headers, query, body,
    socket: { remoteAddress: headers['cf-connecting-ip'] || '' },
    async *[Symbol.asyncIterator]() { /* body already read into req.body */ },
    on() { return req; }, once() { return req; }, destroy() {},
  };

  let status = 200, ended = false, finish;
  const out = new Headers(), chunks = [];
  const done = new Promise((r) => { finish = r; });
  const res = {
    headersSent: false,
    get statusCode() { return status; }, set statusCode(v) { status = v | 0; },
    setHeader(k, v) {
      if (Array.isArray(v)) { out.delete(k); v.forEach((x) => out.append(k, String(x))); } else out.set(k, String(v));
      return res;
    },
    getHeader(k) { const v = out.get(k); return v === null ? undefined : v; },
    hasHeader(k) { return out.has(k); },
    removeHeader(k) { out.delete(k); },
    writeHead(s, h) { status = s; if (h) for (const [k, v] of Object.entries(h)) res.setHeader(k, v); return res; },
    write(c) {
      if (c != null) chunks.push(typeof c === 'string' ? enc.encode(c) : c instanceof Uint8Array ? c : new Uint8Array(c));
      res.headersSent = true; return true;
    },
    end(c) { if (ended) return res; if (c != null) res.write(c); ended = true; res.headersSent = true; finish(); return res; },
    status(c) { status = c; return res; },
    json(o) { if (!out.has('Content-Type')) out.set('Content-Type', 'application/json; charset=utf-8'); return res.end(JSON.stringify(o)); },
    send(b) { return res.end(typeof b === 'object' && b !== null && !(b instanceof Uint8Array) ? JSON.stringify(b) : b); },
    redirect(a, b) { const [s, loc] = typeof a === 'number' ? [a, b] : [307, a]; status = s; out.set('Location', loc); return res.end(); },
    on() { return res; }, once() { return res; },
  };

  let timer;
  try {
    await handler(req, res);
    if (!ended) await Promise.race([done, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), HANDLER_TIMEOUT_MS); })]);
  } catch (e) {
    if (!ended) return new Response(JSON.stringify({ error: e && e.message === 'timeout' ? 'timeout' : 'server error' }), { status: e && e.message === 'timeout' ? 504 : 500, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  } finally { clearTimeout(timer); }

  let len = 0; for (const c of chunks) len += c.length;
  const bytes = new Uint8Array(len); let o = 0; for (const c of chunks) { bytes.set(c, o); o += c.length; }
  const noBody = request.method === 'HEAD' || status === 204 || status === 304;
  return new Response(noBody ? null : bytes, { status, headers: out });
}

/* ---------- static files ---------- */
async function serveAsset(env, request, url, pathname) {
  // "/sys/index.html" would get a redirect to "/sys/" from the asset server; ask for the folder
  // instead so the visitor's address bar keeps showing what they typed (e.g. /admin)
  const p = pathname.replace(/\/index\.html$/, '/');
  const target = new URL(p + url.search, url);
  return env.ASSETS.fetch(new Request(target, request));
}
async function notFound(env, request, url) {
  const r = await env.ASSETS.fetch(new Request(new URL('/404.html', url), { method: 'GET', headers: request.headers }));
  return new Response(r.ok ? r.body : 'not found', { status: 404, headers: { 'Content-Type': r.ok ? 'text/html; charset=utf-8' : 'text/plain' } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const original = url.pathname;
    let resp;
    try {
      const { path, query } = rewrite(original);
      const api = /^\/api\/([^/]+?)(?:\.js)?\/?$/.exec(path);
      if (api || path.startsWith('/api/')) {
        const handler = api && !api[1].startsWith('_') && Object.prototype.hasOwnProperty.call(API, api[1]) ? API[api[1]] : null;
        resp = handler ? await runHandler(handler, request, url, query) : await notFound(env, request, url);
      } else {
        resp = await serveAsset(env, request, url, path);
      }
    } catch (e) {
      resp = new Response('server error', { status: 500, headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } });
    }
    return withSiteHeaders(resp, original);
  },
};
