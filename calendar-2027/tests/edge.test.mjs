// Runs the CloudFront Function locally with a fake key-value store.
//   node calendar-2027/tests/edge.test.mjs
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';

const source = readFileSync(new URL('../edge/function.js', import.meta.url), 'utf8');
assert.ok(Buffer.byteLength(source) < 10 * 1024, 'function must stay under 10 KB');

const SECRET = 'test-secret';
const store = { mode: 'open', secret: SECRET };
const stub = { kvs: () => ({ get: async (k) => { if (k in store) return store[k]; throw new Error('missing'); } }) };
const ctx = { cf: stub, crypto: nodeCrypto, Date, JSON, String, parseInt, console };
vm.createContext(ctx);
vm.runInContext(source.replace("import cf from 'cloudfront';", '').replace("import crypto from 'crypto';", '') + '\nthis.handler = handler;', ctx);
const handler = ctx.handler;

const sign = (kind, subject, exp, secret = SECRET) => {
  const payload = `${kind}.${subject}.${exp}`;
  return `${payload}.${nodeCrypto.createHmac('sha256', secret).update(payload).digest('hex').slice(0, 32)}`;
};
const FUTURE = 1833926400; // 2028-02-05
const visitor = sign('v', 'LUIS-7K2P', FUTURE);
const preview = sign('p', 'TORIBIOS', FUTURE);
const signPaper = (exp, secret = SECRET) => `${exp}.${nodeCrypto.createHmac('sha256', secret).update(`paper.${exp}`).digest('hex').slice(0, 32)}`;
const paper = { calendar2027_paper: signPaper(FUTURE) };

const req = (uri, { cookies = {}, method = 'GET', host } = {}) => ({ request: { uri, method, headers: host ? { host: { value: host } } : {}, cookies: Object.fromEntries(Object.entries(cookies).map(([k, v]) => [k, { value: v }])), querystring: {} } });
const realNow = Date.now;
const at = (iso) => { Date.now = () => new Date(iso).getTime(); };
const json = (r) => JSON.parse(r.body);

let r;
// hygiene and allow-list
for (const bad of ['/march/../wall/index.json', '/months/december/index.json', '/months/index.html', '/m%6fnths/december/index.json', '/Months/december/index.json', '//march', '/march\\x', '/assets/../index.html', '/assets/x%2e', '/march/p/../../months/december/index.json', '/march/p/zz.webp', '/march/extra', '/maybe', '/wall/other.html', '/index.json', '/robots.txt']) {
  r = await handler(req(bad)); assert.equal(r.statusCode, 403, `should refuse ${bad}`);
}
// api path charset is checked loosely (the api re-validates); uppercase and % are allowed there
r = await handler(req('/api/posts', { cookies: paper })); assert.equal(r.uri, '/api/posts');
r = await handler(req('/api/w%61ll/posts')); assert.equal(r.statusCode, 403, 'percent in api path refused');

// modes
store.mode = 'closed';
r = await handler(req('/')); assert.equal(r.statusCode, 503); assert.match(r.headers['content-type'].value, /html/);
r = await handler(req('/api/posts', { method: 'POST' })); assert.equal(r.statusCode, 503); assert.equal(json(r).error, 'closed');
store.mode = 'paused';
r = await handler(req('/api/health')); assert.equal(r.statusCode, 503, 'paused blocks every api call'); assert.equal(json(r).error, 'paused');
r = await handler(req('/', { cookies: paper })); assert.equal(r.uri, '/index.html', 'paused keeps pages up');
delete store.mode;
r = await handler(req('/')); assert.equal(r.statusCode, 503, 'missing mode fails closed');
store.mode = 'garbage';
r = await handler(req('/')); assert.equal(r.statusCode, 503, 'unknown mode fails closed');
store.mode = 'open';

// pages and assets
r = await handler(req('/', { cookies: paper })); assert.equal(r.uri, '/index.html');
r = await handler(req('/preview')); assert.equal(r.uri, '/index.html', 'preview serves the front page');
r = await handler(req('/preview/')); assert.equal(r.uri, '/index.html');
r = await handler(req('/preview/x')); assert.equal(r.statusCode, 403);
r = await handler(req('/wall')); assert.equal(r.uri, '/wall/index.html');
r = await handler(req('/wall/')); assert.equal(r.uri, '/wall/index.html');
r = await handler(req('/404.html')); assert.equal(r.uri, '/404.html');
r = await handler(req('/months')); assert.equal(r.uri, '/months.html');
r = await handler(req('/months/')); assert.equal(r.uri, '/months.html');
r = await handler(req('/assets/app.js')); assert.equal(r.uri, '/assets/app.js');
r = await handler(req('/march')); assert.equal(r.uri, '/month.html');
r = await handler(req('/march/')); assert.equal(r.uri, '/month.html');

