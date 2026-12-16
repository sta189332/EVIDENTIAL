import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt } from 'node:crypto';
import { makePaystack } from './paystack.mjs';

const day = 86_400_000;
const reviewLimit = 2;
const trialDuration = 10 * 60_000;
const minimumCharge = 200;
const referralAlphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const adminEmail = 'eautocorrelation@gmail.com';
const checkoutInitializationTimeout = 20 * 60_000;
const failedPaymentStates = new Set(['failed', 'abandoned', 'reversed']);
const releasedJobStates = "'failed','verifier_unavailable','evidence_insufficient'";
const packs = {
  single: { id: 'single', label: 'One-time pack', price_usd_cents: 1000, duration_days: 7, guarantee_days: 0, reward_usd_cents: 100, recurring: false },
  monthly: { id: 'monthly', label: 'Monthly pack', price_usd_cents: 4000, duration_days: 30, guarantee_days: 7, reward_usd_cents: 400, recurring: true }
};

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const timestamp = value => value == null ? null : new Date(value).toISOString();
const identifier = () => randomBytes(16).toString('hex');
export function cleanReferral(value) {
  if (typeof value !== 'string') return null;
  const code = value.trim();
  if (/^[a-z0-9]{6}$/i.test(code)) return code.toUpperCase();
  if (/^[a-z0-9]{16}$/i.test(code)) return code.toLowerCase();
  return null;
}
const transactionRef = value => typeof value === 'string' && /^studio-[a-f0-9]{32}$/.test(value);

