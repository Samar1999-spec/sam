import express from 'express';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import {
  SESSION_COOKIE, SESSION_DAYS, DUMMY_HASH, hashPassword, verifyPassword, hashToken, newToken,
  parseCookies, validateCredentials, rateLimiter,
} from './auth.js';
import { isActive, handleStripeEvent } from './billing.js';
import { openaiRealtime, voiceMeter, sessionConfig, HEARTBEAT_SECONDS } from './voice.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = join(ROOT, 'public');

/**
 * Builds the HTTP app. Everything external is passed in so tests can run without network access.
 * @param {{db: ReturnType<import('./db.js').openDb>, stripe: import('stripe').Stripe, config: object, logger?: Console}} deps
 */
export function createApp({ db, stripe, config, logger = console, realtime }) {
  realtime = realtime || openaiRealtime({ apiKey: config.openaiApiKey });
  const meter = voiceMeter({ db, capSeconds: Math.round((config.voiceMinutesPerMonth ?? 120) * 60), now: config.now });
  const app = express();
  const appTemplate = readFileSync(join(ROOT, 'views', 'app.html'), 'utf8');
  const appOrigin = new URL(config.appUrl).origin;
  const secureCookie = config.appUrl.startsWith('https://');

  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);

  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    });
    if (secureCookie) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });

  /* ---------- Stripe webhook: needs the raw body, so it comes before express.json ---------- */
  app.post('/api/stripe/webhook', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, req.get('stripe-signature') || '', config.stripeWebhookSecret);
    } catch (err) {
      logger.warn(`[webhook] rejected: ${err.message}`);
      return res.status(400).send('Invalid signature');
    }
    if (!db.recordEvent(event.id, event.type)) return res.json({ received: true, duplicate: true });
    try {
      const result = await handleStripeEvent(event, { db, stripe });
      logger.info(`[webhook] ${event.type} ${event.id}: ${result}`);
      res.json({ received: true });
    } catch (err) {
      // Forget the event so Stripe's retry is processed instead of skipped as a duplicate.
      db.raw.prepare('DELETE FROM stripe_events WHERE id = ?').run(event.id);
      logger.error(`[webhook] ${event.type} ${event.id} failed: ${err.message}`);
      res.status(500).send('Webhook handler failed');
    }
  });

  app.use(express.json({ limit: '64kb' }));

  /* ---------- sessions ---------- */
  app.use((req, res, next) => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    req.user = token ? db.sessionUser(hashToken(token), Date.now()) || null : null;
    req.sessionToken = req.user ? token : null;
    next();
  });

  function startSession(res, userId) {
    const token = newToken();
    const maxAge = SESSION_DAYS * 864e5;
    db.createSession(hashToken(token), userId, Date.now() + maxAge);
    res.cookie(SESSION_COOKIE, token, { httpOnly: true, secure: secureCookie, sameSite: 'lax', maxAge, path: '/' });
  }
  function endSession(req, res) {
    if (req.sessionToken) db.deleteSession(hashToken(req.sessionToken));
    res.clearCookie(SESSION_COOKIE, { httpOnly: true, secure: secureCookie, sameSite: 'lax', path: '/' });
  }

  /* CSRF: state-changing API calls must be JSON from our own origin. Cross-site forms cannot send JSON
     without a CORS preflight, which this server never approves; the Origin check covers the rest. */
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const origin = req.get('origin');
    if (origin && origin !== appOrigin) return res.status(403).json({ error: 'Cross-origin request refused.' });
    if (!req.is('application/json')) return res.status(415).json({ error: 'Send JSON.' });
    next();
  });

  const requireUser = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Log in first.' }));
  const publicUser = (u) => ({
    email: u.email,
    subscription_status: u.subscription_status,
    active: isActive(u),
    current_period_end: u.current_period_end,
    cancel_at_period_end: !!u.cancel_at_period_end,
    has_billing: !!u.stripe_customer_id,
    voice_enabled: !!config.openaiApiKey,
    voice: meter.usage(u.id),
  });

  /* ---------- accounts ---------- */
  const authLimit = rateLimiter({ windowMs: 15 * 60e3, max: config.authRateLimit ?? 10 });

  app.post('/api/signup', authLimit, async (req, res) => {
    const v = validateCredentials(req.body);
    if (v.error) return res.status(400).json({ error: v.error });
    if (db.userByEmail(v.email)) return res.status(409).json({ error: 'An account with that email already exists. Log in instead.' });
    let user;
    try { user = db.createUser(v.email, await hashPassword(v.password)); }
    catch (e) { return res.status(409).json({ error: 'An account with that email already exists. Log in instead.' }); }
    startSession(res, user.id);
    res.status(201).json({ user: publicUser(user), next: '/account' });
  });

  app.post('/api/login', authLimit, async (req, res) => {
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    const password = String(req.body?.password ?? '');
    const user = email ? db.userByEmail(email) : null;
    const ok = await verifyPassword(password, user ? user.password_hash : DUMMY_HASH);
    if (!user || !ok) return res.status(401).json({ error: 'Email or password is incorrect.' });
    startSession(res, user.id);
    res.json({ user: publicUser(user), next: isActive(user) ? '/app' : '/account' });
  });

  app.post('/api/logout', (req, res) => { endSession(req, res); res.json({ ok: true }); });

  app.get('/api/me', requireUser, (req, res) => { res.set('Cache-Control', 'no-store'); res.json({ user: publicUser(req.user) }); });

  /* ---------- billing ---------- */
  app.post('/api/billing/checkout', requireUser, async (req, res) => {
    const user = req.user;
    if (isActive(user)) return res.status(409).json({ error: 'Your subscription is already active.', url: '/app' });
    try {
      let customer = user.stripe_customer_id;
      if (!customer) {
        const c = await stripe.customers.create({ email: user.email, metadata: { user_id: String(user.id) } },
          { idempotencyKey: `customer-${user.id}` });
        customer = c.id;
        db.setCustomer(user.id, customer);
      }
      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        customer,
        client_reference_id: String(user.id),
        line_items: [{ price: config.stripePriceId, quantity: 1 }],
        subscription_data: { metadata: { user_id: String(user.id) } },
        allow_promotion_codes: true,
        success_url: `${config.appUrl}/account?checkout=success`,
        cancel_url: `${config.appUrl}/account?checkout=cancelled`,
      });
      res.json({ url: session.url });
    } catch (err) {
      logger.error(`[checkout] user ${user.id}: ${err.message}`);
      res.status(502).json({ error: 'Could not start checkout. Try again in a moment.' });
    }
  });

  app.post('/api/billing/portal', requireUser, async (req, res) => {
    if (!req.user.stripe_customer_id) return res.status(400).json({ error: 'No billing account yet. Subscribe first.' });
    try {
      const s = await stripe.billingPortal.sessions.create({ customer: req.user.stripe_customer_id, return_url: `${config.appUrl}/account` });
      res.json({ url: s.url });
    } catch (err) {
      logger.error(`[portal] user ${req.user.id}: ${err.message}`);
      res.status(502).json({ error: 'Could not open billing. Try again in a moment.' });
    }
  });

  /* ---------- voice agent ---------- */
  const voiceHits = new Map(); // userId -> timestamps of calls started in the last hour
  const voiceLimit = config.voiceSessionsPerHour ?? 20;
  const capMessage = (u) => `You've used all ${Math.round(u.cap_seconds / 60)} voice minutes for this month. They reset on ${new Date(u.resets_at).toISOString().slice(0, 10)}.`;

  async function hangup(callId, reason) {
    const c = meter.end(callId, reason);
    try { await realtime.hangup(callId); } catch (err) { logger.warn(`[voice] hangup ${callId}: ${err.message}`); }
    if (c) logger.info(`[voice] call ${callId} ended (${reason}), ${c.seconds}s charged to user ${c.user_id}`);
  }
  /** Hangs up calls that stopped checking in or ran out of minutes. Runs on a timer in server.js. */
  async function sweep() { for (const { call, reason } of meter.due()) await hangup(call.id, reason); }
  app.locals.voiceSweep = sweep;
  // Calls still open from before a restart can't be tracked any more: close them at their last check-in.
  for (const c of meter.allOpen()) hangup(c.id, 'restart');

  app.post('/api/voice/call', requireUser, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const user = req.user;
    if (!isActive(user)) return res.status(402).json({ error: 'An active subscription is needed for the voice agent.' });
    if (!config.openaiApiKey) return res.status(503).json({ error: 'The voice agent is not set up on this server yet.' });
    const sdp = String(req.body?.sdp || '');
    if (!sdp.startsWith('v=') || sdp.length > 60000) return res.status(400).json({ error: 'Invalid voice connection offer.' });
    // One call at a time per account.
    for (const c of meter.openCalls(user.id)) await hangup(c.id, 'replaced');
    const usage = meter.usage(user.id);
    if (usage.remaining_seconds <= 0) return res.status(402).json({ error: capMessage(usage), code: 'voice_cap', usage });
    const now = Date.now();
    const recent = (voiceHits.get(user.id) || []).filter((t) => t > now - 3600e3);
    if (recent.length >= voiceLimit) return res.status(429).json({ error: 'Too many voice connections this hour. Try again later.' });
    recent.push(now); voiceHits.set(user.id, recent);
    try {
      const call = await realtime.createCall({ sdp, session: sessionConfig({ model: config.realtimeModel, voice: config.realtimeVoice }) });
      meter.start(call.callId, user.id);
      logger.info(`[voice] call ${call.callId} started for user ${user.id}, ${usage.remaining_seconds}s left`);
      res.json({ sdp: call.sdp, callId: call.callId, heartbeat_seconds: HEARTBEAT_SECONDS, usage: meter.usage(user.id) });
    } catch (err) {
      logger.error(`[voice] user ${user.id}: ${err.message}`);
      res.status(502).json({ error: 'Could not start the voice agent. Try again in a moment.' });
    }
  });

  app.post('/api/voice/heartbeat', requireUser, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const callId = String(req.body?.callId || '');
    const call = meter.touch(callId, req.user.id);
    if (!call) return res.json({ ended: true, reason: 'unknown', usage: meter.usage(req.user.id) });
    if (!isActive(req.user)) { await hangup(callId, 'inactive'); return res.json({ ended: true, reason: 'inactive', usage: meter.usage(req.user.id) }); }
    const usage = meter.usage(req.user.id);
    if (usage.remaining_seconds <= 0) { await hangup(callId, 'cap'); return res.json({ ended: true, reason: 'cap', message: capMessage(usage), usage: meter.usage(req.user.id) }); }
    res.json({ ok: true, usage });
  });

  app.post('/api/voice/end', requireUser, async (req, res) => {
    const callId = String(req.body?.callId || '');
    const call = meter.get(callId);
    if (call && call.user_id === req.user.id && !call.ended_at) await hangup(callId, 'user');
    res.json({ ok: true, usage: meter.usage(req.user.id) });
  });

  /* ---------- pages ---------- */
  const page = (name) => (req, res) => res.sendFile(join(PUBLIC, name));
  app.get('/', page('index.html'));
  app.get('/signup', (req, res, next) => (req.user ? res.redirect('/account') : next()), page('signup.html'));
  app.get('/login', (req, res, next) => (req.user ? res.redirect(isActive(req.user) ? '/app' : '/account') : next()), page('login.html'));
  app.get('/account', (req, res, next) => (req.user ? next() : res.redirect('/login')), (req, res) => {
    res.set('Cache-Control', 'no-store'); res.sendFile(join(PUBLIC, 'account.html'));
  });

  /* The studio itself: only for signed-in accounts with an active subscription. */
  app.get('/app', (req, res) => {
    if (!req.user) return res.redirect('/login?next=app');
    if (!isActive(req.user)) return res.redirect('/account');
    const me = JSON.stringify(publicUser(req.user)).replace(/</g, '\\u003c');
    res.set('Cache-Control', 'no-store');
    res.type('html').send(appTemplate.replace('/*__MMS_ME__*/null', me));
  });

  app.get('/healthz', (req, res) => res.json({ ok: true }));
  app.use(express.static(PUBLIC, { index: false, extensions: [] }));
  app.use((req, res) => res.status(404).sendFile(join(PUBLIC, '404.html')));
  app.use((err, req, res, next) => {
    logger.error(`[error] ${req.method} ${req.path}: ${err.message}`);
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    res.status(500).json({ error: 'Something went wrong.' });
  });

  return app;
}