// month data: any valid visitor cookie opens any month
at('2026-11-12T12:00:00Z');
r = await handler(req('/march/index.json')); assert.equal(r.statusCode, 423); assert.equal(json(r).error, 'locked');
r = await handler(req('/march/index.json', { cookies: { calendar2027_s: visitor } })); assert.equal(r.uri, '/months/march/index.json');
r = await handler(req('/march/p/0123456789ab_t.webp', { cookies: { calendar2027_s: visitor } })); assert.equal(r.uri, '/months/march/p/0123456789ab_t.webp');
r = await handler(req('/december/index.json', { cookies: { calendar2027_s: visitor } })); assert.equal(r.uri, '/months/december/index.json', 'no time lock');

// bad cookies
r = await handler(req('/march/index.json', { cookies: { calendar2027_s: sign('v', 'LUIS-7K2P', FUTURE, 'other') } })); assert.equal(r.statusCode, 423, 'wrong secret');
r = await handler(req('/march/index.json', { cookies: { calendar2027_s: sign('v', 'LUIS-7K2P', 1000) } })); assert.equal(r.statusCode, 423, 'expired');
r = await handler(req('/march/index.json', { cookies: { calendar2027_s: visitor.slice(0, -1) + '0' } })); assert.equal(r.statusCode, 423, 'tampered sig');
r = await handler(req('/march/index.json', { cookies: { calendar2027_s: sign('a', 'TORIBIOS', FUTURE) } })); assert.equal(r.statusCode, 423, 'admin cookie kind is not for the edge');
r = await handler(req('/march/index.json', { cookies: { calendar2027_s: sign('v', 'bad.subject', FUTURE) } })); assert.equal(r.statusCode, 423, 'dot in subject');
r = await handler(req('/march/index.json', { cookies: { calendar2027_s: 'garbage' } })); assert.equal(r.statusCode, 423);
delete store.secret;
r = await handler(req('/march/index.json', { cookies: { calendar2027_s: visitor } })); assert.equal(r.statusCode, 423, 'no secret configured means locked');
store.secret = SECRET;

// admin cookie kind p is accepted too
r = await handler(req('/december/index.json', { cookies: { calendar2027_s: preview } })); assert.equal(r.uri, '/months/december/index.json');

// the redirect address (printed on the paper) sends to the site, path kept, in every mode
const REDIRECT = 'calendar-2026.toribios.molpecer.es';
const SITE = 'calendar-2027.toribios.molpecer.es';
const moved = (r, path) => {
  assert.equal(r.statusCode, 301); assert.equal(r.headers.location.value, `https://${SITE}${path}`);
  assert.equal(r.headers['cache-control'].value, 'no-store', 'redirect is never cached, so each scan renews the pass');
  const c = r.cookies.calendar2027_paper, exp = c.value.split('.')[0];
  assert.equal(c.value, signPaper(exp), 'paper pass is signed');
  assert.ok(parseInt(exp, 10) * 1000 > Date.now() + 399 * 86400 * 1000, 'paper pass lasts 400 days');
  assert.match(c.attributes, /Domain=toribios\.molpecer\.es/); assert.match(c.attributes, /HttpOnly/); assert.match(c.attributes, /Secure/);
};
moved(await handler(req('/', { host: REDIRECT })), '/');
moved(await handler(req('/march', { host: REDIRECT })), '/march');
moved(await handler(req('/api/posts', { host: REDIRECT, method: 'POST' })), '/api/posts');
moved(await handler(req('/', { host: REDIRECT.toUpperCase() })), '/');
moved(await handler(req('/', { host: 'd1234abcd.cloudfront.net' })), '/');
for (const mode of ['paused', 'closed']) {
  store.mode = mode; moved(await handler(req('/march', { host: REDIRECT })), '/march');
}
store.mode = 'open';
r = await handler(req('/march/../wall', { host: REDIRECT })); assert.equal(r.statusCode, 403, 'bad paths are refused before the redirect');
r = await handler(req('/', { host: SITE, cookies: paper })); assert.equal(r.uri, '/index.html');
r = await handler(req('/', { host: SITE.toUpperCase(), cookies: paper })); assert.equal(r.uri, '/index.html');
r = await handler(req('/march/index.json', { host: SITE, cookies: { calendar2027_s: visitor } })); assert.equal(r.uri, '/months/march/index.json');

