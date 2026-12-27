const express = require('express');
const cors = require('cors');
const Stripe = require('stripe');
require('dotenv').config();

// Email service
const emailService = require('./src/lib/email');

const app = express();
const port = process.env.PORT || 3000;

// Initialize Stripe (fetch-based HTTP client: Node's https module can hang on
// broken-IPv6 hosts, surfacing as StripeConnectionError)
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
  apiVersion: '2023-10-16',
  httpClient: Stripe.createFetchHttpClient(),
});

// Initialize Firebase Admin (subscription state sync to Firestore + request auth)
const admin = require('firebase-admin');
let firestoreDb = null;
try {
  const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT
    ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
    : require('./serviceAccountKey.json');
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  firestoreDb = admin.firestore();
  console.log('Firebase Admin initialized - subscription sync enabled');
} catch (err) {
  console.warn('Firebase Admin not initialized - subscription sync disabled:', err.message);
}

const OWNER_EMAILS = ['vielestoreonline@gmail.com'];

// Verify the caller's Firebase ID token (sent by the frontend as Authorization: Bearer ...)
async function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token || !firestoreDb) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  try {
    req.user = await admin.auth().verifyIdToken(token);
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function requireOwner(req, res, next) {
  if (!OWNER_EMAILS.includes(req.user?.email)) {
    return res.status(403).json({ error: 'Owner access required' });
  }
  next();
}

// Stripe subscription price IDs per seller tier (set in Railway env)
const TIER_PRICES = {
  premiere: process.env.STRIPE_PRICE_PREMIERE,
  pro: process.env.STRIPE_PRICE_PRO,
  'pro-plus': process.env.STRIPE_PRICE_PRO_PLUS,
};

function mapSubscriptionStatus(status) {
  if (status === 'active' || status === 'trialing') return 'active';
  if (status === 'past_due' || status === 'unpaid') return 'past_due';
  if (status === 'canceled' || status === 'incomplete_expired') return 'cancelled';
  return 'pending';
}

// Mirror a Stripe subscription's state into the Firestore user doc
async function syncSubscriptionToUser(subscription) {
  if (!firestoreDb) return;
  const snap = await firestoreDb.collection('users')
    .where('stripeSubscriptionId', '==', subscription.id)
    .limit(1)
    .get();
  if (snap.empty) return;
  const priceMetaTier = subscription.items?.data?.[0]?.price?.metadata?.tier;
  await snap.docs[0].ref.set({
    subscriptionStatus: mapSubscriptionStatus(subscription.status),
    ...(priceMetaTier ? { tier: priceMetaTier } : {}),
    currentPeriodEnd: subscription.current_period_end
      ? new Date(subscription.current_period_end * 1000).toISOString()
      : null,
    trialEnd: subscription.trial_end
      ? new Date(subscription.trial_end * 1000).toISOString()
      : null,
  }, { merge: true });
  console.log(`Synced subscription ${subscription.id} (${subscription.status}) -> user ${snap.docs[0].id}`);

  // Keep the storefront verified tick in sync (Pro+ only)
  try {
    const userData = snap.docs[0].data();
    if (userData.brandId) {
      const effectiveTier = priceMetaTier || userData.tier;
      await firestoreDb.collection('brands').doc(userData.brandId).set({
        isVerified: mapSubscriptionStatus(subscription.status) === 'active' && effectiveTier === 'pro-plus',
      }, { merge: true });
    }
  } catch (e) {
    console.error('Brand verification sync failed:', e.message);
  }
}

// CORS - allow requests from your Vercel frontend
const allowedOrigins = [
  'http://localhost:5173',           // Local dev
  'http://localhost:3000',           // Local dev alt
  'capacitor://localhost',           // iOS app
  'http://localhost',                // Capacitor native
  'https://www.viele.store',         // Production custom domain
  'https://viele.store',             // Apex domain
  'https://viele-store.vercel.app',  // Production Vercel
  'https://viele-store-f40hheqny-vielestoreonline-8278s-projects.vercel.app',
];

app.use(cors({
  origin: function(origin, callback) {
    // Allow same-origin/server-to-server (no Origin header) and known app origins only
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      console.log('Blocked origin:', origin);
      callback(null, false);
    }
  },
  credentials: true,
}));

// Basic security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Lightweight in-memory sliding-window rate limiter (single Railway instance)
function rateLimit({ windowMs, max, keyPrefix }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (now - entry.start > windowMs) hits.delete(key);
    }
  }, windowMs).unref();

  return (req, res, next) => {
    const key = `${keyPrefix}:${req.user?.uid || req.ip}`;
    const now = Date.now();
    let entry = hits.get(key);
    if (!entry || now - entry.start > windowMs) {
      entry = { start: now, count: 0 };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      res.setHeader('Retry-After', Math.ceil((entry.start + windowMs - now) / 1000));
      return res.status(429).json({ error: 'Too many requests — please try again shortly' });
    }
    next();
  };
}

const newsletterLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 5, keyPrefix: 'newsletter' });
const emailLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, keyPrefix: 'email' });
const checkoutLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, keyPrefix: 'checkout' });

// Webhook route needs the RAW body for signature verification - must run before express.json()
app.use('/api/webhook', express.raw({ type: 'application/json' }));

// Parse JSON for regular routes
app.use(express.json());

// ==========================================
// HEALTH CHECK
// ==========================================
app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    message: 'Viele API is running',
    version: '1.0.0',
    stripeConnected: !!process.env.STRIPE_SECRET_KEY,
  });
});

