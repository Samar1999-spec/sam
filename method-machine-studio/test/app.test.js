import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import Stripe from 'stripe';
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';

const WEBHOOK_SECRET = 'whsec_test_secret';
const APP_URL = 'http://localhost:4010';
const silent = { info() {}, warn() {}, error() {} };

/* Real Stripe library for webhook signing and verification (offline), stubs for anything that would hit the network. */
const realStripe = new Stripe('sk_test_dummy');
const calls = [];
const subscriptions = new Map();
const stripe = {
  webhooks: realStripe.webhooks,
  customers: { create: async (p) => { calls.push(['customers.create', p]); return { id: `cus_${p.metadata.user_id}` }; } },
  checkout: { sessions: { create: async (p) => { calls.push(['checkout.create', p]); return { url: 'https://checkout.stripe.com/c/pay/test' }; } } },
  billingPortal: { sessions: { create: async (p) => { calls.push(['portal.create', p]); return { url: 'https://billing.stripe.com/p/session/test' }; } } },
  subscriptions: { retrieve: async (id) => subscriptions.get(id) },
};

let base, db;
before(async () => {
  db = openDb(':memory:');
  const app = createApp({ db, stripe, config: { appUrl: APP_URL, stripePriceId: 'price_test', stripeWebhookSecret: WEBHOOK_SECRET, authRateLimit: 50 }, logger: silent });
  await new Promise((r) => { const srv = app.listen(0, () => { base = `http://127.0.0.1:${srv.address().port}`; r(); }); srv.unref(); });
});

class Client {
  cookie = '';
  async req(method, path, body, headers = {}) {
    const res = await fetch(base + path, {
      method, redirect: 'manual',
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(this.cookie ? { Cookie: this.cookie } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) { const v = set.split(';')[0]; this.cookie = v.endsWith('=') ? '' : v; }
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, text, json };
  }
  get(p) { return this.req('GET', p); }
  post(p, b = {}, h) { return this.req('POST', p, b, h); }
}

let evtN = 0;
async function sendEvent(type, object, created = Math.floor(Date.now() / 1000)) {
  const payload = JSON.stringify({ id: `evt_${++evtN}`, object: 'event', type, created, data: { object } });
  const sig = realStripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
  const res = await fetch(`${base}/api/stripe/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig }, body: payload });
  return { status: res.status, json: await res.json().catch(() => null) };
}
const sub = (id, customer, status, extra = {}) => ({ id, object: 'subscription', customer, status, cancel_at_period_end: false,
  items: { data: [{ current_period_end: 1800000000 }] }, metadata: {}, ...extra });

test('public pages load and the studio is gated', async () => {
  const c = new Client();
  assert.equal((await c.get('/')).status, 200);
  assert.match((await c.get('/')).text, /\$99/);
  assert.equal((await c.get('/signup')).status, 200);
  const app = await c.get('/app');
  assert.equal(app.status, 302);
  assert.equal(app.headers.get('location'), '/login?next=app');
  assert.equal((await c.get('/account')).headers.get('location'), '/login');
  assert.equal((await c.get('/api/me')).status, 401);
  assert.equal((await c.get('/views/app.html')).status, 404, 'the app template is not served statically');
});

test('signup validates input and refuses duplicates', async () => {
  const c = new Client();
  assert.equal((await c.post('/api/signup', { email: 'nope', password: 'longenough' })).status, 400);
  assert.equal((await c.post('/api/signup', { email: 'a@example.com', password: 'short' })).status, 400);
  const ok = await c.post('/api/signup', { email: 'A@Example.com', password: 'correct horse' });
  assert.equal(ok.status, 201);
  assert.equal(ok.json.user.email, 'a@example.com');
  assert.match(ok.headers.get('set-cookie'), /HttpOnly/i);
  assert.match(ok.headers.get('set-cookie'), /SameSite=Lax/i);
  assert.equal((await new Client().post('/api/signup', { email: 'a@example.com', password: 'another one' })).status, 409);
});

test('login, wrong password, logout', async () => {
  const c = new Client();
  await c.post('/api/signup', { email: 'login@example.com', password: 'password123' });
  await c.post('/api/logout');
  assert.equal((await c.get('/api/me')).status, 401, 'logout ends the session');
  assert.equal((await c.post('/api/login', { email: 'login@example.com', password: 'wrong-pass' })).status, 401);
  assert.equal((await c.post('/api/login', { email: 'ghost@example.com', password: 'whatever1' })).status, 401);
  const ok = await c.post('/api/login', { email: 'LOGIN@example.com', password: 'password123' });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.next, '/account', 'unpaid accounts go to the account page');
  assert.equal((await c.get('/api/me')).json.user.active, false);
});

test('CSRF: cross-origin and non-JSON posts are refused', async () => {
  const c = new Client();
  await c.post('/api/signup', { email: 'csrf@example.com', password: 'password123' });
  assert.equal((await c.post('/api/billing/checkout', {}, { Origin: 'https://evil.example' })).status, 403);
  const form = await c.req('POST', '/api/logout', undefined, { 'Content-Type': 'application/x-www-form-urlencoded' });
  assert.equal(form.status, 415);
});

test('full flow: checkout, webhook activation, gated app, cancellation', async () => {
  const c = new Client();
  await c.post('/api/signup', { email: 'buyer@example.com', password: 'password123' });
  const me = (await c.get('/api/me')).json.user;
  assert.equal(me.subscription_status, 'none');

  const co = await c.post('/api/billing/checkout', {});
  assert.equal(co.status, 200);
  assert.equal(co.json.url, 'https://checkout.stripe.com/c/pay/test');
  const params = calls.findLast((x) => x[0] === 'checkout.create')[1];
  assert.equal(params.mode, 'subscription');
  assert.deepEqual(params.line_items, [{ price: 'price_test', quantity: 1 }]);
  const userId = params.client_reference_id;
  const customer = `cus_${userId}`;
  assert.equal(params.customer, customer);
  assert.equal(params.success_url, `${APP_URL}/account?checkout=success`);

  // A second checkout reuses the same Stripe customer.
  await c.post('/api/billing/checkout', {});
  assert.equal(calls.filter((x) => x[0] === 'customers.create' && x[1].metadata.user_id === userId).length, 1);

  // Still locked until Stripe confirms.
  assert.equal((await c.get('/app')).headers.get('location'), '/account');

  // Bad signature is rejected and changes nothing.
  const forged = await fetch(`${base}/api/stripe/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': 't=1,v1=bad' },
    body: JSON.stringify({ id: 'evt_forged', type: 'customer.subscription.created', data: { object: sub('sub_x', customer, 'active') } }) });
  assert.equal(forged.status, 400);
  assert.equal((await c.get('/api/me')).json.user.active, false);

