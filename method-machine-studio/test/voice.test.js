import { test } from 'node:test';
import assert from 'node:assert/strict';
import Stripe from 'stripe';
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { openaiRealtime, voiceMeter, sessionConfig, VOICE_INSTRUCTIONS } from '../src/voice.js';

const silent = { info() {}, warn() {}, error() {} };
const real = new Stripe('sk_test_dummy');
const SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n';
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0); // 2026-12-20 12:00 UTC

/** Fake OpenAI: hands out call ids and records hangups. */
function fakeRealtime() {
  let n = 0;
  const f = { created: [], hungUp: [], fail: false,
    async createCall(o) { if (f.fail) throw new Error('upstream down'); f.created.push(o); return { sdp: 'v=0\r\nanswer', callId: `rtc_${++n}` }; },
    async hangup(id) { f.hungUp.push(id); } };
  return f;
}

async function boot(configExtra = {}, { db = openDb(':memory:'), realtime = fakeRealtime(), clock = { t: T0 } } = {}) {
  const config = { appUrl: 'http://localhost', stripePriceId: 'p', stripeWebhookSecret: 'whsec_v', authRateLimit: 100,
    openaiApiKey: 'sk-openai-test', realtimeModel: 'gpt-realtime', realtimeVoice: 'marin', voiceSessionsPerHour: 50,
    voiceMinutesPerMonth: 10, now: () => clock.t, ...configExtra };
  const app = createApp({ db, stripe: { webhooks: real.webhooks }, config, logger: silent, realtime });
  const srv = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  srv.unref();
  return { app, db, realtime, clock, base: `http://127.0.0.1:${srv.address().port}` };
}
async function user(env, email, active = true) {
  const r = await fetch(`${env.base}/api/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'password123' }) });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  if (active) env.db.setSubscription(env.db.userByEmail(email).id, { id: 'sub_' + email, status: 'active', periodEnd: 1900000000 }, 1);
  return cookie;
}
const post = (env, cookie, path, body = {}) => fetch(env.base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) })
  .then(async (r) => ({ status: r.status, json: await r.json() }));
const call = (env, cookie) => post(env, cookie, '/api/voice/call', { sdp: SDP });
const beat = (env, cookie, callId) => post(env, cookie, '/api/voice/heartbeat', { callId });
const tick = (env, sec) => { env.clock.t += sec * 1000; };

test('voice calls need login, an active subscription, a key and a real offer', async () => {
  const env = await boot();
  assert.equal((await call(env, '')).status, 401);
  const unpaid = await user(env, 'unpaid@example.com', false);
  assert.equal((await call(env, unpaid)).status, 402);
  const c = await user(env, 'v@example.com');
  assert.equal((await post(env, c, '/api/voice/call', { sdp: 'hello' })).status, 400);
  const ok = await call(env, c);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.callId, 'rtc_1');
  assert.equal(ok.json.sdp, 'v=0\r\nanswer');
  assert.equal(ok.json.heartbeat_seconds, 20);
  assert.equal(ok.json.usage.cap_seconds, 600);
  assert.equal(env.realtime.created[0].sdp, SDP);
  assert.equal(env.realtime.created[0].session.model, 'gpt-realtime');
  assert.equal(env.realtime.created[0].session.audio.input.turn_detection, null);
  assert.equal(JSON.stringify(ok.json).includes('sk-openai-test'), false, 'the real key never reaches the browser');

  const off = await boot({ openaiApiKey: '' });
  const oc = await user(off, 'off@example.com');
  assert.equal((await call(off, oc)).status, 503);
  const page = await fetch(`${off.base}/app`, { headers: { Cookie: oc } }).then((r) => r.text());
  assert.match(page, /"voice_enabled":false/);
  assert.match(page, /"cap_seconds":600/);
});

test('connected time is charged and shown in /api/me', async () => {
  const env = await boot();
  const c = await user(env, 'm@example.com');
  const { json: { callId } } = await call(env, c);
  tick(env, 20); let h = await beat(env, c, callId);
  assert.equal(h.json.ok, true);
  assert.equal(h.json.usage.used_seconds, 20);
  tick(env, 25); h = await beat(env, c, callId);
  assert.equal(h.json.usage.used_seconds, 45);
  tick(env, 5);
  const end = await post(env, c, '/api/voice/end', { callId });
  assert.equal(end.json.usage.used_seconds, 50);
  assert.equal(end.json.usage.open_calls, 0);
  assert.deepEqual(env.realtime.hungUp, [callId]);
  assert.equal(env.db.raw.prepare('SELECT end_reason FROM voice_calls WHERE id = ?').get(callId).end_reason, 'user');
  tick(env, 600); // time after hanging up costs nothing
  const me = await fetch(`${env.base}/api/me`, { headers: { Cookie: c } }).then((r) => r.json());
  assert.equal(me.user.voice.used_seconds, 50);
  assert.equal(me.user.voice.remaining_seconds, 550);
  assert.equal(me.user.voice.resets_at, Date.UTC(2027, 0, 1));
  assert.equal((await beat(env, c, callId)).json.reason, 'unknown', 'an ended call cannot be revived');
});

test('the monthly cap blocks new calls and hangs up a running one', async () => {
  const env = await boot({ voiceMinutesPerMonth: 1 });
  const c = await user(env, 'cap@example.com');
  const { json: { callId } } = await call(env, c);
  tick(env, 20); assert.equal((await beat(env, c, callId)).json.ok, true);
  tick(env, 20); assert.equal((await beat(env, c, callId)).json.ok, true);
  tick(env, 20);
  const h = await beat(env, c, callId);
  assert.equal(h.json.ended, true);
  assert.equal(h.json.reason, 'cap');
  assert.match(h.json.message, /all 1 voice minutes.*2027-01-01/);
  assert.ok(env.realtime.hungUp.includes(callId));
  const again = await call(env, c);
  assert.equal(again.status, 402);
  assert.equal(again.json.code, 'voice_cap');
  assert.equal(again.json.usage.remaining_seconds, 0);
  assert.equal(env.realtime.created.length, 1, 'no OpenAI call is opened past the cap');
});

test('the sweeper hangs up calls that hit the cap between check-ins', async () => {
  const env = await boot({ voiceMinutesPerMonth: 1 });
  const c = await user(env, 'sweep@example.com');
  const { json: { callId } } = await call(env, c);
  tick(env, 20); await beat(env, c, callId);
  tick(env, 20); await beat(env, c, callId);
  tick(env, 15); await env.app.locals.voiceSweep();
  assert.deepEqual(env.realtime.hungUp, []);
  tick(env, 6); await env.app.locals.voiceSweep();
  assert.deepEqual(env.realtime.hungUp, [callId]);
  assert.equal(env.db.raw.prepare('SELECT end_reason FROM voice_calls WHERE id = ?').get(callId).end_reason, 'cap');
});

test('a call that stops checking in is hung up and charged only to its last check-in', async () => {
  const env = await boot();
  const c = await user(env, 'gone@example.com');
  const { json: { callId } } = await call(env, c);
  tick(env, 20); await beat(env, c, callId);
  tick(env, 40); await env.app.locals.voiceSweep();
  assert.deepEqual(env.realtime.hungUp, [], 'not stale yet');
  tick(env, 25); await env.app.locals.voiceSweep();
  assert.deepEqual(env.realtime.hungUp, [callId]);
  const row = env.db.raw.prepare('SELECT seconds, end_reason FROM voice_calls WHERE id = ?').get(callId);
  assert.deepEqual({ ...row }, { seconds: 20, end_reason: 'stale' });
});

test('one call per account: a new call replaces the old one', async () => {
  const env = await boot();
  const c = await user(env, 'two@example.com');
  const a = (await call(env, c)).json.callId;
  tick(env, 10);
  const b = await call(env, c);
  assert.equal(b.status, 200);
  assert.deepEqual(env.realtime.hungUp, [a]);
  assert.equal(b.json.usage.open_calls, 1);
  assert.equal(b.json.usage.used_seconds, 10);
  const other = await user(env, 'other@example.com');
  assert.equal((await beat(env, other, b.json.callId)).json.reason, 'unknown', "someone else's call can't be touched");
  await post(env, other, '/api/voice/end', { callId: b.json.callId });
  assert.equal(env.realtime.hungUp.length, 1);
});

test('usage resets at the start of each month (UTC)', async () => {
  const env = await boot({ voiceMinutesPerMonth: 1 });
  env.clock.t = Date.UTC(2026, 11, 31, 23, 0, 0);
  const c = await user(env, 'reset@example.com');
  const { json: { callId } } = await call(env, c);
  tick(env, 20); await beat(env, c, callId); tick(env, 20); await beat(env, c, callId); tick(env, 20); await beat(env, c, callId);
  assert.equal((await call(env, c)).status, 402);
  env.clock.t = Date.UTC(2027, 0, 1, 0, 0, 1);
  const r = await call(env, c);
  assert.equal(r.status, 200);
  assert.equal(r.json.usage.used_seconds, 0);
  assert.equal(r.json.usage.resets_at, Date.UTC(2027, 1, 1));
});

test('rate limit, OpenAI failures and restart cleanup', async () => {
  const env = await boot({ voiceSessionsPerHour: 2 });
  const c = await user(env, 'rl@example.com');
  assert.deepEqual([(await call(env, c)).status, (await call(env, c)).status, (await call(env, c)).status], [200, 200, 429]);

  const bad = await boot();
  bad.realtime.fail = true;
  const bc = await user(bad, 'e@example.com');
  const r = await call(bad, bc);
  assert.equal(r.status, 502);
  assert.doesNotMatch(r.json.error, /upstream/);
  assert.equal(r.json.error.includes('sk-'), false);

  // A server restart closes calls left open, charged to their last check-in.
  const db = openDb(':memory:');
  const first = await boot({}, { db });
  const fc = await user(first, 'restart@example.com');
  const { json: { callId } } = await call(first, fc);
  tick(first, 20); await beat(first, fc, callId);
  const rt = fakeRealtime();
  await boot({}, { db, realtime: rt, clock: { t: first.clock.t + 300e3 } });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(rt.hungUp, [callId]);
  assert.deepEqual({ ...db.raw.prepare('SELECT seconds, end_reason FROM voice_calls WHERE id = ?').get(callId) }, { seconds: 20, end_reason: 'restart' });
});

test('openaiRealtime posts the offer as multipart and reads the call id', async () => {
  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url, init });
    if (url.endsWith('/hangup')) return new Response(null, { status: 404 });
    return new Response('v=0\r\nanswer', { status: 201, headers: { Location: '/v1/realtime/calls/rtc_abc123' } });
  };
  const rt = openaiRealtime({ apiKey: 'sk-x' }, fakeFetch);
  const session = sessionConfig({ model: 'gpt-realtime', voice: 'marin' });
  const out = await rt.createCall({ sdp: SDP, session });
  assert.deepEqual(out, { sdp: 'v=0\r\nanswer', callId: 'rtc_abc123' });
  assert.equal(seen[0].url, 'https://api.openai.com/v1/realtime/calls');
  assert.equal(seen[0].init.headers.Authorization, 'Bearer sk-x');
  assert.equal(seen[0].init.body.get('sdp'), SDP);
  const s = JSON.parse(seen[0].init.body.get('session'));
  assert.equal(s.type, 'realtime');
  assert.equal(s.instructions, VOICE_INSTRUCTIONS);
  await rt.hangup('rtc_abc123'); // 404 is fine: the call is already over
  assert.equal(seen[1].url, 'https://api.openai.com/v1/realtime/calls/rtc_abc123/hangup');

  const err = openaiRealtime({ apiKey: 'sk-x' }, async () => new Response(JSON.stringify({ error: { message: 'bad sdp' } }), { status: 400 }));
  await assert.rejects(err.createCall({ sdp: SDP, session }), /bad sdp/);
});

test('voiceMeter counts a live call only up to a minute past its last check-in', () => {
  const db = openDb(':memory:');
  const clock = { t: T0 };
  const m = voiceMeter({ db, capSeconds: 600, now: () => clock.t });
  const u = db.createUser('meter@example.com', 'x');
  m.start('c1', u.id);
  clock.t += 300e3;
  assert.equal(m.usage(u.id).used_seconds, 60);
  assert.equal(m.due()[0].reason, 'stale');
});
