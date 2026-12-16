import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { cleanReferral, createBilling } from '../billing.mjs';

const start = Date.parse('2026-11-21T10:00:00Z');
const day = 86_400_000;
const testKey = 'sk_test_studio_fixture';
const authorizationCode = 'AUTH_studio_fixture';
const apiBase = 'http://127.0.0.1:65534';
const studioUrl = 'http://localhost:3000';
const findPack = (account, id) => account.packs.find(pack => pack.id === id);

function fixture(t, prepareDb = () => {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
    CREATE TABLE jobs(id TEXT PRIMARY KEY, state TEXT NOT NULL, review_revision INTEGER NOT NULL DEFAULT 0);`);
  prepareDb(db);

  let now = start;
  let providerId = 0;
  const orders = new Map();
  const requests = [];

  function record(order, data = {}) {
    orders.set(order.reference, {
      id: ++providerId,
      reference: order.reference,
      customer: { email: order.email },
      status: 'pending',
      amount: Number(order.amount),
      currency: order.currency,
      domain: 'test',
      ...data,
    });
  }

  const jsonResponse = data => Response.json({ status: true, data });
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url.origin, apiBase);
    assert.equal(request.headers.authorization, `Bearer ${testKey}`);
    const input = request.body ? JSON.parse(request.body) : null;
    requests.push({ path: url.pathname, method: request.method, input });
    if (url.pathname === '/transaction/initialize') {
      record(input);
      return jsonResponse({ reference: input.reference, authorization_url: `https://checkout.paystack.com/${input.reference}` });
    }
    if (url.pathname.startsWith('/transaction/verify/')) {
      return jsonResponse(orders.get(url.pathname.split('/').at(-1)));
    }
    if (url.pathname === '/transaction/charge_authorization') {
      assert.equal(input.authorization_code, authorizationCode);
      record(input, { status: 'success', paid_at: new Date(now).toISOString() });
      return jsonResponse({ status: 'success', reference: input.reference });
    }
    if (url.pathname === '/refund') {
      assert.ok(orders.has(input.transaction));
      return jsonResponse({ status: 'pending' });
    }
    assert.fail(`Unexpected mock Paystack path: ${url.pathname}`);
  });

  const billing = createBilling(db, {
    baseUrl: studioUrl, key: testKey, apiUrl: apiBase, encryptionKey: 'fixture only', clock: () => now,
  });

  function user(id, email = `${id}@example.test`, referrerCode = null, createdAt = now) {
    db.prepare('INSERT INTO users VALUES(?,?)').run(id, new Date(createdAt).toISOString());
    const account = { user_id: id, email };
    billing.ensureProfile(id, referrerCode, true);
    return account;
  }

  function startReview(account, id) {
    billing.transaction(() => {
      const allowance = billing.requireWork(account);
      db.prepare("INSERT INTO jobs(id,state) VALUES(?,'created')").run(id);
      billing.assignReview(account, id, allowance);
    });
  }

  async function openCheckout(account, pack, code = null) {
    const { authorization_url } = await billing.checkout(account, pack, code);
    return new URL(authorization_url).pathname.slice(1);
  }

  function markPaid(reference, data = {}) {
    Object.assign(orders.get(reference), { status: 'success', paid_at: new Date(now).toISOString(), ...data });
  }

  function webhook(event, data, signingKey = testKey) {
    const raw = Buffer.from(JSON.stringify({ event, data }));
    const signature = createHmac('sha512', signingKey).update(raw).digest('hex');
    return billing.webhook(raw, { 'x-paystack-signature': signature });
  }

  const advance = milliseconds => { now += milliseconds; };
  return { db, billing, user, startReview, openCheckout, markPaid, webhook, advance, orders, requests };
}

test('ten-minute trial never grants downloads and reserves only two review slots', t => {
  const { billing, user, startReview, advance, db } = fixture(t);
  const fresh = user('new');
  const returning = user('returning', 'returning@example.test', null, start - day);
  const firstView = billing.view(fresh);
  assert.equal(firstView.access.expires_at, new Date(start + 600_000).toISOString());
  assert.equal(firstView.access.reviews_remaining, 2);
  assert.equal(firstView.access.can_export, false);
  assert.match(firstView.referral.code, /^[A-Z0-9]{6}$/);
  assert.equal(billing.view(returning).access.kind, 'none');

  startReview(fresh, 'trial1');
  startReview(fresh, 'trial2');
  assert.throws(() => startReview(fresh, 'trial3'), { code: 'REVIEW_LIMIT' });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id='trial3'").get().n, 0);
  assert.equal(billing.requireWork(fresh, 'trial1'), 'trial');
  db.prepare("UPDATE jobs SET state='failed' WHERE id='trial2'").run();
  assert.equal(billing.view(fresh).access.reviews_remaining, 1);
  startReview(fresh, 'replacement');

  advance(599_999);
  assert.equal(billing.view(fresh).access.kind, 'trial');
  advance(1);
  assert.equal(billing.view(fresh).access.kind, 'none');
  assert.equal(billing.view(fresh).access.can_export, false);
  assert.throws(() => billing.requireWork(fresh, 'trial1'), { code: 'SUBSCRIPTION_REQUIRED' });
  assert.equal(billing.ensureProfile(fresh.user_id).referral_code, firstView.referral.code);
});

