/** Statuses that unlock the studio. Everything else (incomplete, past_due, canceled, unpaid, paused, none) does not. */
export const ACTIVE_STATUSES = new Set(['active', 'trialing']);
export const isActive = (user) => !!user && ACTIVE_STATUSES.has(user.subscription_status);

/** Normalizes a Stripe Subscription object. Newer API versions moved current_period_end onto the items. */
export function subscriptionSnapshot(sub) {
  const periodEnd = sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end ?? null;
  return { id: sub.id, status: sub.status, periodEnd, cancelAtPeriodEnd: !!sub.cancel_at_period_end };
}

/** Finds the account a Stripe object belongs to: by customer id first, then by the user id we put in metadata. */
function findUser(db, obj) {
  const customer = typeof obj.customer === 'string' ? obj.customer : obj.customer?.id;
  let user = customer ? db.userByCustomer(customer) : null;
  const metaId = Number(obj.metadata?.user_id || obj.client_reference_id);
  if (!user && metaId) {
    user = db.userById(metaId);
    if (user && customer && !user.stripe_customer_id) db.setCustomer(user.id, customer);
  }
  return user;
}

/**
 * Applies one verified Stripe event to the database. Returns a short description for logs.
 * Safe to call twice with the same event (dedupe happens in the caller) and tolerant of out-of-order delivery.
 */
export async function handleStripeEvent(event, { db, stripe }) {
  const obj = event.data.object;
  switch (event.type) {
    case 'checkout.session.completed': {
      if (obj.mode !== 'subscription' || !obj.subscription) return 'ignored: not a subscription checkout';
      const user = findUser(db, obj);
      if (!user) return 'ignored: no matching account';
      const subId = typeof obj.subscription === 'string' ? obj.subscription : obj.subscription.id;
      const sub = await stripe.subscriptions.retrieve(subId);
      db.setSubscription(user.id, subscriptionSnapshot(sub), event.created);
      return `user ${user.id}: ${sub.status}`;
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
    case 'customer.subscription.paused':
    case 'customer.subscription.resumed': {
      const user = findUser(db, obj);
      if (!user) return 'ignored: no matching account';
      const snap = subscriptionSnapshot(obj);
      if (event.type === 'customer.subscription.deleted') snap.status = 'canceled';
      db.setSubscription(user.id, snap, event.created);
      return `user ${user.id}: ${snap.status}`;
    }
    default:
      return `ignored: ${event.type}`;
  }
}
