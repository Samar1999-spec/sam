# Method Machine Studio

Accounts, a $99/month Stripe subscription, and the studio app behind it. Only signed-in accounts with an active subscription can open `/app`.

## How it works

| Page | Who sees it |
|---|---|
| `/` | Everyone. Landing page and the $99/month plan. |
| `/signup`, `/login` | Everyone. Email and password accounts. |
| `/account` | Signed-in users. Subscribe, see billing status, manage billing. |
| `/app` | Signed-in users **with an active subscription**. Everyone else is redirected. |

Payment flow:

1. User creates an account.
2. **Start subscription** sends them to Stripe Checkout ($99/month). Card details are entered on Stripe, never on this server.
3. Stripe calls `POST /api/stripe/webhook`. The server verifies the signature and marks the account active.
4. `/app` opens. Failed payments (`past_due`, `unpaid`) and cancellations lock it again automatically.
5. **Manage billing** opens Stripe's customer portal for card changes, invoices and cancelling.

Stack: Node 22, Express, Stripe, built-in SQLite (`node:sqlite`). Passwords are hashed with scrypt. Sessions are random tokens stored hashed, in `HttpOnly`, `SameSite=Lax` cookies (`Secure` on https). Login and signup are rate limited. State-changing API calls must be same-origin JSON.

## 1. Set up Stripe (test mode first)

1. Create an account at stripe.com and stay in **Test mode**.
2. **Product catalog → Add product**: name "Method Machine Studio – Studio plan", price **$99.00**, **Recurring, Monthly**. Copy the price ID (`price_...`).
3. **Developers → API keys**: copy the secret key (`sk_test_...`).
4. **Settings → Billing → Customer portal**: turn on cancelling and updating payment methods, then save.

## 2. Run it on your computer

```bash
npm install
```

```bash
cp .env.example .env
```

Fill in `STRIPE_SECRET_KEY` and `STRIPE_PRICE_ID` in `.env`. For webhooks on your computer, install the [Stripe CLI](https://stripe.com/docs/stripe-cli) and run:

```bash
stripe listen --forward-to localhost:3000/api/stripe/webhook
```

Copy the `whsec_...` it prints into `STRIPE_WEBHOOK_SECRET`, then:

```bash
npm start
```

Open http://localhost:3000, sign up, and pay with Stripe's test card `4242 4242 4242 4242` (any future date, any CVC).

## 3. Deploy

Any host that runs Node 22 or Docker and has a persistent disk works (Render, Railway, Fly.io, a VPS). On Render, for example:

1. Push this folder to a GitHub repository.
2. Render → **New Web Service** → pick the repo. Build command `npm ci`, start command `npm start`.
3. Add a **Disk** mounted at `/data`, and set `DATABASE_PATH=/data/mms.db`.
4. Set `APP_URL` to your site's https URL, plus `STRIPE_SECRET_KEY` and `STRIPE_PRICE_ID`.
5. In Stripe, **Developers → Webhooks → Add endpoint**: `https://YOUR-DOMAIN/api/stripe/webhook`, with events
   `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`,
   `customer.subscription.deleted`, `customer.subscription.paused`, `customer.subscription.resumed`.
   Copy its signing secret into `STRIPE_WEBHOOK_SECRET` and redeploy.

Going live: repeat steps 1 and 5 in Stripe's **Live mode** and swap in the live keys, price ID and webhook secret.

## Voice agent

A push-to-talk voice operator runs the whole studio. Hold the mic button in the bottom-right corner of `/app` (or hold the space bar), talk, and release.

- **Voice:** OpenAI Realtime over WebRTC, straight from the browser. The server only hands out a 10-minute client secret (`POST /api/voice/session`) to signed-in accounts with an active subscription, so `OPENAI_API_KEY` never reaches the browser. Limited to `VOICE_SESSIONS_PER_HOUR` per account.
- **Tools (20):** status, schedule, budget, scene and consent lookups; navigate; run and stop agents; approve and reject proposals; move scenes; set contingency and day rates; commit or discard drafts; request a digital replica; load and break down a package; send a breakdown for approval.
- **Full control:** approvals and commits happen as soon as you ask. The same rules as the buttons still apply: no replica without valid consent, no approvals while a draft is open, a reason is required to reject. Revoking consent and entering consent records are not available by voice. Every voice action is in the decision log as "You (voice)".
- **Talking over it:** pressing while it speaks cuts it off and starts a new turn.

Setup: set `OPENAI_API_KEY` (and optionally `OPENAI_REALTIME_MODEL`, default `gpt-realtime`, and `OPENAI_REALTIME_VOICE`, default `marin`). Without a key the mic shows "Voice off". The microphone needs https (or localhost).

## Tests

```bash
npm test
```

Covers the voice session endpoint, signup and login, session and CSRF protection, rate limiting, checkout, webhook signature checks, activation, failed payments, out-of-order and duplicate webhooks, and cancellation. No network access needed.

## Not included yet

- Password reset and email verification (needs an email provider such as Postmark or Resend).
- Saving each customer's own projects. The studio still runs on the built-in sample project in the browser.
- Backups of the database file.