test('existing referral links still work after referral codes shorten', async t => {
  const oldCode = '0123456789abcdef';
  const { db, billing, user, openCheckout } = fixture(t, database => {
    database.exec(`CREATE TABLE billing_profiles (
      user_id TEXT PRIMARY KEY REFERENCES users(id), first_login_ms INTEGER NOT NULL,
      referral_code TEXT NOT NULL UNIQUE, referrer_user_id TEXT REFERENCES users(id), admin_pack TEXT
    )`);
    const addUser = database.prepare('INSERT INTO users VALUES(?,?)');
    const addProfile = database.prepare('INSERT INTO billing_profiles VALUES(?,?,?,?,?)');
    const timestamp = new Date(start - day).toISOString();
    addUser.run('legacy-referrer', timestamp);
    addProfile.run('legacy-referrer', start - day, oldCode, null, 'monthly');
    addUser.run('legacy-invitee', timestamp);
    addProfile.run('legacy-invitee', start - day, 'fedcba9876543210', 'legacy-referrer', null);
  });
  const referrer = { user_id: 'legacy-referrer', email: 'legacy@example.test' };
  const existingInvitee = { user_id: 'legacy-invitee', email: 'existing@example.test' };
  const shortCode = billing.view(referrer).referral.code;
  assert.match(shortCode, /^[A-Z0-9]{6}$/);
  assert.notEqual(billing.view(existingInvitee).referral.code, shortCode);
  assert.equal(billing.view(existingInvitee).referral.referred_by, shortCode);
  assert.equal(billing.ensureProfile(referrer.user_id).first_login_ms, start - day);
  assert.equal(billing.ensureProfile(referrer.user_id).admin_pack, 'monthly');

  const legacyInvitee = user('legacy-link', 'legacy-link@example.test', oldCode.toUpperCase());
  const newInvitee = user('new-link', 'new-link@example.test', shortCode.toLowerCase());
  const manualInvitee = user('legacy-manual');
  assert.equal(billing.view(legacyInvitee).referral.referred_by, shortCode);
  assert.equal(billing.view(newInvitee).referral.referred_by, shortCode);
  assert.deepEqual(await billing.recordReferral(manualInvitee, oldCode.toUpperCase()), { referred_by: shortCode });
  assert.equal(findPack(billing.view(legacyInvitee), 'single').checkout_amount_minor, 900);
  assert.ok(await openCheckout(legacyInvitee, 'single', oldCode));

  const restarted = createBilling(db, { baseUrl: studioUrl });
  assert.equal(restarted.view(referrer).referral.code, shortCode);
  assert.equal(cleanReferral(' Ab1xY2 '), 'AB1XY2');
  assert.equal(cleanReferral('ABC1234'), null);
});

test('administrator can select either pack without a payment or time limit', async t => {
  const { billing, user, startReview, advance, requests } = fixture(t);
  const admin = user('owner', 'EAUTOCORRELATION@gmail.com');
  const regular = user('regular');
  assert.equal(billing.view(admin).access.kind, 'admin');
  assert.throws(() => billing.requireWork(admin), { code: 'SELECT_PACK' });
  assert.throws(() => billing.selectAdminPack(regular, 'single'), { code: 'ADMIN_REQUIRED' });
  assert.throws(() => billing.selectAdminPack(admin, 'other'), { code: 'INVALID_PACK' });
  billing.selectAdminPack(admin, 'single');
  advance(100 * day);
  for (let number = 1; number <= 3; number++) startReview(admin, `admin-${number}`);
  const single = billing.view(admin).access;
  assert.equal(single.pack_id, 'single');
  assert.equal(single.expires_at, null);
  assert.equal(single.can_export, true);
  billing.selectAdminPack(admin, 'monthly');
  assert.equal(billing.view(admin).access.pack_id, 'monthly');
  await assert.rejects(billing.checkout(admin, 'monthly'), { code: 'ADMIN_CHECKOUT' });
  assert.equal(requests.length, 0);
});