// paper pass: without it, the front page goes to /preview and submissions are refused
const toPreview = (r, why) => { assert.equal(r.statusCode, 302, why); assert.equal(r.headers.location.value, '/preview'); assert.equal(r.headers['cache-control'].value, 'no-store'); };
toPreview(await handler(req('/', { host: SITE })), 'no pass');
toPreview(await handler(req('/index.html', { host: SITE })), 'no pass, index.html');
toPreview(await handler(req('/', { host: SITE, cookies: { calendar2027_paper: '1' } })), 'hand-made cookie');
toPreview(await handler(req('/', { host: SITE, cookies: { calendar2027_paper: signPaper(FUTURE, 'other') } })), 'wrong secret');
toPreview(await handler(req('/', { host: SITE, cookies: { calendar2027_paper: signPaper(1000) } })), 'expired');
toPreview(await handler(req('/', { host: SITE, cookies: { calendar2027_paper: signPaper(FUTURE).slice(0, -1) + '0' } })), 'tampered');
toPreview(await handler(req('/', { host: SITE, cookies: { calendar2027_s: visitor } })), 'a visitor code is not a paper pass');
r = await handler(req('/preview', { host: SITE })); assert.equal(r.uri, '/index.html', 'preview is open to all');
r = await handler(req('/preview', { host: SITE, cookies: paper })); assert.equal(r.uri, '/index.html', 'no loop');
r = await handler(req('/api/posts', { host: SITE, method: 'POST' })); assert.equal(r.statusCode, 403); assert.equal(json(r).error, 'preview');
r = await handler(req('/api/posts', { host: SITE, method: 'POST', cookies: { calendar2027_paper: '1' } })); assert.equal(r.statusCode, 403, 'hand-made cookie cannot submit');
r = await handler(req('/api/posts', { host: SITE, method: 'POST', cookies: paper })); assert.equal(r.uri, '/api/posts', 'pass holders submit');
r = await handler(req('/months', { host: SITE })); assert.equal(r.uri, '/months.html', 'months page needs no pass');
r = await handler(req('/api/health', { host: SITE })); assert.equal(r.uri, '/api/health', 'other api calls need no pass');
// preview=off: everyone gets the form and can submit; any other value (or unset) keeps it on
store.preview = 'off';
r = await handler(req('/', { host: SITE })); assert.equal(r.uri, '/index.html', 'preview off: form for all');
r = await handler(req('/api/posts', { host: SITE, method: 'POST' })); assert.equal(r.uri, '/api/posts', 'preview off: submit without pass');
r = await handler(req('/preview', { host: SITE })); assert.equal(r.uri, '/index.html', 'preview page still served');
moved(await handler(req('/', { host: REDIRECT })), '/');
for (const v of ['on', 'garbage', '']) {
  store.preview = v; toPreview(await handler(req('/', { host: SITE })), `preview=${v}`);
}
delete store.preview;
toPreview(await handler(req('/', { host: SITE })), 'preview unset means on');
// the redirect hands out a pass the site accepts
const handed = (await handler(req('/', { host: REDIRECT }))).cookies.calendar2027_paper.value;
r = await handler(req('/', { host: SITE, cookies: { calendar2027_paper: handed } })); assert.equal(r.uri, '/index.html');
// no secret: no pass is handed out and nobody gets the form (fails to preview)
delete store.secret;
r = await handler(req('/', { host: REDIRECT })); assert.equal(r.statusCode, 301); assert.equal(r.cookies, undefined);
toPreview(await handler(req('/', { host: SITE, cookies: paper })), 'no secret');
store.secret = SECRET;
// the edge's host must be the template's DomainName, or every host would be redirected away
const template = readFileSync(new URL('../../infra/calendar-2027/template.yaml', import.meta.url), 'utf8');
const param = (name) => template.match(new RegExp(`^  ${name}:\\n\\s+Type: String\\n\\s+Default: (\\S+)`, 'm'))[1];
assert.equal(source.match(/var SITE_HOST = '([^']+)'/)[1], param('DomainName'), 'SITE_HOST must equal DomainName');
assert.equal(param('DomainName'), SITE);
assert.equal(param('RedirectDomainName'), REDIRECT);

Date.now = realNow;
console.log('edge tests ok');
