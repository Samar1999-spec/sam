import { test } from 'node:test';
import assert from 'node:assert/strict';
import Stripe from 'stripe';
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { createRealtimeSession, VOICE_INSTRUCTIONS } from '../src/voice.js';

const silent = { info() {}, warn() {}, error() {} };
const SECRET = 'whsec_voice';
const real = new Stripe('sk_test_dummy');

async function boot(configExtra = {}, voice) {
  const db = openDb(':memory:');
  const stripe = { webhooks: real.webhooks };
  const config = { appUrl: 'http://localhost', stripePriceId: 'p', stripeWebhookSecret: SECRET, authRateLimit: 100,
    openaiApiKey: 'sk-openai-test', realtimeModel: 'gpt-realtime', realtimeVoice: 'marin', voiceSessionsPerHour: 3, ...configExtra };
  const app = createApp({ db, stripe, config, logger: silent, voice });
  const srv = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  srv.unref();
  return { db, base: `http://127.0.0.1:${srv.address().port}` };
}
async function signup(base, email) {
  const r = await fetch(`${base}/api/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'password123' }) });
  return r.headers.get('set-cookie').split(';')[0];
}
async function activate(db, email) {
  const u = db.userByEmail(email);
  db.setSubscription(u.id, { id: 'sub_v', status: 'active', periodEnd: 1800000000 }, 1);
}
const post = (base, cookie, path = '/api/voice/session') => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: '{}' })
  .then(async (r) => ({ status: r.status, json: await r.json() }));

test('voice session requires login and an active subscription', async () => {
  const calls = [];
  const { db, base } = await boot({}, { createSession: async (o) => { calls.push(o); return { clientSecret: 'ek_test', expiresAt: 123, model: o.model }; } });
  assert.equal((await post(base, '')).status, 401);
  const cookie = await signup(base, 'v@example.com');
  assert.equal((await post(base, cookie)).status, 402);
  await activate(db, 'v@example.com');
  const ok = await post(base, cookie);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.clientSecret, 'ek_test');
  assert.deepEqual(calls[0], { apiKey: 'sk-openai-test', model: 'gpt-realtime', voice: 'marin' });
  assert.equal(JSON.stringify(ok.json).includes('sk-openai-test'), false, 'the real key never reaches the browser');
});

test('voice sessions are rate limited per account', async () => {
  const { db, base } = await boot({}, { createSession: async () => ({ clientSecret: 'ek', model: 'm' }) });
  const cookie = await signup(base, 'r@example.com'); await activate(db, 'r@example.com');
  const s = [];
  for (let i = 0; i < 4; i++) s.push((await post(base, cookie)).status);
  assert.deepEqual(s, [200, 200, 200, 429]);
});

test('voice is off without an OpenAI key, and the page knows', async () => {
  const { db, base } = await boot({ openaiApiKey: '' });
  const cookie = await signup(base, 'off@example.com'); await activate(db, 'off@example.com');
  assert.equal((await post(base, cookie)).status, 503);
  const page = await fetch(`${base}/app`, { headers: { Cookie: cookie } }).then((r) => r.text());
  assert.match(page, /"voice_enabled":false/);
  assert.match(page, /id="voiceBtn"|mountVoice/);
});

test('OpenAI failures become a clean 502', async () => {
  const { db, base } = await boot({}, { createSession: async () => { throw new Error('upstream down'); } });
  const cookie = await signup(base, 'e@example.com'); await activate(db, 'e@example.com');
  const r = await post(base, cookie);
  assert.equal(r.status, 502);
  assert.doesNotMatch(r.json.error, /upstream/);
});

test('createRealtimeSession sends the right request and reads the secret', async () => {
  let seen;
  const fakeFetch = async (url, init) => { seen = { url, init }; return new Response(JSON.stringify({ value: 'ek_abc', expires_at: 999 }), { status: 200 }); };
  const out = await createRealtimeSession({ apiKey: 'sk-x', model: 'gpt-realtime', voice: 'marin' }, fakeFetch);
  assert.equal(seen.url, 'https://api.openai.com/v1/realtime/client_secrets');
  assert.equal(seen.init.headers.Authorization, 'Bearer sk-x');
  const body = JSON.parse(seen.init.body);
  assert.equal(body.session.type, 'realtime');
  assert.equal(body.session.model, 'gpt-realtime');
  assert.equal(body.session.audio.input.turn_detection, null, 'push-to-talk: no automatic turn detection');
  assert.equal(body.session.audio.output.voice, 'marin');
  assert.equal(body.session.instructions, VOICE_INSTRUCTIONS);
  assert.deepEqual(out, { clientSecret: 'ek_abc', expiresAt: 999, model: 'gpt-realtime' });
  const bad = async () => new Response(JSON.stringify({ error: { message: 'Invalid model' } }), { status: 400 });
  await assert.rejects(createRealtimeSession({ apiKey: 'k', model: 'nope', voice: 'v' }, bad), /Invalid model/);
});