// ==========================================
// CREATE SELLER CONNECTED ACCOUNT
// ==========================================
// When a seller signs up, create a Stripe Connect account for them
app.post('/api/create-seller-account', authenticate, async (req, res) => {
  try {
    const { email, name, country = 'GB' } = req.body;

    if (!email || !name) {
      return res.status(400).json({ error: 'Email and name are required' });
    }

    // Create a Standard Connect account for the seller
    const account = await stripe.accounts.create({
      type: 'express',
      email,
      business_type: 'individual',
      individual: {
        first_name: name.split(' ')[0] || name,
        last_name: name.split(' ').slice(1).join(' ') || '',
      },
      capabilities: {
        card_payments: { requested: true },
        transfers: { requested: true },
      },
      metadata: {
        sellerName: name,
      },
    });

    console.log(`Seller account created: ${account.id} for ${email}`);

    // Create onboarding link
    const accountLink = await stripe.accountLinks.create({
      account: account.id,
      refresh_url: `${process.env.FRONTEND_URL || 'https://www.viele.store'}/seller/onboarding?refresh=true`,
      return_url: `${process.env.FRONTEND_URL || 'https://www.viele.store'}/seller/onboarding?success=true`,
      type: 'account_onboarding',
    });

    res.json({
      accountId: account.id,
      onboardingUrl: accountLink.url,
    });
  } catch (error) {
    console.error('Error creating seller account:', error);
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// SELLER ONBOARDING LINK (re-open setup for an existing account)
// ==========================================
app.post('/api/seller-onboarding-link', authenticate, async (req, res) => {
  try {
    const { accountId } = req.body;
    if (!accountId) return res.status(400).json({ error: 'accountId is required' });

    const frontendUrl = process.env.FRONTEND_URL || 'https://www.viele.store';
    const accountLink = await stripe.accountLinks.create({
      account: accountId,
      refresh_url: `${frontendUrl}/seller/onboarding?refresh=true`,
      return_url: `${frontendUrl}/seller/onboarding?success=true`,
      type: 'account_onboarding',
    });

    res.json({ onboardingUrl: accountLink.url });
  } catch (error) {
    console.error('Error creating onboarding link:', error);
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// SELLER ACCOUNT STATUS (has the seller finished Connect onboarding?)
// ==========================================
app.post('/api/seller-account-status', authenticate, async (req, res) => {
  try {
    const { accountId } = req.body;
    if (!accountId) return res.status(400).json({ error: 'accountId is required' });

    const account = await stripe.accounts.retrieve(accountId);
    res.json({
      chargesEnabled: account.charges_enabled,
      payoutsEnabled: account.payouts_enabled,
      onboardingComplete: !!account.details_submitted,
    });
  } catch (error) {
    console.error('Error retrieving seller account:', error);
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// PAYOUT TO SELLER (Release funds after delivery)
// ==========================================
// Transfer money from your account to the seller's connected account
const PAYOUT_HOLD_DAYS = 14;
const COMMISSION_RATES = { premiere: 0.10, pro: 0.05, 'pro-plus': 0.02 };
const OPEN_RETURN_STATUSES = new Set(['requested', 'approved', 'in-transit', 'received']);

function toIsoDate(value) {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (typeof value.toDate === 'function') return value.toDate().toISOString();
  return null;
}

function grossForItems(order, brandId) {
  const raw = (order.items || [])
    .filter((i) => i.product?.brandId === brandId)
    .reduce((sum, i) => sum + (Number(i.product?.price) || 0) * (i.quantity || 1), 0);
  // Seller-funded discounts come out of that seller's gross; platform-funded ones are absorbed by Viele
  const sellerDiscount =
    order.discountFundedBy === 'seller' && order.discountBrandId === brandId
      ? Number(order.discountAmount) || 0
      : 0;
  return Math.max(0, Math.round((raw - sellerDiscount) * 100) / 100);
}

// Shared promo validation — used by both the checkout preview and the real Stripe session
async function evaluateDiscountCode(rawCode, userId, items) {
  const codeStr = String(rawCode || '').trim().toUpperCase();
  if (!codeStr) return { error: 'Enter a discount code' };

  const snap = await firestoreDb.collection('discountCodes').doc(codeStr).get();
  if (!snap.exists) return { error: 'That discount code doesn\'t exist' };
  const code = snap.data();

  if (!code.active) return { error: 'That discount code is no longer active' };
  if (code.expiresAt && new Date(code.expiresAt).getTime() < Date.now()) {
    return { error: 'That discount code has expired' };
  }
  if (code.maxUses && (code.uses || 0) >= code.maxUses) {
    return { error: 'That discount code has been fully redeemed' };
  }
  if (Array.isArray(code.usedBy) && code.usedBy.includes(userId)) {
    return { error: 'You have already used this discount code' };
  }

  const list = Array.isArray(items) ? items : [];
  const eligible = list.filter((i) => {
    const brandId = i.brandId || i.product?.brandId;
    return code.scope === 'platform' || brandId === code.brandId;
  });
  if (eligible.length === 0) {
    return { error: code.scope === 'brand' ? 'This code only applies to items from that store' : 'No eligible items in your bag' };
  }

  const eligibleSubtotal = eligible.reduce(
    (sum, i) => sum + (Number(i.price ?? i.product?.price) || 0) * (i.quantity || 1),
    0
  );
  if (code.minSpend && eligibleSubtotal < code.minSpend) {
    return { error: `Minimum spend of £${Number(code.minSpend).toFixed(2)} required for this code` };
  }

  const rawDiscount = code.type === 'percent'
    ? (eligibleSubtotal * Number(code.value)) / 100
    : Number(code.value);
  const discountAmount = Math.min(eligibleSubtotal, Math.round(rawDiscount * 100) / 100);
  if (discountAmount <= 0) return { error: 'Discount amount is zero' };

  return {
    code: codeStr,
    discountAmount,
    fundedBy: code.fundedBy,
    brandId: code.brandId || null,
  };
}

app.post('/api/discounts/validate', authenticate, async (req, res) => {
  try {
    const { code, items } = req.body;
    const result = await evaluateDiscountCode(code, req.user.uid, items);
    if (result.error) return res.status(400).json({ error: result.error });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function generateWelcomeCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  for (let i = 0; i < 6; i++) suffix += chars[Math.floor(Math.random() * chars.length)];
  return `WELCOME-${suffix}`;
}

// Public newsletter signup — issues a single-use 15% Viele Official code by email
app.post('/api/newsletter/subscribe', newsletterLimiter, async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Enter a valid email address' });
    }

    const existing = await firestoreDb.collection('newsletter').where('email', '==', email).limit(1).get();
    let code;
    let expiresAt;

    if (!existing.empty && existing.docs[0].data().discountCode) {
      code = existing.docs[0].data().discountCode;
      expiresAt = existing.docs[0].data().discountExpiresAt;
    } else {
      code = generateWelcomeCode();
      expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
      await firestoreDb.collection('discountCodes').doc(code).set({
        code,
        type: 'percent',
        value: 15,
        scope: 'brand',
        brandId: 'viele-official',
        ownerId: 'platform',
        fundedBy: 'platform',
        maxUses: 1,
        uses: 0,
        usedBy: [],
        expiresAt,
        active: true,
        createdAt: new Date().toISOString(),
      });
      await firestoreDb.collection('newsletter').add({
        email,
        discountCode: code,
        discountExpiresAt: expiresAt,
        source: 'homepage-newsletter',
        createdAt: new Date().toISOString(),
      });
    }

    const sent = await emailService.sendNewsletterWelcomeEmail({ to: email, code, expiresAt });
    if (!sent) return res.status(502).json({ error: 'Could not send the welcome email right now — please try again' });
    res.json({ ok: true });
  } catch (err) {
    console.error('Newsletter subscribe error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Server-side balance calculation — never trust a balance figure sent by the browser.
// A delivered order clears PAYOUT_HOLD_DAYS after delivery and only once any return
// requests on it are resolved.
async function calculateSellerBalance(userId, userData) {
  const isOwner = OWNER_EMAILS.includes(userData.email);
  const brandId = userData.brandId;
  if (!brandId) return { available: 0, clearing: 0, pending: 0, paidOut: 0 };

  const tier = isOwner ? 'pro-plus' : userData.tier;
  const commissionRate = isOwner ? 0 : (COMMISSION_RATES[tier] ?? 0.10);

  const [ordersSnap, payoutsSnap, returnsSnap] = await Promise.all([
    firestoreDb.collection('orders').get(),
    firestoreDb.collection('payouts').where('sellerId', '==', userId).get(),
    firestoreDb.collection('returnRequests').where('sellerId', '==', userId).get(),
  ]);

  const openReturnOrders = new Set();
  returnsSnap.docs.forEach((d) => {
    const r = d.data();
    if (OPEN_RETURN_STATUSES.has(r.status)) openReturnOrders.add(r.orderId);
  });

  const paidOut = payoutsSnap.docs
    .filter((d) => d.data().status === 'completed')
    .reduce((sum, d) => sum + (Number(d.data().amount) || 0), 0);

  const now = Date.now();
  const holdMs = PAYOUT_HOLD_DAYS * 24 * 60 * 60 * 1000;
  let clearedGross = 0;
  let clearingGross = 0;
  let pendingGross = 0;

  ordersSnap.docs.forEach((d) => {
    const order = d.data();
    if (order.status === 'cancelled') return;
    const gross = grossForItems(order, brandId);
    if (gross <= 0) return;

    if (order.status !== 'delivered') {
      pendingGross += gross;
      return;
    }
    if (order.returnStatus === 'refunded') return;
    // Legacy order-level return requests (before returnRequests existed) also hold funds
    if (order.returnStatus === 'requested' || order.returnStatus === 'approved') {
      clearingGross += gross;
      return;
    }

    const deliveredAt = toIsoDate(order.deliveredAt);
    // Legacy delivered orders (before deliveredAt existed) count as already cleared.
    const holdExpired = isOwner || !deliveredAt || (now - new Date(deliveredAt).getTime()) >= holdMs;
    if (!holdExpired || openReturnOrders.has(d.id)) {
      clearingGross += gross;
    } else {
      clearedGross += gross;
    }
  });

  const available = Math.max(0, Math.round(clearedGross * (1 - commissionRate) * 100) / 100 - paidOut);
  const clearing = Math.round(clearingGross * (1 - commissionRate) * 100) / 100;
  const pending = Math.round(pendingGross * (1 - commissionRate) * 100) / 100;
  return { available, clearing, pending, paidOut };
}

app.post('/api/payout-seller', authenticate, async (req, res) => {
  try {
    const { sellerStripeAccountId, amount, description } = req.body;

    if (!sellerStripeAccountId || !amount || Number(amount) <= 0) {
      return res.status(400).json({ error: 'sellerStripeAccountId and a positive amount are required' });
    }

    // The payout can only go to the CONNECTED ACCOUNT OWNED BY THE CALLER
    const callerDoc = await firestoreDb.collection('users').doc(req.user.uid).get();
    if (!callerDoc.exists) return res.status(404).json({ error: 'User not found' });
    const userData = callerDoc.data();
    if (!userData.stripeAccountId || userData.stripeAccountId !== sellerStripeAccountId) {
      return res.status(403).json({ error: 'Payouts are only permitted to your own connected account' });
    }

    const balance = await calculateSellerBalance(req.user.uid, userData);
    const requested = Math.round(Number(amount) * 100) / 100;
    if (requested > balance.available + 0.001) {
      return res.status(400).json({
        error: `Amount exceeds your available balance (£${balance.available.toFixed(2)}). Funds from delivered orders clear after ${PAYOUT_HOLD_DAYS} days.`,
      });
    }

    // Create a transfer to the seller's connected account
    const transfer = await stripe.transfers.create({
      amount: Math.round(requested * 100),
      currency: 'gbp',
      destination: sellerStripeAccountId,
      metadata: {
        sellerId: req.user.uid,
        description: description || 'Seller payout',
      },
    });

    // Record the payout server-side so it cannot be skipped by the client
    const now = new Date().toISOString();
    await firestoreDb.collection('payouts').add({
      sellerId: req.user.uid,
      amount: requested,
      status: 'completed',
      method: 'stripe_transfer',
      stripeTransferId: transfer.id,
      requestedAt: now,
      completedAt: now,
    });

    emailService.sendPayoutConfirmationEmail({
      to: userData.email,
      sellerName: userData.storeName || userData.name || 'there',
      amount: requested,
      reference: transfer.id,
    }).catch(() => {});

    console.log(`Payout to seller ${req.user.uid}: £${requested} → ${sellerStripeAccountId} (${transfer.id})`);
    res.json({
      transferId: transfer.id,
      amount: requested,
      status: transfer.status,
      sellerAccount: sellerStripeAccountId,
    });
  } catch (error) {
    console.error('Error creating payout:', error);
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// GET PAYOUT STATUS
// ==========================================
app.get('/api/payout/:transferId', authenticate, async (req, res) => {
  try {
    const { transferId } = req.params;
    const transfer = await stripe.transfers.retrieve(transferId);
    const isOwner = OWNER_EMAILS.includes(req.user.email);
    if (!isOwner && transfer.metadata?.sellerId !== req.user.uid) {
      return res.status(403).json({ error: 'Not authorised to view this payout' });
    }

    res.json({
      transferId: transfer.id,
      amount: transfer.amount / 100,
      status: transfer.status,
      destination: transfer.destination,
      created: new Date(transfer.created * 1000).toISOString(),
    });
  } catch (error) {
    console.error('Error retrieving payout:', error);
    res.status(500).json({ error: error.message });
  }
});

// Delete the caller's account: cancel any Stripe subscription, scrub PII from
// order records (financial history is retained), remove user content, then
// delete the Firestore doc and the Firebase Auth user.
app.post('/api/account/delete', authenticate, async (req, res) => {
  try {
    const uid = req.user.uid;
    const uref = firestoreDb.collection('users').doc(uid);
    const usnap = await uref.get();
    const udata = usnap.data() || {};

    if (udata.stripeSubscriptionId) {
      try { await stripe.subscriptions.cancel(udata.stripeSubscriptionId); } catch (e) {
        console.warn('Subscription cancel failed during account deletion:', e.message);
      }
    }

    const ordersSnap = await firestoreDb.collection('orders').where('userId', '==', uid).get();
    if (!ordersSnap.empty) {
      const batch = firestoreDb.batch();
      ordersSnap.docs.forEach((d) => batch.update(d.ref, {
        userId: 'deleted-user',
        buyerEmail: null,
        'shippingAddress.fullName': 'Deleted user',
      }));
      await batch.commit();
    }

    const swapSnap = await firestoreDb.collection('swapListings').where('ownerId', '==', uid).get();
    for (const d of swapSnap.docs) await d.ref.delete();

    const returnSnap = await firestoreDb.collection('returnRequests').where('userId', '==', uid).get();
    for (const d of returnSnap.docs) await d.ref.delete();

    if (udata.email) {
      const newsSnap = await firestoreDb.collection('newsletter').where('email', '==', udata.email.toLowerCase()).get();
      for (const d of newsSnap.docs) await d.ref.delete();
    }

    await uref.delete();
    await admin.auth().deleteUser(uid);

    console.log(`Account deleted: ${uid} (${udata.email || 'no email'})`);
    res.json({ ok: true });
  } catch (err) {
    console.error('Account deletion error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// SELLER ORDERS (scoped to the caller's store only)
// ==========================================
app.get('/api/seller-orders', authenticate, async (req, res) => {
  try {
    const userSnap = await firestoreDb.collection('users').doc(req.user.uid).get();
    const userData = userSnap.data() || {};
    const brandId = userData.brandId || (OWNER_EMAILS.includes(req.user.email) ? 'viele-official' : null);
    if (!brandId) return res.status(403).json({ error: 'No store associated with this account' });

    const ordersSnap = await firestoreDb.collection('orders').get();
    const brandIdCache = new Map();
    const results = [];

    for (const docSnap of ordersSnap.docs) {
      const order = docSnap.data();
      const items = Array.isArray(order.items) ? order.items : [];
      if (!items.some((i) => i.product?.brandId === brandId)) continue;

      const brandIds = [...new Set(items.map((i) => i.product?.brandId).filter(Boolean))];
      if (!Array.isArray(order.brandIds) || !Array.isArray(order.sellerIds)) {
        try {
          const sellerIds = [];
          for (const bid of brandIds) {
            if (!brandIdCache.has(bid)) {
              const bSnap = await firestoreDb.collection('brands').doc(bid).get();
              brandIdCache.set(bid, bSnap.data()?.sellerId || null);
            }
            const sid = brandIdCache.get(bid);
            if (sid) sellerIds.push(sid);
          }
          await docSnap.ref.set({ brandIds, sellerIds }, { merge: true });
          order.brandIds = brandIds;
          order.sellerIds = sellerIds;
        } catch (backfillErr) {
          console.warn('Order backfill skipped for', docSnap.id, backfillErr.message);
        }
      }

      results.push({ id: docSnap.id, ...order });
    }

    results.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    res.json({ orders: results });
  } catch (err) {
    console.error('Seller orders error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// ORDER CHECKOUT (buyer pays via hosted Stripe Checkout)
// ==========================================
// Line items are built SERVER-SIDE from the Firestore order, so the buyer
// can never tamper with amounts. Money lands in the platform account (escrow).
app.post('/api/checkout-order', authenticate, checkoutLimiter, async (req, res) => {
  try {
    const { orderId } = req.body;
    if (!orderId) return res.status(400).json({ error: 'orderId is required' });
    if (!firestoreDb) return res.status(500).json({ error: 'Database not configured' });

    const orderSnap = await firestoreDb.collection('orders').doc(orderId).get();
    if (!orderSnap.exists) return res.status(404).json({ error: 'Order not found' });
    const order = orderSnap.data();

    // Only the buyer (or the owner) can pay for an order
    if (order.userId !== req.user.uid && !OWNER_EMAILS.includes(req.user.email)) {
      return res.status(403).json({ error: 'This order belongs to another account' });
    }

    if (order.status !== 'pending') {
      return res.status(400).json({ error: 'Order has already been processed' });
    }

    const lineItems = (order.items || []).map((item) => ({
      quantity: item.quantity || 1,
      price_data: {
        currency: 'gbp',
        unit_amount: Math.round((item.product?.price || 0) * 100),
        product_data: {
          name: item.product?.name || 'Product',
          ...(item.product?.image ? { images: [item.product.image] } : {}),
        },
      },
    }));

    if (lineItems.length === 0) {
      return res.status(400).json({ error: 'Order has no items' });
    }

    // Buyer transaction fee as its own Stripe line item
    if (order.fee && order.fee > 0) {
      lineItems.push({
        quantity: 1,
        price_data: {
          currency: 'gbp',
          unit_amount: Math.round(order.fee * 100),
          product_data: { name: 'Transaction fee' },
        },
      });
    }

    // Validate & apply any discount code server-side via a one-time Stripe coupon
    let discountUpdate = { discountCode: null, discountAmount: 0 };
    let stripeDiscounts;
    const requestedCode = String(req.body.discountCode || '').trim().toUpperCase();
    if (requestedCode) {
      const evaluation = await evaluateDiscountCode(requestedCode, req.user.uid, order.items);
      if (evaluation.error) return res.status(400).json({ error: evaluation.error });

      const coupon = await stripe.coupons.create({
        amount_off: Math.round(evaluation.discountAmount * 100),
        currency: 'gbp',
        duration: 'once',
        name: evaluation.code,
      });
      stripeDiscounts = [{ coupon: coupon.id }];
      discountUpdate = {
        discountCode: evaluation.code,
        discountAmount: evaluation.discountAmount,
        discountFundedBy: evaluation.fundedBy,
        discountBrandId: evaluation.brandId,
      };
    }

    const subtotal = (order.items || []).reduce(
      (sum, i) => sum + (Number(i.product?.price) || 0) * (i.quantity || 1),
      0
    );
    const finalTotal = Math.round((subtotal - discountUpdate.discountAmount + (Number(order.fee) || 0)) * 100) / 100;
    await orderSnap.ref.set({ ...discountUpdate, total: finalTotal }, { merge: true });

    const frontendUrl = process.env.FRONTEND_URL || 'https://www.viele.store';
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: lineItems,
      ...(stripeDiscounts ? { discounts: stripeDiscounts } : {}),
      customer_email: order.buyerEmail || undefined,
      client_reference_id: orderId,
      metadata: { orderId },
      success_url: `${frontendUrl}/order-success?orderId=${orderId}`,
      cancel_url: `${frontendUrl}/shop?checkout=cancelled`,
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error('Order checkout error:', err.message, '| type:', err.type, '| code:', err.code, '| cause:', err.cause?.message || err.cause);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// REFUND AN ORDER (admin, after approving a return)
// ==========================================
app.get('/api/payout-balance', authenticate, async (req, res) => {
  try {
    const callerDoc = await firestoreDb.collection('users').doc(req.user.uid).get();
    if (!callerDoc.exists) return res.status(404).json({ error: 'User not found' });
    const balance = await calculateSellerBalance(req.user.uid, callerDoc.data());
    res.json(balance);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Recalculate a product's average rating + count from real review docs (Admin SDK,
// so shoppers leaving reviews aren't blocked by product write rules)
app.post('/api/reviews/sync-rating', authenticate, async (req, res) => {
  try {
    const { productId } = req.body;
    if (!productId) return res.status(400).json({ error: 'productId is required' });
    const snap = await firestoreDb.collection('reviews').where('productId', '==', productId).get();
    const ratings = snap.docs.map((d) => Number(d.data().rating) || 0).filter((r) => r > 0);
    const reviewCount = ratings.length;
    const averageRating = reviewCount > 0
      ? Math.round((ratings.reduce((s, r) => s + r, 0) / reviewCount) * 10) / 10
      : 0;
    await firestoreDb.collection('products').doc(productId).set({ averageRating, reviewCount }, { merge: true });
    res.json({ averageRating, reviewCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Send return lifecycle emails to the right parties
app.post('/api/email/return-update', authenticate, async (req, res) => {
  try {
    const { requestId, event, messagePreview } = req.body;
    if (!requestId || !event) return res.status(400).json({ error: 'requestId and event are required' });
    const snap = await firestoreDb.collection('returnRequests').doc(requestId).get();
    if (!snap.exists) return res.status(404).json({ error: 'Return request not found' });
    const r = snap.data();
    const isOwner = OWNER_EMAILS.includes(req.user.email);
    if (!isOwner && r.userId !== req.user.uid && r.sellerId !== req.user.uid) {
      return res.status(403).json({ error: 'Not a participant on this return' });
    }

    const [buyerDoc, sellerDoc] = await Promise.all([
      firestoreDb.collection('users').doc(r.userId).get(),
      firestoreDb.collection('users').doc(r.sellerId).get(),
    ]);
    const buyer = buyerDoc.data() || {};
    const seller = sellerDoc.data() || {};
    const trackUrl = `${process.env.FRONTEND_URL || 'https://www.viele.store'}/track`;
    const sellerUrl = `${process.env.FRONTEND_URL || 'https://www.viele.store'}/seller`;
    const ownerEmail = OWNER_EMAILS[0];

    const notifySellerAndOwner = async (body) => {
      const jobs = [];
      if (seller.email) jobs.push(emailService.sendReturnEmail({ to: seller.email, name: seller.storeName || seller.name, orderRef: r.orderRef, event, body, ctaUrl: sellerUrl }));
      if (ownerEmail) jobs.push(emailService.sendReturnEmail({ to: ownerEmail, name: 'Viele', orderRef: r.orderRef, event, body: `[${r.storeName}] ${body}`, ctaUrl: sellerUrl }));
      await Promise.allSettled(jobs);
    };
    const notifyBuyer = async (body) => {
      if (buyer.email) await emailService.sendReturnEmail({ to: buyer.email, name: buyer.name, orderRef: r.orderRef, event, body, ctaUrl: trackUrl });
    };

    if (event === 'requested') {
      await notifySellerAndOwner(`<b>${buyer.name || 'A customer'}</b> has requested a return for order #${r.orderRef}. Reason: <b>${r.reason.replace(/-/g, ' ')}</b>. Please review it in your seller dashboard.`);
    } else if (event === 'approved') {
      await notifyBuyer(`Your return for order #${r.orderRef} has been <b>approved</b>. Please post the item back within 14 days and enter your return tracking number.${r.returnAddress ? `<br><br><b>Return address:</b><br>${String(r.returnAddress).replace(/\n/g, '<br>')}` : ''}`);
    } else if (event === 'declined') {
      await notifyBuyer(`Your return request for order #${r.orderRef} was declined.${r.sellerNote ? ` Note: ${r.sellerNote}` : ''} You can reply on the return thread if you have questions.`);
    } else if (event === 'in-transit') {
      await notifySellerAndOwner(`The customer has sent the return for order #${r.orderRef} back to you.${r.returnTrackingNumber ? ` Return tracking: <b>${r.returnTrackingNumber}</b> (${r.returnCarrier || 'carrier'}).` : ''}`);
    } else if (event === 'received') {
      await notifyBuyer(`The seller has confirmed receipt of your return for order #${r.orderRef}. Your refund is being processed.`);
    } else if (event === 'refunded') {
      await notifyBuyer(`Your refund for the returned item(s) on order #${r.orderRef} has been issued back to your original payment method.`);
    } else if (event === 'message') {
      const author = req.user.uid === r.userId ? 'customer' : (isOwner ? 'owner' : 'seller');
      const preview = String(messagePreview || '').slice(0, 300);
      if (author === 'customer') {
        await notifySellerAndOwner(`New message on return for order #${r.orderRef}: "${preview}"`);
      } else {
        await notifyBuyer(`New message on return for order #${r.orderRef}: "${preview}"`);
      }
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('Return email error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/refund-order', authenticate, requireOwner, async (req, res) => {
  try {
    const { orderId, returnRequestId } = req.body;
    if (!orderId) return res.status(400).json({ error: 'orderId is required' });
    if (!firestoreDb) return res.status(500).json({ error: 'Database not configured' });

    const snap = await firestoreDb.collection('orders').doc(orderId).get();
    if (!snap.exists) return res.status(404).json({ error: 'Order not found' });
    const order = snap.data();

    if (!order.stripePaymentIntentId) {
      return res.status(400).json({ error: 'No payment found for this order' });
    }

    let refundAmount = order.total;
    let returnSnap = null;
    if (returnRequestId) {
      returnSnap = await firestoreDb.collection('returnRequests').doc(returnRequestId).get();
      if (!returnSnap.exists) return res.status(404).json({ error: 'Return request not found' });
      const r = returnSnap.data();
      if (r.orderId !== orderId) return res.status(400).json({ error: 'Return does not belong to this order' });
      if (r.status === 'refunded') return res.status(400).json({ error: 'This return has already been refunded' });
      if (r.status !== 'received') {
        return res.status(400).json({ error: 'Wait until the seller confirms the return has been received before refunding' });
      }
      refundAmount = (r.items || []).reduce((sum, i) => sum + (Number(i.price) || 0) * (i.quantity || 1), 0);
      if (refundAmount <= 0) return res.status(400).json({ error: 'Return amount is zero' });
    } else {
      if (order.returnStatus === 'refunded') {
        return res.status(400).json({ error: 'This order has already been refunded' });
      }
    }

    const previouslyRefunded = Number(order.refundedAmount) || 0;
    const remaining = Math.round((order.total - previouslyRefunded) * 100) / 100;
    refundAmount = Math.min(refundAmount, remaining);
    if (refundAmount <= 0) return res.status(400).json({ error: 'No refundable amount remaining on this order' });

    const refund = await stripe.refunds.create({
      payment_intent: order.stripePaymentIntentId,
      amount: Math.round(refundAmount * 100),
    });

    const now = new Date().toISOString();
    const totalRefunded = Math.round((previouslyRefunded + refundAmount) * 100) / 100;
    await snap.ref.set({
      refundedAmount: totalRefunded,
      refundedAt: now,
      stripeRefundId: refund.id,
      ...(totalRefunded >= order.total - 0.01 ? { returnStatus: 'refunded' } : {}),
    }, { merge: true });

    if (returnSnap) {
      await returnSnap.ref.set({ status: 'refunded', refundId: refund.id, updatedAt: now }, { merge: true });
    }

    console.log(`Refund issued for order ${orderId}: ${refund.id} (£${refundAmount})`);
    res.json({ refundId: refund.id, status: refund.status, amount: refundAmount });
  } catch (err) {
    console.error('Refund error:', err.message, '| type:', err.type);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// SUBSCRIPTION CHECKOUT (seller picks a tier)
// ==========================================
app.post('/api/subscription/checkout', authenticate, async (req, res) => {
  try {
    const { uid, tier, email } = req.body;
    if (uid !== req.user.uid) {
      return res.status(403).json({ error: 'You can only start checkout for your own account' });
    }
    const price = TIER_PRICES[tier];
    if (!uid || !tier) {
      return res.status(400).json({ error: 'uid and tier are required' });
    }
    if (!price) {
      return res.status(500).json({ error: `No Stripe price configured for tier "${tier}"` });
    }

    const frontendUrl = process.env.FRONTEND_URL || 'https://www.viele.store';

    // Optional owner-invited 1-month free trial (Pro+). Verified server-side:
    // the user doc must carry a trialOffer and never have used a trial before.
    let trialDays = null;
    if (req.body.trial === true) {
      const userSnap = await firestoreDb.collection('users').doc(uid).get();
      const userData = userSnap.data() || {};
      if (!userData.trialOffer || userData.trialOffer.tier !== tier) {
        return res.status(403).json({ error: 'No trial invite found for this plan' });
      }
      if (userData.trialUsedAt) {
        return res.status(403).json({ error: 'You have already used your free trial' });
      }
      trialDays = 30;
    }

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price, quantity: 1 }],
      customer_email: email,
      client_reference_id: uid,
      metadata: { uid, tier, ...(trialDays ? { trial: 'true' } : {}) },
      subscription_data: {
        metadata: { uid, tier, ...(trialDays ? { trial: 'true' } : {}) },
        ...(trialDays ? { trial_period_days: trialDays } : {}),
      },
      success_url: `${frontendUrl}/seller?subscribed=1`,
      cancel_url: `${frontendUrl}/seller`,
    });

    res.json({ url: session.url, trialDays });
  } catch (err) {
    console.error('Checkout session error:', err.message, '| type:', err.type, '| code:', err.code, '| cause:', err.cause?.message || err.cause);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// OWNER: INVITE / REVOKE A 1-MONTH FREE PRO+ TRIAL
// ==========================================
app.post('/api/admin/offer-trial', authenticate, requireOwner, async (req, res) => {
  try {
    const { uid, revoke } = req.body;
    if (!uid) return res.status(400).json({ error: 'uid is required' });
    const ref = firestoreDb.collection('users').doc(uid);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'User not found' });

    if (revoke) {
      await ref.update({ trialOffer: admin.firestore.FieldValue.delete() });
      return res.json({ ok: true, revoked: true });
    }

    await ref.set({
      trialOffer: { tier: 'pro-plus', invitedAt: new Date().toISOString(), invitedBy: req.user.uid },
    }, { merge: true });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// BILLING PORTAL (manage / cancel subscription)
// ==========================================
app.post('/api/subscription/portal', authenticate, async (req, res) => {
  try {
    const { uid } = req.body;
    if (uid !== req.user.uid) {
      return res.status(403).json({ error: 'You can only open the portal for your own account' });
    }
    if (!firestoreDb) return res.status(500).json({ error: 'Subscription sync not configured' });

    const userDoc = await firestoreDb.collection('users').doc(uid).get();
    const customerId = userDoc.data()?.stripeCustomerId;
    if (!customerId) {
      return res.status(400).json({ error: 'No billing account yet - subscribe to a plan first' });
    }

    const frontendUrl = process.env.FRONTEND_URL || 'https://www.viele.store';
    const session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: `${frontendUrl}/seller`,
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error('Portal session error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// WEBHOOK HANDLER (Stripe sends events here)
// ==========================================
// This MUST use express.raw() to verify the signature
app.post('/api/webhook', async (req, res) => {
  const sig = req.headers['stripe-signature'];
  const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;

  let event;

  try {
    if (endpointSecret && sig) {
      // Verify signature in production
      event = stripe.webhooks.constructEvent(req.body, sig, endpointSecret);
    } else {
      // Parse without verification (development only)
      event = JSON.parse(req.body);
    }
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  console.log(`Webhook received: ${event.type}`);

  // Handle the event
  switch (event.type) {
    case 'payment_intent.succeeded':
      const paymentIntent = event.data.object;
      console.log(`Payment succeeded: ${paymentIntent.id}`);
      console.log(`Amount: £${paymentIntent.amount / 100}`);
      console.log(`Metadata:`, paymentIntent.metadata);

      // TODO: Update order status in Firestore
      // TODO: Send confirmation email to buyer
      // TODO: Notify seller of new order
      break;

    case 'payment_intent.payment_failed':
      const failedPayment = event.data.object;
      console.log(`Payment failed: ${failedPayment.id}`);
      console.log(`Failure message:`, failedPayment.last_payment_error?.message);

      // TODO: Update order status to 'payment_failed'
      // TODO: Notify buyer of failed payment
      break;

    case 'transfer.paid':
      const transfer = event.data.object;
      console.log(`Transfer paid: ${transfer.id}`);
      console.log(`Seller received: £${transfer.amount / 100}`);

      // TODO: Update payout status in Firestore
      // TODO: Send payout confirmation to seller
      break;

    case 'checkout.session.completed': {
      const session = event.data.object;
      if (session.mode === 'subscription' && firestoreDb && session.metadata?.uid) {
        await firestoreDb.collection('users').doc(session.metadata.uid).set({
          stripeCustomerId: session.customer,
          stripeSubscriptionId: session.subscription,
          tier: session.metadata.tier,
          subscriptionStatus: 'active',
        }, { merge: true });
        console.log(`Subscription checkout completed for user ${session.metadata.uid} (${session.metadata.tier})`);

        // One-time trial: stamp usage and clear the invite
        if (session.metadata?.trial === 'true') {
          try {
            await firestoreDb.collection('users').doc(session.metadata.uid).set({
              trialUsedAt: new Date().toISOString(),
              trialOffer: admin.firestore.FieldValue.delete(),
            }, { merge: true });
          } catch (trialErr) {
            console.error('Failed to record trial usage:', trialErr.message);
          }
        }

        // Verified tick for Pro+ stores
        try {
          const userSnap = await firestoreDb.collection('users').doc(session.metadata.uid).get();
          const brandId = userSnap.data()?.brandId;
          if (brandId) {
            await firestoreDb.collection('brands').doc(brandId).set({
              isVerified: session.metadata.tier === 'pro-plus',
            }, { merge: true });
          }
        } catch (e) {
          console.error('Brand verification update failed:', e.message);
        }
      } else if (session.mode === 'payment' && firestoreDb && session.metadata?.orderId) {
        const orderRef = firestoreDb.collection('orders').doc(session.metadata.orderId);
        const existingSnap = await orderRef.get();
        const existingOrder = existingSnap.data() || {};
        await orderRef.set({
          // Payment received — the SELLER manually confirms the order from their dashboard
          status: 'paid',
          stripeSessionId: session.id,
          stripePaymentIntentId: session.payment_intent,
          paidAt: new Date().toISOString(),
          ...(typeof session.amount_total === 'number' ? { total: session.amount_total / 100 } : {}),
        }, { merge: true });
        console.log(`Order payment completed: ${session.metadata.orderId}`);

        // Count a redemption only once payment actually succeeds
        if (existingOrder.discountCode) {
          try {
            await firestoreDb.collection('discountCodes').doc(existingOrder.discountCode).set({
              uses: admin.firestore.FieldValue.increment(1),
              ...(existingOrder.userId ? { usedBy: admin.firestore.FieldValue.arrayUnion(existingOrder.userId) } : {}),
            }, { merge: true });
          } catch (discountErr) {
            console.error('Failed to record discount redemption:', discountErr.message);
          }
        }

        // Best-effort confirmation email
        try {
          const orderSnap = await orderRef.get();
          const order = orderSnap.data();
          if (order?.buyerEmail) {
            await emailService.sendOrderConfirmationEmail({
              to: order.buyerEmail,
              name: order.shippingAddress?.fullName || 'there',
              orderId: order.reference || session.metadata.orderId,
              items: (order.items || []).map((i) => ({
                image: i.product?.image || '',
                name: i.product?.name || 'Product',
                size: i.size || '',
                color: i.color || '',
                quantity: i.quantity || 1,
                price: i.product?.price || 0,
              })),
              total: order.total || 0,
              discountCode: order.discountCode,
              discountAmount: order.discountAmount || 0,
              shippingAddress: order.shippingAddress || {},
            });
          }
        } catch (emailErr) {
          console.error('Order confirmation email failed:', emailErr.message);
        }
      }
      break;
    }

    case 'customer.subscription.updated': {
      const sub = event.data.object;
      await syncSubscriptionToUser(sub);
      break;
    }

    case 'customer.subscription.deleted': {
      const sub = event.data.object;
      await syncSubscriptionToUser(sub);
      break;
    }

    default:
      console.log(`Unhandled event type: ${event.type}`);
  }

  res.json({ received: true });
});

// ==========================================
// GET PLATFORM BALANCE
// ==========================================
app.get('/api/balance', authenticate, requireOwner, async (req, res) => {
  try {
    const balance = await stripe.balance.retrieve();
    res.json({
      available: balance.available.map(b => ({
        amount: b.amount / 100,
        currency: b.currency,
      })),
      pending: balance.pending.map(b => ({
        amount: b.amount / 100,
        currency: b.currency,
      })),
    });
  } catch (error) {
    console.error('Error retrieving balance:', error);
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// GET TRANSACTIONS
// ==========================================
app.get('/api/transactions', authenticate, requireOwner, async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 10;

    const charges = await stripe.charges.list({
      limit,
    });

    res.json({
      transactions: charges.data.map(charge => ({
        id: charge.id,
        amount: charge.amount / 100,
        currency: charge.currency,
        status: charge.status,
        description: charge.description,
        created: new Date(charge.created * 1000).toISOString(),
        receipt_url: charge.receipt_url,
      })),
    });
  } catch (error) {
    console.error('Error retrieving transactions:', error);
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// EMAIL ENDPOINTS
// ==========================================

// Send welcome email
app.post('/api/email/welcome', authenticate, emailLimiter, async (req, res) => {
  try {
    const { to, name } = req.body;
    if (!to || !name) {
      return res.status(400).json({ error: 'Email and name are required' });
    }

    const result = await emailService.sendWelcomeEmail({ to, name });
    res.json({ success: true, messageId: result.id });
  } catch (error) {
    console.error('Welcome email error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Send password reset email
app.post('/api/email/password-reset', authenticate, emailLimiter, async (req, res) => {
  try {
    const { to, name, resetToken } = req.body;
    if (!to || !resetToken) {
      return res.status(400).json({ error: 'Email and reset token are required' });
    }

    const result = await emailService.sendPasswordResetEmail({ to, name, resetToken });
    res.json({ success: true, messageId: result.id });
  } catch (error) {
    console.error('Password reset email error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Send order confirmation
app.post('/api/email/order-confirmation', authenticate, requireOwner, async (req, res) => {
  try {
    const { to, name, orderId, items, total, shippingAddress } = req.body;
    if (!to || !orderId || !items || !total) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const result = await emailService.sendOrderConfirmationEmail({
      to,
      name,
      orderId,
      items,
      total,
      shippingAddress,
    });
    res.json({ success: true, messageId: result.id });
  } catch (error) {
    console.error('Order confirmation email error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Notify a store's followers about a new product (called by the seller dashboard after adding a product)
app.post('/api/notify-followers', authenticate, async (req, res) => {
  try {
    const { brandId, productName, productPrice } = req.body;
    if (!brandId || !productName) {
      return res.status(400).json({ error: 'brandId and productName are required' });
    }
    if (!firestoreDb) return res.status(500).json({ error: 'Database not configured' });

    // Only the store's owner (or the platform owner) can alert its followers
    const callerDoc = await firestoreDb.collection('users').doc(req.user.uid).get();
    const caller = callerDoc.data() || {};
    if (!OWNER_EMAILS.includes(req.user.email) && caller.brandId !== brandId) {
      return res.status(403).json({ error: 'You can only notify followers of your own store' });
    }

    const brandDoc = await firestoreDb.collection('brands').doc(brandId).get();
    const storeName = brandDoc.data()?.name || caller.storeName || 'a store you follow';

    const followersSnap = await firestoreDb.collection('users')
      .where('followedBrands', 'array-contains', brandId)
      .limit(500)
      .get();

    let sent = 0;
    for (const doc of followersSnap.docs) {
      const follower = doc.data();
      if (!follower.email) continue;
      try {
        await emailService.sendNewProductEmail({
          to: follower.email,
          followerName: follower.name || 'there',
          storeName,
          productName,
          productPrice: productPrice || 0,
          storeUrl: `${process.env.FRONTEND_URL || 'https://www.viele.store'}/store/${brandId}`,
        });
        sent++;
      } catch (e) {
        console.error(`Follower alert failed for ${follower.email}:`, e.message);
      }
    }

    res.json({ notified: sent });
  } catch (err) {
    console.error('Notify followers error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Send an invite email to a waitlist member (owner only)
app.post('/api/send-invite', authenticate, requireOwner, async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'email is required' });
    const result = await emailService.sendInviteEmail({ to: email });
    res.json({ sent: true, messageId: result.id });
  } catch (err) {
    console.error('Send invite error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Email both parties when a swap is accepted (called by the listing owner)
app.post('/api/email/swap-accepted', authenticate, async (req, res) => {
  try {
    const { offerId } = req.body;
    if (!offerId) return res.status(400).json({ error: 'offerId is required' });
    if (!firestoreDb) return res.status(500).json({ error: 'Database not configured' });

    const offerSnap = await firestoreDb.collection('swapOffers').doc(offerId).get();
    if (!offerSnap.exists) return res.status(404).json({ error: 'Offer not found' });
    const offer = offerSnap.data();

    // Only the listing owner (or platform owner) can trigger the acceptance emails
    if (!OWNER_EMAILS.includes(req.user.email) && offer.listingOwnerId !== req.user.uid) {
      return res.status(403).json({ error: 'Only the listing owner can do this' });
    }

    const [offererSnap, ownerSnap] = await Promise.all([
      firestoreDb.collection('users').doc(offer.offererId).get(),
      firestoreDb.collection('users').doc(offer.listingOwnerId).get(),
    ]);
    const offerer = offererSnap.data() || {};
    const owner = ownerSnap.data() || {};

    const theirItem = offer.listingTitle || 'your item';
    const offeredItem = offer.offeredListingTitle || (offer.offerImages?.length ? 'the offered item' : 'their item');

    let sent = 0;
    if (offerer.email) {
      await emailService.sendSwapAcceptedEmail({
        to: offerer.email,
        name: offerer.name || 'there',
        partnerUsername: owner.username || owner.name || 'your swap partner',
        yourItem: theirItem,
        theirItem: offeredItem,
      });
      sent++;
    }
    if (owner.email && owner.email !== offerer.email) {
      await emailService.sendSwapAcceptedEmail({
        to: owner.email,
        name: owner.name || 'there',
        partnerUsername: offerer.username || offerer.name || 'your swap partner',
        yourItem: offeredItem,
        theirItem: theirItem,
      });
      sent++;
    }

    res.json({ sent });
  } catch (err) {
    console.error('Swap accepted email error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Email the buyer that their order shipped (fire-and-forget from the seller dashboard)
app.post('/api/email/shipping-update', authenticate, async (req, res) => {
  try {
    const { orderId, trackingUrl } = req.body;
    if (!orderId) return res.status(400).json({ error: 'orderId is required' });
    if (!firestoreDb) return res.status(500).json({ error: 'Database not configured' });

    const snap = await firestoreDb.collection('orders').doc(orderId).get();
    if (!snap.exists) return res.status(404).json({ error: 'Order not found' });
    const order = snap.data();

    if (!order.buyerEmail) {
      return res.json({ sent: false, reason: 'Order has no buyer email' });
    }

    const result = await emailService.sendShippingUpdateEmail({
      to: order.buyerEmail,
      name: order.shippingAddress?.fullName || 'there',
      orderId,
      carrier: order.carrier || 'the carrier',
      trackingNumber: order.trackingNumber || '',
      trackingUrl: trackingUrl || null,
    });
    res.json({ success: true, messageId: result.id });
  } catch (error) {
    console.error('Shipping update email error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Send seller notification
app.post('/api/email/seller-notification', authenticate, requireOwner, async (req, res) => {
  try {
    const { to, sellerName, orderId, items, total } = req.body;
    if (!to || !orderId || !items || !total) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const result = await emailService.sendSellerOrderNotification({
      to,
      sellerName,
      orderId,
      items,
      total,
    });
    res.json({ success: true, messageId: result.id });
  } catch (error) {
    console.error('Seller notification email error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Send payout confirmation
app.post('/api/email/payout-confirmation', authenticate, requireOwner, async (req, res) => {
  try {
    const { to, sellerName, amount, orderId } = req.body;
    if (!to || !amount) {
      return res.status(400).json({ error: 'Email and amount are required' });
    }

    const result = await emailService.sendPayoutConfirmationEmail({
      to,
      sellerName,
      amount,
      orderId,
    });
    res.json({ success: true, messageId: result.id });
  } catch (error) {
    console.error('Payout email error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Check email service status
app.get('/api/email/status', (req, res) => {
  res.json({
    enabled: emailService.isEmailEnabled(),
    fromEmail: process.env.FROM_EMAIL || 'orders@viele.store',
  });
});

// ==========================================
// ERROR HANDLER
// ==========================================
// ==========================================
// ADMIN ENDPOINTS
// ==========================================

// Simple owner check middleware
function requireOwner(req, res, next) {
  const ownerEmail = req.headers['x-owner-email'];
  if (ownerEmail !== 'vielestoreonline@gmail.com') {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
}

// Get admin dashboard stats
app.get('/api/admin/stats', authenticate, requireOwner, async (req, res) => {
  try {
    // Return Stripe balance info
    const balance = await stripe.balance.retrieve();
    const available = balance.available.reduce((sum, b) => sum + b.amount, 0);
    const pending = balance.pending.reduce((sum, b) => sum + b.amount, 0);

    res.json({
      platformBalance: available / 100,
      pendingBalance: pending / 100,
      currency: 'gbp',
    });
  } catch (error) {
    console.error('Admin stats error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get all payments (admin)
app.get('/api/admin/payments', authenticate, requireOwner, async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 50;
    const charges = await stripe.charges.list({ limit });

    res.json({
      payments: charges.data.map(charge => ({
        id: charge.id,
        amount: charge.amount / 100,
        currency: charge.currency,
        status: charge.status,
        description: charge.description,
        created: charge.created,
        receiptUrl: charge.receipt_url,
        metadata: charge.metadata,
      })),
      total: charges.data.length,
    });
  } catch (error) {
    console.error('Admin payments error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get all payouts/transfers (admin)
app.get('/api/admin/payouts', authenticate, requireOwner, async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 50;
    const transfers = await stripe.transfers.list({ limit });

    res.json({
      payouts: transfers.data.map(transfer => ({
        id: transfer.id,
        amount: transfer.amount / 100,
        currency: transfer.currency,
        status: transfer.reversed ? 'reversed' : 'completed',
        destination: transfer.destination,
        description: transfer.description,
        created: transfer.created,
      })),
      total: transfers.data.length,
    });
  } catch (error) {
    console.error('Admin payouts error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// ERROR HANDLER
// ==========================================
app.use((err, req, res, next) => {
  console.error('Server error:', err);
  res.status(500).json({
    error: 'Internal server error',
    message: err.message,
  });
});

// ==========================================
// START SERVER
// ==========================================
app.listen(port, () => {
  console.log('╔══════════════════════════════════════════╗');
  console.log('║       VIELE API SERVER RUNNING           ║');
  console.log('╠══════════════════════════════════════════╣');
  console.log(`║  Port:     ${port}                          ║`);
  console.log(`║  Stripe:   ${process.env.STRIPE_SECRET_KEY ? '✅ Connected' : '❌ Missing'}            ║`);
  console.log(`║  Webhook:  ${process.env.STRIPE_WEBHOOK_SECRET ? '✅ Configured' : '⚠️  Dev mode'}        ║`);
  console.log(`║  Email:    ${process.env.RESEND_API_KEY ? '✅ Connected' : '❌ Missing'}            ║`);
  console.log('╚══════════════════════════════════════════╝');
  console.log('');
  console.log('Endpoints:');
  console.log('  POST /api/create-payment-intent  - Create a payment');
  console.log('  POST /api/confirm-payment        - Confirm payment succeeded');
  console.log('  POST /api/create-seller-account  - Create seller Stripe account');
  console.log('  POST /api/payout-seller          - Release funds to seller');
  console.log('  GET  /api/payout/:transferId     - Check payout status');
  console.log('  GET  /api/balance                - View platform balance');
  console.log('  GET  /api/transactions           - View transactions');
  console.log('  POST /api/webhook                - Stripe webhook endpoint');
  console.log('  GET  /api/admin/stats            - Admin dashboard stats');
  console.log('  GET  /api/admin/payments         - Admin payments list');
  console.log('  GET  /api/admin/payouts          - Admin payouts list');
  console.log('');
  console.log('Email Endpoints:');
  console.log('  POST /api/email/welcome          - Send welcome email');
  console.log('  POST /api/email/password-reset   - Send password reset');
  console.log('  POST /api/email/order-confirm    - Send order confirmation');
  console.log('  POST /api/email/seller-notify    - Send seller notification');
  console.log('  POST /api/email/payout-confirm   - Send payout confirmation');
  console.log('  GET  /api/email/status           - Check email service status');
});
