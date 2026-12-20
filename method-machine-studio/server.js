import Stripe from 'stripe';
import { openDb } from './src/db.js';
import { createApp } from './src/app.js';

const env = process.env;
const missing = ['APP_URL', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PRICE_ID'].filter((k) => !env[k]);
if (missing.length) {
  console.error(`Missing environment variables: ${missing.join(', ')}. Copy .env.example to .env and fill it in.`);
  process.exit(1);
}

const config = {
  appUrl: env.APP_URL.replace(/\/+$/, ''),
  stripePriceId: env.STRIPE_PRICE_ID,
  stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET,
  trustProxy: env.TRUST_PROXY !== 'false',
  openaiApiKey: env.OPENAI_API_KEY || '',
  realtimeModel: env.OPENAI_REALTIME_MODEL || 'gpt-realtime',
  realtimeVoice: env.OPENAI_REALTIME_VOICE || 'marin',
  voiceSessionsPerHour: Number(env.VOICE_SESSIONS_PER_HOUR) || 20,
  voiceMinutesPerMonth: env.VOICE_MINUTES_PER_MONTH !== undefined && env.VOICE_MINUTES_PER_MONTH !== '' ? Number(env.VOICE_MINUTES_PER_MONTH) : 120,
};

const db = openDb(env.DATABASE_PATH || './data/mms.db');
const stripe = new Stripe(env.STRIPE_SECRET_KEY);
const app = createApp({ db, stripe, config });

setInterval(() => db.purgeSessions(Date.now()), 6 * 3600e3).unref();
setInterval(() => app.locals.voiceSweep().catch((e) => console.error('[voice] sweep failed:', e.message)), 5000).unref();

const port = Number(env.PORT) || 3000;
app.listen(port, () => console.log(`Method Machine Studio listening on :${port} (${config.appUrl})`));