test('first referral checkout quotes the correct USD amount and fulfils only the verified payment', async t => {
  const { billing, user, openCheckout, markPaid, webhook, orders, requests, db, startReview } = fixture(t);
  const referrer = user('referrer');
  const code = billing.view(referrer).referral.code;
  const invitee = user('invitee', 'invitee@example.test', ` ${code.toLowerCase()} `);
  const later = user('later');
  assert.equal(billing.view(invitee).referral.referred_by, code);
  assert.equal(billing.ensureProfile(later.user_id, code, true).referrer_user_id, null);
  assert.equal(findPack(billing.view(invitee), 'single').checkout_amount_minor, 900);
  assert.equal(findPack(billing.view(invitee), 'monthly').checkout_amount_minor, 3600);
  assert.equal(findPack(billing.view(later), 'single').checkout_amount_minor, 1000);
  await assert.rejects(openCheckout(later, 'single', code), { code: 'REFERRAL_NOT_REGISTERED' });

  const reference = await openCheckout(invitee, 'single', code);
  assert.equal(await openCheckout(invitee, 'single', code), reference);
  assert.deepEqual(requests.map(request => request.path), ['/transaction/initialize', `/transaction/verify/${reference}`]);
  const initial = requests[0].input;
  assert.equal(initial.currency, 'USD');
  assert.equal(initial.amount, 900);
  assert.equal(initial.callback_url, `${studioUrl}/billing/callback`);
  assert.equal(initial.channels, undefined);
  assert.equal(await billing.verify(reference, referrer.user_id), 'failed');
  assert.equal(await billing.verify(reference, invitee.user_id), 'pending');
  assert.equal(billing.view(invitee).access.can_export, false);

  markPaid(reference, { amount: 1 });
  await assert.rejects(billing.verify(reference, invitee.user_id), { code: 'PAYMENT_MISMATCH' });
  assert.equal(billing.view(invitee).access.can_export, false);
  markPaid(reference, { amount: 900 });
  await assert.rejects(webhook('charge.success', { reference }, 'invalid signature key'), { code: 'INVALID_WEBHOOK' });
  assert.equal(await billing.verify(reference, invitee.user_id), 'success');
  await webhook('charge.success', { reference });
  await webhook('charge.success', { reference });
  assert.equal(billing.view(referrer).referral.available_usd_cents, 100);
  assert.equal(billing.view(invitee).access.can_export, true);
  assert.equal(billing.view(invitee).access.reviews_remaining, 2);
  assert.equal(billing.view(invitee).access.expires_at, new Date(start + 7 * day).toISOString());
  assert.equal(findPack(billing.view(invitee), 'monthly').first_purchase_discount, 0);
  assert.equal(findPack(billing.view(referrer), 'single').checkout_amount_minor, 900);
  assert.throws(() => billing.requestRefund(invitee), { code: 'REFUND_WINDOW' });
  startReview(invitee, 'paid1');
  startReview(invitee, 'paid2');
  assert.throws(() => startReview(invitee, 'paid3'), { code: 'REVIEW_LIMIT' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM billing_credits WHERE payment_reference=?').get(reference).n, 1);
  assert.equal(orders.get(reference).amount, 900);
});

test('recording a referral only saves attribution until the first qualifying payment', async t => {
  const { billing, user, openCheckout, markPaid, orders, requests, advance, db } = fixture(t);
  const referrer = user('manual-referrer');
  const invitee = user('manual-invitee');
  const other = user('other-referrer');
  const code = billing.view(referrer).referral.code;
  const otherCode = billing.view(other).referral.code;
  const before = billing.view(invitee);
  const unknown = ['AAAAA0', 'AAAAA1', 'AAAAA2', 'AAAAA3'].find(candidate =>
    ![code, otherCode, before.referral.code].includes(candidate));
  assert.equal(before.referral.can_record, true);
  await assert.rejects(billing.recordReferral(invitee, 'bad!'), { code: 'INVALID_REFERRAL' });
  await assert.rejects(billing.recordReferral(invitee, unknown), { code: 'INVALID_REFERRAL' });
  await assert.rejects(billing.recordReferral(invitee, before.referral.code), { code: 'SELF_REFERRAL' });
  assert.equal(billing.view(invitee).referral.referred_by, null);

  assert.deepEqual(await billing.recordReferral(invitee, ` ${code.toLowerCase()} `), { referred_by: code });
  assert.deepEqual(await billing.recordReferral(invitee, code), { referred_by: code });
  await assert.rejects(billing.recordReferral(invitee, otherCode), { code: 'REFERRAL_ALREADY_RECORDED' });
  const after = billing.view(invitee);
  assert.deepEqual(after.access, before.access);
  assert.equal(after.referral.referred_by, code);
  assert.equal(after.referral.can_record, false);
  assert.equal(requests.length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM billing_payments').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM billing_credits').get().n, 0);

  const firstPurchase = await openCheckout(invitee, 'monthly');
  assert.equal(orders.get(firstPurchase).amount, 3600);
  assert.equal(await billing.verify(firstPurchase, invitee.user_id), 'pending');
  assert.equal(billing.view(invitee).access.can_export, false);
  assert.equal(billing.view(referrer).referral.pending_usd_cents, 0);

  markPaid(firstPurchase);
  assert.equal(await billing.verify(firstPurchase, invitee.user_id), 'success');
  assert.equal(billing.view(invitee).access.can_export, true);
  assert.equal(billing.view(referrer).referral.pending_usd_cents, 400);
  assert.equal(billing.view(referrer).referral.available_usd_cents, 0);
  advance(7 * day);
  assert.equal(billing.view(referrer).referral.pending_usd_cents, 0);
  assert.equal(billing.view(referrer).referral.available_usd_cents, 400);

  const referrerPurchase = await openCheckout(referrer, 'single');
  assert.equal(orders.get(referrerPurchase).amount, 600);
  assert.equal(billing.view(referrer).referral.used_usd_cents, 0);
  markPaid(referrerPurchase);
  assert.equal(await billing.verify(referrerPurchase, referrer.user_id), 'success');
  assert.equal(billing.view(referrer).referral.used_usd_cents, 400);
  assert.equal(billing.view(referrer).referral.available_usd_cents, 0);
});

test('manual referral waits for an open checkout and is locked by a previous payment', async t => {
  const { billing, user, openCheckout, markPaid, orders, advance } = fixture(t);
  const referrer = user('referrer');
  const code = billing.view(referrer).referral.code;
  const buyer = user('buyer');
  const open = await openCheckout(buyer, 'single');
  assert.equal(orders.get(open).amount, 1000);
  await assert.rejects(billing.recordReferral(buyer, code), { code: 'CHECKOUT_PENDING' });
  advance(21 * 60_000);
  await assert.rejects(billing.recordReferral(buyer, code), { code: 'CHECKOUT_PENDING' });
  assert.equal(billing.view(buyer).referral.referred_by, null);

  orders.get(open).status = 'abandoned';
  assert.deepEqual(await billing.recordReferral(buyer, code), { referred_by: code });
  const replacement = await openCheckout(buyer, 'single');
  assert.notEqual(replacement, open);
  assert.equal(orders.get(replacement).amount, 900);

  const previousCustomer = user('previous-customer');
  const paid = await openCheckout(previousCustomer, 'single');
  markPaid(paid);
  await assert.rejects(billing.recordReferral(previousCustomer, code), { code: 'REFERRAL_FIRST_SUBSCRIPTION' });
  assert.equal(billing.view(previousCustomer).access.can_export, false);
  assert.equal(await billing.verify(paid, previousCustomer.user_id), 'success');
  advance(7 * day);
  assert.equal(billing.view(previousCustomer).access.kind, 'none');
  assert.equal(billing.view(previousCustomer).referral.can_record, false);
  await assert.rejects(billing.recordReferral(previousCustomer, code), { code: 'REFERRAL_FIRST_SUBSCRIPTION' });
  assert.equal(billing.view(previousCustomer).referral.referred_by, null);
});

test('users can switch packs after Paystack confirms that a checkout was abandoned', async t => {
  const { billing, user, openCheckout, orders, requests, db } = fixture(t);
  const account = user('buyer');
  const reference = await openCheckout(account, 'single');
  await assert.rejects(openCheckout(account, 'monthly'), { code: 'CHECKOUT_PENDING' });

  orders.get(reference).status = 'abandoned';
  const monthlyReference = await openCheckout(account, 'monthly');
  assert.notEqual(monthlyReference, reference);
  assert.equal(db.prepare('SELECT status FROM billing_payments WHERE reference=?').get(reference).status, 'failed');
  assert.equal(await billing.verify(monthlyReference, account.user_id), 'pending');
  assert.equal(billing.view(account).access.can_export, false);

  const initializations = requests.filter(request => request.path === '/transaction/initialize').map(request => request.input);
  assert.deepEqual(initializations.map(input => input.reference), [reference, monthlyReference]);
  assert.equal(initializations[1].currency, 'USD');
  assert.equal(initializations[1].amount, 4000);
  assert.deepEqual(initializations[1].channels, ['card']);
});

test('monthly guarantee requests require administrator approval and signed refunds revoke access once', async t => {
  const { billing, user, openCheckout, markPaid, webhook, orders, requests, advance, db } = fixture(t);
  const referrer = user('referrer');
  const invitee = user('monthly', 'monthly@example.test', billing.view(referrer).referral.code);
  const secondReferrer = user('second-referrer');
  const expired = user('expired', 'expired@example.test', billing.view(secondReferrer).referral.code);
  const admin = user('owner', 'eautocorrelation@gmail.com');
  const reference = await openCheckout(invitee, 'monthly');
  const initial = requests[0].input;
  assert.equal(initial.currency, 'USD');
  assert.equal(initial.amount, 3600);
  assert.deepEqual(initial.channels, ['card']);
  markPaid(reference, { authorization: { reusable: true, channel: 'card', authorization_code: authorizationCode } });
  await webhook('charge.success', { reference });
  const full = await openCheckout(expired, 'monthly');
  markPaid(full);
  await billing.verify(full, expired.user_id);

  assert.equal(orders.get(reference).amount, 3600);
  assert.equal(billing.view(invitee).access.expires_at, new Date(start + 30 * day).toISOString());
  assert.equal(billing.view(invitee).renewal_state, 'active');
  assert.equal(billing.view(invitee).refund_eligible, true);
  assert.equal(billing.view(referrer).referral.available_usd_cents, 0);
  assert.deepEqual(billing.requestRefund(invitee), { ok: true });
  assert.equal(billing.view(invitee).renewal_state, 'cancelled');
  assert.equal(billing.view(invitee).refund_eligible, false);
  await assert.rejects(billing.approveRefund(invitee, reference), { code: 'ADMIN_REQUIRED' });
  assert.equal(billing.refundList(admin)[0].reference, reference);
  assert.deepEqual(await billing.approveRefund(admin, reference), { ok: true });
  await assert.rejects(billing.approveRefund(admin, reference), { code: 'REFUND_NOT_REQUESTED' });

  const refund = { transaction: { reference, id: orders.get(reference).id }, currency: 'USD', amount: 3600 };
  await webhook('refund.processed', { ...refund, amount: 3599 });
  assert.equal(billing.view(invitee).access.can_export, true);
  advance(7 * day);
  assert.equal(billing.view(referrer).referral.available_usd_cents, 0);
  assert.equal(billing.view(secondReferrer).referral.available_usd_cents, 400);
  assert.throws(() => billing.requestRefund(expired), { code: 'REFUND_WINDOW' });
  await webhook('refund.processed', refund);
  await webhook('refund.processed', refund);
  assert.equal(billing.view(invitee).access.can_export, false);
  assert.equal(billing.view(referrer).referral.available_usd_cents, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM billing_credits WHERE entry='reverse'").get().n, 1);
});

test('monthly renewal charges once at expiry and opens a new two-review allowance', async t => {
  const { billing, user, openCheckout, markPaid, startReview, advance, requests, db } = fixture(t);
  const subscriber = user('subscriber');
  const reference = await openCheckout(subscriber, 'monthly');
  markPaid(reference, { authorization: { reusable: true, channel: 'card', authorization_code: authorizationCode } });
  await billing.verify(reference, subscriber.user_id);
  startReview(subscriber, 'initial1');
  startReview(subscriber, 'initial2');
  assert.equal(billing.view(subscriber).access.reviews_remaining, 0);
  assert.notEqual(db.prepare('SELECT authorization FROM billing_renewals WHERE user_id=?').get(subscriber.user_id).authorization, authorizationCode);

  const charges = () => requests.filter(request => request.path === '/transaction/charge_authorization');
  advance(30 * day - 1);
  await billing.processRenewals();
  assert.equal(charges().length, 0);
  advance(1);
  await Promise.all([billing.processRenewals(), billing.processRenewals()]);
  assert.equal(charges().length, 1);
  assert.equal(charges()[0].input.amount, '4000');
  assert.equal(charges()[0].input.currency, 'USD');
  assert.equal(billing.view(subscriber).access.reviews_remaining, 2);
  assert.equal(billing.view(subscriber).access.expires_at, new Date(start + 60 * day).toISOString());
  assert.equal(billing.view(subscriber).renewal_state, 'active');
  billing.cancelRenewal(subscriber);
  advance(30 * day);
  await billing.processRenewals();
  assert.equal(charges().length, 1);
  assert.equal(billing.view(subscriber).access.kind, 'none');
});