export function createBilling(db, {
  baseUrl, key = '', apiUrl, webhookSecret, encryptionKey, allowLive = false, testBypass = false, clock = Date.now
} = {}) {
  const origin = new URL(baseUrl);
  const isLive = key.startsWith('sk_live_');
  const ready = key.startsWith('sk_test_') || isLive && allowLive && origin.protocol === 'https:' && !!encryptionKey;
  const provider = makePaystack({ key: ready ? key : '', baseUrl: apiUrl, webhookSecret });
  const secret = createHash('sha256').update(encryptionKey || ('studio-paystack-renewals:' + key)).digest();
  const mode = isLive ? 'live' : 'test';

  db.exec(`
    CREATE TABLE IF NOT EXISTS billing_profiles (
      user_id TEXT PRIMARY KEY REFERENCES users(id), first_login_ms INTEGER NOT NULL,
      referral_code TEXT NOT NULL UNIQUE, referrer_user_id TEXT REFERENCES users(id), admin_pack TEXT
    );
    CREATE TABLE IF NOT EXISTS billing_referral_aliases (
      code TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES billing_profiles(user_id)
    );
    CREATE TABLE IF NOT EXISTS billing_payments (
      reference TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), pack_id TEXT NOT NULL,
      email TEXT NOT NULL, amount INTEGER NOT NULL, credit INTEGER NOT NULL, first_discount INTEGER NOT NULL,
      referrer_user_id TEXT, mode TEXT NOT NULL, status TEXT NOT NULL, checkout_url TEXT,
      created_ms INTEGER NOT NULL, paid_ms INTEGER, expires_ms INTEGER, provider_id TEXT UNIQUE,
      renews_reference TEXT UNIQUE, refund_state TEXT, refund_requested_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS billing_payments_user ON billing_payments(user_id, status, expires_ms);
    CREATE TABLE IF NOT EXISTS billing_credits (
      user_id TEXT NOT NULL, payment_reference TEXT NOT NULL, entry TEXT NOT NULL, cents INTEGER NOT NULL,
      usable_ms INTEGER NOT NULL, PRIMARY KEY (user_id, payment_reference, entry)
    );
    CREATE TABLE IF NOT EXISTS billing_renewals (
      user_id TEXT PRIMARY KEY REFERENCES users(id), payment_reference TEXT NOT NULL,
      email TEXT NOT NULL, authorization TEXT NOT NULL, due_ms INTEGER NOT NULL, state TEXT NOT NULL,
      mode TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS billing_reviews (
      job_id TEXT PRIMARY KEY REFERENCES jobs(id), user_id TEXT NOT NULL, allowance TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS billing_reviews_allowance ON billing_reviews(user_id, allowance);
  `);

  const sql = (query, ...params) => db.prepare(query).run(...params);
  const get = (query, ...params) => db.prepare(query).get(...params);
  const all = (query, ...params) => db.prepare(query).all(...params);
  function transaction(task) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = task();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function assignFreshReferralCode(save) {
    for (let attempt = 0; attempt < 32; attempt++) {
      const code = Array.from({ length: 6 }, () => referralAlphabet[randomInt(referralAlphabet.length)]).join('');
      const saved = save(code);
      if (saved) return saved;
    }
    throw fail(503, 'REFERRAL_CODE_UNAVAILABLE', 'Could not assign a referral code. Please try again.');
  }

  transaction(() => {
    const legacyProfiles = all('SELECT user_id, referral_code FROM billing_profiles WHERE length(referral_code)=16');
    for (const profile of legacyProfiles) {
      sql('INSERT INTO billing_referral_aliases(code,user_id) VALUES(?,?)', profile.referral_code.toLowerCase(), profile.user_id);
      assignFreshReferralCode(code => sql('UPDATE OR IGNORE billing_profiles SET referral_code=? WHERE user_id=?', code, profile.user_id).changes);
    }
  });

  function referrerFor(inputCode) {
    const code = cleanReferral(inputCode);
    if (!code) return null;
    const owner = code.length === 6
      ? get('SELECT user_id FROM billing_profiles WHERE referral_code=?', code)
      : get('SELECT user_id FROM billing_referral_aliases WHERE code=?', code);
    return owner?.user_id ?? null;
  }

  function ensureProfile(userId, inputCode, registration = false) {
    const profile = get('SELECT * FROM billing_profiles WHERE user_id=?', userId);
    if (profile) return profile;
    const createdAt = get('SELECT created_at FROM users WHERE id=?', userId)?.created_at;
    if (!createdAt) throw fail(401, 'SIGN_IN_REQUIRED', 'Sign in with Google.');
    const referrer = registration ? referrerFor(inputCode) : null;
    return assignFreshReferralCode(code => {
      const inserted = get(`INSERT INTO billing_profiles(user_id,first_login_ms,referral_code,referrer_user_id) VALUES(?,?,?,?)
        ON CONFLICT DO NOTHING RETURNING *`, userId, Date.parse(createdAt) || clock(), code, referrer !== userId ? referrer : null);
      return inserted ?? get('SELECT * FROM billing_profiles WHERE user_id=?', userId);
    });
  }

  const isAdmin = user => user.email?.toLowerCase() === adminEmail || testBypass;
  const payment = reference => get('SELECT * FROM billing_payments WHERE reference=?', reference);
  const activePayment = userId => get(`SELECT * FROM billing_payments
    WHERE user_id=? AND status='paid' AND mode=? AND expires_ms>? ORDER BY paid_ms DESC,rowid DESC LIMIT 1`, userId, mode, clock());
  const firstPurchase = userId => !get('SELECT 1 FROM billing_payments WHERE user_id=? AND paid_ms IS NOT NULL AND mode=?', userId, mode);

  function openCheckout(userId) {
    return get(`SELECT * FROM billing_payments WHERE user_id=? AND mode=? AND status IN ('pending','initializing','charging')
      AND (status<>'initializing' OR created_ms>=?) ORDER BY created_ms DESC,rowid DESC LIMIT 1`,
      userId, mode, clock() - checkoutInitializationTimeout);
  }

  async function recordReferral(user, code) {
    const userId = user.user_id;
    const referrer = referrerFor(code);
    if (!referrer) throw fail(422, 'INVALID_REFERRAL', 'Enter a valid referral code.');
    if (referrer === userId) throw fail(422, 'SELF_REFERRAL', 'Enter the code of the person who referred you.');

    const current = ensureProfile(userId);
    const pending = !current.referrer_user_id && firstPurchase(userId) ? openCheckout(userId) : null;
    let paymentStatus;
    if (ready && pending?.status === 'pending') {
      try { paymentStatus = (await provider.verify(pending.reference)).status; }
      catch { /* Keep blocking attribution until Paystack confirms whether the quote is still open. */ }
    }

    return transaction(() => {
      const profile = ensureProfile(userId);
      if (profile.referrer_user_id === referrer) return { referred_by: ensureProfile(referrer).referral_code };
      if (profile.referrer_user_id) {
        throw fail(409, 'REFERRAL_ALREADY_RECORDED', 'You already recorded a referral. Your first referral is permanent.');
      }
      if (!firstPurchase(userId)) {
        throw fail(409, 'REFERRAL_FIRST_SUBSCRIPTION', 'Record a referral before your first subscription.');
      }
      const checkout = openCheckout(userId);
      if (checkout) {
        const verified = checkout.reference === pending?.reference && checkout.status === 'pending';
        if (verified && paymentStatus === 'success') {
          throw fail(409, 'REFERRAL_FIRST_SUBSCRIPTION', 'Record a referral before your first subscription.');
        }
        if (!verified || !failedPaymentStates.has(paymentStatus)) {
          throw fail(409, 'CHECKOUT_PENDING', 'A checkout is still open. Return here after it expires to record your referral.');
        }
        sql("UPDATE billing_payments SET status='failed' WHERE reference=?", checkout.reference);
      }
      sql('UPDATE billing_profiles SET referrer_user_id=? WHERE user_id=?', referrer, userId);
      return { referred_by: ensureProfile(referrer).referral_code };
    });
  }

  function countReviews(userId, allowance, except = '') {
    return get(`SELECT COUNT(*) AS n FROM billing_reviews b JOIN jobs j ON j.id=b.job_id
      WHERE b.user_id=? AND b.allowance=? AND b.job_id<>?
        AND (j.state NOT IN (${releasedJobStates}) OR j.review_revision>0)`, userId, allowance, except).n;
  }

  function accessFor(user, profile = ensureProfile(user.user_id)) {
    if (isAdmin(user)) {
      const pack = profile.admin_pack || (testBypass ? 'monthly' : null);
      return { kind: 'admin', pack_id: pack, can_start: !!pack, can_export: !!pack, review_limit: null, reviews_remaining: null, expires_at: null };
    }
    const paid = activePayment(user.user_id);
    if (paid) {
      const remaining = Math.max(0, reviewLimit - countReviews(user.user_id, paid.reference));
      return { kind: 'paid', pack_id: paid.pack_id, can_start: remaining > 0, can_export: true, review_limit: reviewLimit,
        reviews_remaining: remaining, expires_at: timestamp(paid.expires_ms), allowance: paid.reference };
    }
    const trialEnd = profile.first_login_ms + trialDuration;
    if (clock() < trialEnd) {
      const remaining = Math.max(0, reviewLimit - countReviews(user.user_id, 'trial'));
      return { kind: 'trial', pack_id: null, can_start: remaining > 0, can_export: false, review_limit: reviewLimit,
        reviews_remaining: remaining, expires_at: timestamp(trialEnd), allowance: 'trial' };
    }
    return { kind: 'none', pack_id: null, can_start: false, can_export: false, expires_at: null, review_limit: reviewLimit, reviews_remaining: 0 };
  }

  function requireWork(user, jobId = '') {
    const access = accessFor(user);
    if (access.kind === 'admin') {
      if (!access.pack_id) throw fail(409, 'SELECT_PACK', 'Choose an admin pack before starting a review.');
      return null;
    }
    if (!access.allowance) throw fail(402, 'SUBSCRIPTION_REQUIRED', 'Choose a pack to start or continue writing a review.');
    if (countReviews(user.user_id, access.allowance, jobId) >= reviewLimit) {
      throw fail(409, 'REVIEW_LIMIT', 'Both review slots are in use. Open one of those reviews or wait for the next subscription period.');
    }
    return access.allowance;
  }

  function assignReview(user, jobId, allowance) {
    if (allowance) sql(`INSERT INTO billing_reviews(job_id,user_id,allowance) VALUES(?,?,?)
      ON CONFLICT(job_id) DO UPDATE SET allowance=excluded.allowance WHERE billing_reviews.user_id=excluded.user_id`, jobId, user.user_id, allowance);
  }

  function selectAdminPack(user, packId) {
    if (!isAdmin(user)) throw fail(403, 'ADMIN_REQUIRED', 'Only Studio administrators can select an admin pack.');
    choosePack(packId);
    ensureProfile(user.user_id);
    sql('UPDATE billing_profiles SET admin_pack=? WHERE user_id=?', packId, user.user_id);
  }

  function choosePack(packId) {
    if (typeof packId !== 'string' || !Object.hasOwn(packs, packId)) throw fail(422, 'INVALID_PACK', 'Choose one of the listed packs.');
    return packs[packId];
  }

  function netCredit(userId, after = clock()) {
    const earned = get(`SELECT COALESCE(SUM(c.cents),0) AS total FROM billing_credits c JOIN billing_payments p
      ON p.reference=c.payment_reference WHERE c.user_id=? AND c.usable_ms<=? AND p.mode=?
        AND (c.entry<>'earn' OR p.refund_state IS NULL OR p.refund_state IN ('processed','failed'))`, userId, after, mode).total;
    const held = get(`SELECT COALESCE(SUM(credit),0) AS total FROM billing_payments
      WHERE user_id=? AND status IN ('initializing','pending','charging') AND mode=?`, userId, mode).total;
    return Math.max(0, earned - held);
  }

  function creditActivity(userId) {
    return get(`SELECT
      COALESCE(SUM(CASE WHEN c.entry='earn' AND p.status='paid'
         AND (c.usable_ms>? OR p.refund_state IN ('requested','sending','submitted')) THEN c.cents ELSE 0 END),0) AS pending_usd_cents,
      COALESCE(SUM(CASE WHEN c.entry IN ('spend','restore') THEN -c.cents ELSE 0 END),0) AS used_usd_cents
      FROM billing_credits c JOIN billing_payments p ON p.reference=c.payment_reference
      WHERE c.user_id=? AND p.mode=?`, clock(), userId, mode);
  }

  function quote(userId, pack, applyFirstReferral) {
    const profile = ensureProfile(userId);
    const referrer = applyFirstReferral && firstPurchase(userId) ? profile.referrer_user_id : null;
    const firstDiscount = referrer ? pack.reward_usd_cents : 0;
    const credit = Math.min(netCredit(userId), pack.price_usd_cents - firstDiscount - minimumCharge);
    return { amount: pack.price_usd_cents - firstDiscount - credit, firstDiscount, credit, referrer };
  }

  function view(user) {
    const profile = ensureProfile(user.user_id);
    const { allowance, ...access } = accessFor(user, profile);
    const renewal = get('SELECT state,due_ms FROM billing_renewals WHERE user_id=? AND mode=?', user.user_id, mode);
    const pass = activePayment(user.user_id);
    const refundEligible = !!pass && pass.pack_id === 'monthly' && clock() < pass.paid_ms + 7 * day && !pass.refund_state;
    const parent = profile.referrer_user_id ? ensureProfile(profile.referrer_user_id) : null;
    return {
      access, admin: isAdmin(user), checkout_available: ready,
      checkout_mode: ready ? mode : null,
      packs: Object.values(packs).map(pack => {
        const current = quote(user.user_id, pack, true);
        return { ...pack, checkout_currency: 'USD', checkout_amount_minor: current.amount, first_purchase_discount: current.firstDiscount, referral_credit_applied: current.credit };
      }),
      referral: {
        code: profile.referral_code,
        referred_by: parent?.referral_code ?? null,
        can_record: !parent && firstPurchase(user.user_id),
        available_usd_cents: netCredit(user.user_id),
        ...creditActivity(user.user_id)
      },
      renewal_state: renewal?.state ?? null, renewal_due_at: timestamp(renewal?.due_ms),
      refund_eligible: refundEligible, refund_requested: !!pass?.refund_state
    };
  }

  function insertPayment(userId, email, pack, pricing, status, renews = null) {
    const reference = 'studio-' + identifier();
    sql(`INSERT INTO billing_payments(reference,user_id,pack_id,email,amount,credit,first_discount,referrer_user_id,mode,status,created_ms,renews_reference)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, reference, userId, pack.id, email, pricing.amount, pricing.credit, pricing.firstDiscount,
      pricing.referrer, mode, status, clock(), renews);
    return payment(reference);
  }

  function requireCheckout() {
    if (!ready) throw fail(503, 'PAYSTACK_UNAVAILABLE', 'Paystack checkout is awaiting configuration.');
  }

  async function checkout(user, packId, referralCode) {
    requireCheckout();
    if (isAdmin(user)) throw fail(409, 'ADMIN_CHECKOUT', 'Select an admin pack without making a payment.');
    const pack = choosePack(packId);
    if (!user.email) throw fail(422, 'MISSING_EMAIL', 'Sign in with a Google account that has a verified email address.');
    const pending = get("SELECT reference FROM billing_payments WHERE user_id=? AND mode=? AND status='pending' ORDER BY created_ms DESC LIMIT 1", user.user_id, mode);
    if (pending) {
      try { await verify(pending.reference, user.user_id); }
      catch { /* Keep the existing checkout while Paystack cannot confirm its status. */ }
    }
    const order = transaction(() => {
      const profile = ensureProfile(user.user_id);
      if (referralCode && (!profile.referrer_user_id || referrerFor(referralCode) !== profile.referrer_user_id)) {
        throw fail(422, 'REFERRAL_NOT_REGISTERED', 'Record the referral in your account before starting checkout.');
      }
      if (activePayment(user.user_id)) throw fail(409, 'PACK_ACTIVE', 'Your current pack is active. Choose a new pack after it expires.');
      const renewal = get(`SELECT 1 FROM billing_renewals WHERE user_id=? AND mode=? AND state='active'`, user.user_id, mode);
      if (renewal) throw fail(409, 'RENEWAL_PENDING', 'Your monthly pack is set to renew. Cancel renewal if you want to switch packs.');
      sql(`UPDATE billing_payments SET status='failed' WHERE user_id=? AND mode=? AND status='initializing' AND created_ms<?`,
        user.user_id, mode, clock() - checkoutInitializationTimeout);
      const existing = openCheckout(user.user_id);
      if (existing) {
        if (existing.pack_id !== pack.id || !existing.checkout_url) throw fail(409, 'CHECKOUT_PENDING', 'A payment is already in progress. Finish or check that payment before starting another.');
        return existing;
      }
      return insertPayment(user.user_id, user.email, pack, quote(user.user_id, pack, true), 'initializing');
    });
    if (order.checkout_url) return { authorization_url: order.checkout_url };
    try {
      const hosted = await provider.initialize({ email: order.email, amount: order.amount, currency: 'USD', reference: order.reference,
        callbackUrl: new URL('/billing/callback', origin).href, metadata: { studio_pack: pack.id },
        channels: pack.recurring ? ['card'] : undefined });
      sql("UPDATE billing_payments SET status='pending',checkout_url=? WHERE reference=? AND status='initializing'", hosted.authorization_url, order.reference);
      return { authorization_url: hosted.authorization_url };
    } catch (error) {
      sql("UPDATE billing_payments SET status='failed' WHERE reference=? AND status='initializing'", order.reference);
      throw fail(502, 'PAYSTACK_CHECKOUT_FAILED', error.message);
    }
  }

  function encrypt(value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', secret, iv);
    const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
  }
  function decrypt(value) {
    const buffer = Buffer.from(value, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', secret, buffer.subarray(0, 12));
    decipher.setAuthTag(buffer.subarray(12, 28));
    return Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString('utf8');
  }

  function addCredit(userId, reference, entry, cents, usable) {
    if (cents) sql('INSERT OR IGNORE INTO billing_credits(user_id,payment_reference,entry,cents,usable_ms) VALUES(?,?,?,?,?)',
      userId, reference, entry, cents, usable);
  }

  function resolveFailed(order) {
    transaction(() => {
      sql("UPDATE billing_payments SET status='failed' WHERE reference=? AND status IN ('pending','charging')", order.reference);
      if (order.renews_reference) sql("UPDATE billing_renewals SET state='failed' WHERE user_id=? AND payment_reference=? AND state='active'",
        order.user_id, order.renews_reference);
    });
  }

  async function verify(reference, userId) {
    if (!transactionRef(reference)) return 'failed';
    let order = payment(reference);
    if (!order || order.mode !== mode || userId && userId !== order.user_id) return 'failed';
    if (order.status === 'paid') return 'success';
    if (order.status === 'refunded') return 'failed';
    requireCheckout();
    const data = await provider.verify(reference);
    if (data.status !== 'success') {
      if (failedPaymentStates.has(data.status)) {
        resolveFailed(order);
        return 'failed';
      }
      return 'pending';
    }
    if (data.domain !== mode || data.currency !== 'USD' || data.amount !== order.amount ||
      data.customer?.email?.toLowerCase() !== order.email.toLowerCase() || !Number.isSafeInteger(data.id)) {
      throw fail(422, 'PAYMENT_MISMATCH', 'The verified payment does not match the checkout quote.');
    }
    return transaction(() => {
      order = payment(reference);
      if (order.status === 'paid') return 'success';
      if (order.status === 'refunded') return 'failed';
      const pack = packs[order.pack_id];
      const paidMs = Date.parse(data.paid_at || data.paidAt) || clock();
      const expires = paidMs + pack.duration_days * day;
      sql("UPDATE billing_payments SET status='paid',paid_ms=?,expires_ms=?,provider_id=? WHERE reference=?",
        paidMs, expires, String(data.id), reference);
      addCredit(order.user_id, reference, 'spend', -order.credit, paidMs);
      if (order.referrer_user_id) addCredit(order.referrer_user_id, reference, 'earn', pack.reward_usd_cents, paidMs + pack.guarantee_days * day);
      if (pack.recurring) {
        const auth = data.authorization;
        const renewal = get('SELECT state,authorization FROM billing_renewals WHERE user_id=?', order.user_id);
        const priorCancelled = order.renews_reference && renewal?.state === 'cancelled';
        const authorization = auth?.reusable && auth.channel === 'card' && typeof auth.authorization_code === 'string'
          ? encrypt(auth.authorization_code) : order.renews_reference ? renewal?.authorization : null;
        if (authorization) sql(`INSERT INTO billing_renewals(user_id,payment_reference,email,authorization,due_ms,state,mode) VALUES(?,?,?,?,?,?,?)
          ON CONFLICT(user_id) DO UPDATE SET payment_reference=excluded.payment_reference,email=excluded.email,
          authorization=excluded.authorization,due_ms=excluded.due_ms,state=excluded.state,mode=excluded.mode`,
        order.user_id, reference, order.email, authorization, expires, priorCancelled ? 'cancelled' : 'active', mode);
      }
      return 'success';
    });
  }

  function cancelRenewal(user) {
    sql("UPDATE billing_renewals SET state='cancelled' WHERE user_id=? AND mode=? AND state='active'", user.user_id, mode);
  }

  let processing = false;
  async function processRenewals() {
    if (!ready || processing) return;
    processing = true;
    try {
      const due = all(`SELECT * FROM billing_renewals WHERE mode=? AND due_ms<=?
        AND (state='active' OR EXISTS(SELECT 1 FROM billing_payments p WHERE p.renews_reference=billing_renewals.payment_reference AND p.status IN ('charging','pending')))
        ORDER BY due_ms LIMIT 20`, mode, clock());
      for (const renewal of due) {
        let hadNewOrder = false;
        const order = transaction(() => {
          const existing = get('SELECT * FROM billing_payments WHERE renews_reference=?', renewal.payment_reference);
          if (existing) return existing;
          const current = get('SELECT * FROM billing_renewals WHERE user_id=? AND state=? AND payment_reference=?', renewal.user_id, 'active', renewal.payment_reference);
          if (!current) return null;
          hadNewOrder = true;
          return insertPayment(renewal.user_id, renewal.email, packs.monthly, quote(renewal.user_id, packs.monthly, false), 'charging', renewal.payment_reference);
        });
        if (!order) continue;
        try {
          if (hadNewOrder) {
            const charge = await provider.chargeAuthorization({ email: order.email, amount: order.amount, currency: 'USD',
              reference: order.reference, authorizationCode: decrypt(renewal.authorization), metadata: { studio_pack: 'monthly' } });
            if (['failed','abandoned','reversed','send_otp','open_url'].includes(charge.status)) {
              resolveFailed(order);
              continue;
            }
            sql("UPDATE billing_payments SET status='pending' WHERE reference=? AND status='charging'", order.reference);
          }
          if (order.status === 'pending' || order.status === 'charging') await verify(order.reference);
        } catch {
          // An uncertain charge is reconciled by its reference. Never send it again.
        }
      }
    } finally {
      processing = false;
    }
  }

  function requestRefund(user) {
    return transaction(() => {
      const order = activePayment(user.user_id);
      if (!order || order.pack_id !== 'monthly' || clock() >= order.paid_ms + 7 * day) {
        throw fail(409, 'REFUND_WINDOW', 'Only monthly payments are eligible during the seven-day guarantee.');
      }
      if (!order.refund_state) sql("UPDATE billing_payments SET refund_state='requested',refund_requested_ms=? WHERE reference=?", clock(), order.reference);
      cancelRenewal(user);
      return { ok: true };
    });
  }

  function refundList(user) {
    if (!isAdmin(user)) throw fail(403, 'ADMIN_REQUIRED', 'Only administrators can review refunds.');
    return all(`SELECT reference,email,amount,refund_state,refund_requested_ms FROM billing_payments
      WHERE mode=? AND refund_state IN ('requested','sending','submitted','failed') ORDER BY refund_requested_ms DESC`, mode);
  }

  function completeRefund(order) {
    transaction(() => {
      const current = payment(order.reference);
      if (!current || current.status !== 'paid') return;
      sql("UPDATE billing_payments SET status='refunded',refund_state='processed' WHERE reference=?", order.reference);
      sql("UPDATE billing_renewals SET state='cancelled' WHERE payment_reference=?", order.reference);
      addCredit(order.user_id, order.reference, 'restore', order.credit, clock());
      if (order.referrer_user_id) {
        const pack = packs[order.pack_id];
        addCredit(order.referrer_user_id, order.reference, 'reverse', -pack.reward_usd_cents, Math.max(clock(), order.paid_ms + pack.guarantee_days * day));
      }
    });
  }

  async function approveRefund(user, reference) {
    requireCheckout();
    if (!isAdmin(user)) throw fail(403, 'ADMIN_REQUIRED', 'Only administrators can authorise refunds.');
    const order = transaction(() => {
      const current = transactionRef(reference) ? payment(reference) : null;
      if (!current || current.mode !== mode || current.status !== 'paid' || !['requested','failed'].includes(current.refund_state)) {
        throw fail(409, 'REFUND_NOT_REQUESTED', 'No pending refund request matches that payment.');
      }
      sql("UPDATE billing_payments SET refund_state='sending' WHERE reference=?", reference);
      return current;
    });
    try {
      const refund = await provider.refund(order.reference);
      if (refund.status === 'processed') completeRefund(order);
      else sql("UPDATE billing_payments SET refund_state='submitted' WHERE reference=? AND refund_state='sending'", reference);
      return { ok: true };
    } catch {
      throw fail(502, 'REFUND_UNCONFIRMED', 'The refund status is unclear. Check the Paystack dashboard before attempting another refund.');
    }
  }

  async function webhook(raw, headers) {
    requireCheckout();
    if (!provider.authenticateWebhook(raw, headers)) throw fail(401, 'INVALID_WEBHOOK', 'Invalid Paystack signature.');
    let event;
    try { event = JSON.parse(raw.toString()); }
    catch { throw fail(400, 'INVALID_JSON', 'Invalid webhook payload.'); }
    if (event.event === 'charge.success' && transactionRef(event.data?.reference) && payment(event.data.reference)?.mode === mode) {
      await verify(event.data.reference);
    } else if (event.event === 'refund.processed' || event.event === 'refund.failed') {
      const transactionData = event.data?.transaction;
      const ref = transactionData?.reference ?? event.data?.transaction_reference;
      const providerId = transactionData?.id ?? transactionData;
      const order = transactionRef(ref) ? payment(ref) : providerId != null
        ? get('SELECT * FROM billing_payments WHERE provider_id=? AND mode=?', String(providerId), mode) : null;
      if (order?.mode === mode && (!event.data.domain || event.data.domain === mode) &&
        Number(event.data.amount) === order.amount && event.data.currency === 'USD') {
        if (event.event === 'refund.processed') completeRefund(order);
        else sql("UPDATE billing_payments SET refund_state='failed' WHERE reference=? AND refund_state IN ('sending','submitted')", order.reference);
      }
    }
    return { ok: true };
  }

  return { ensureProfile, recordReferral, view, accessFor, requireWork, assignReview, selectAdminPack, transaction, checkout, verify,
    webhook, processRenewals, cancelRenewal, requestRefund, refundList, approveRefund };
}