  // Stripe confirms payment.
  subscriptions.set('sub_1', sub('sub_1', customer, 'active'));
  const t0 = Math.floor(Date.now() / 1000);
  assert.equal((await sendEvent('checkout.session.completed', { object: 'checkout.session', mode: 'subscription', customer, subscription: 'sub_1', client_reference_id: userId }, t0)).status, 200);
  const active = (await c.get('/api/me')).json.user;
  assert.equal(active.active, true);
  assert.equal(active.current_period_end, 1800000000);

  const app = await c.get('/app');
  assert.equal(app.status, 200);
  assert.match(app.text, /Method Machine Studio/);
  assert.match(app.text, /"email":"buyer@example.com"/, 'the account is injected into the studio');
  assert.doesNotMatch(app.text, /__MMS_ME__/);
  assert.equal(app.headers.get('cache-control'), 'no-store');

  const portal = await c.post('/api/billing/portal', {});
  assert.equal(portal.json.url, 'https://billing.stripe.com/p/session/test');
  assert.equal((await c.post('/api/billing/checkout', {})).status, 409, 'no double subscription');

  // Payment fails: locked out again.
  await sendEvent('customer.subscription.updated', sub('sub_1', customer, 'past_due'), t0 + 10);
  assert.equal((await c.get('/app')).headers.get('location'), '/account');

  // A stale, older event arriving late does not overwrite newer state.
  await sendEvent('customer.subscription.updated', sub('sub_1', customer, 'active'), t0 + 5);
  assert.equal((await c.get('/api/me')).json.user.subscription_status, 'past_due');

  // Card fixed, then cancelled.
  await sendEvent('customer.subscription.updated', sub('sub_1', customer, 'active'), t0 + 20);
  assert.equal((await c.get('/app')).status, 200);
  await sendEvent('customer.subscription.deleted', sub('sub_1', customer, 'canceled'), t0 + 30);
  const after = (await c.get('/api/me')).json.user;
  assert.equal(after.subscription_status, 'canceled');
  assert.equal((await c.get('/app')).status, 302);
});

test('duplicate webhook deliveries are processed once', async () => {
  const payload = JSON.stringify({ id: 'evt_dupe', object: 'event', type: 'invoice.paid', created: 1, data: { object: {} } });
  const sig = realStripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
  const send = () => fetch(`${base}/api/stripe/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig }, body: payload }).then((r) => r.json());
  assert.equal((await send()).duplicate, undefined);
  assert.equal((await send()).duplicate, true);
});

test('login is rate limited', async () => {
  db2: {
    const db2 = openDb(':memory:');
    const app = createApp({ db: db2, stripe, config: { appUrl: APP_URL, stripePriceId: 'p', stripeWebhookSecret: WEBHOOK_SECRET, authRateLimit: 3 }, logger: silent });
    const srv = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
    const url = `http://127.0.0.1:${srv.address().port}/api/login`;
    const hit = () => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"email":"x@y.z","password":"nopenope"}' }).then((r) => r.status);
    assert.deepEqual([await hit(), await hit(), await hit(), await hit()], [401, 401, 401, 429]);
    srv.close();
  }
});
