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
  'https://www.viele.store',         // Production custom domain
  'https://viele-store.vercel.app',  // Production Vercel
  'https://viele-store-f40hheqny-vielestoreonline-8278s-projects.vercel.app',
];

app.use(cors({
  origin: function(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      console.log('Blocked origin:', origin);
      callback(null, true); // Allow all for now during development
    }
  },
  credentials: true,
}));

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
app.post('/api/payout-seller', authenticate, async (req, res) => {
  try {
    const { sellerStripeAccountId, amount, orderId, description } = req.body;

    if (!sellerStripeAccountId || !amount) {
      return res.status(400).json({
        error: 'sellerStripeAccountId and amount are required',
      });
    }

    // The payout can only go to the CONNECTED ACCOUNT OWNED BY THE CALLER
    const callerDoc = await firestoreDb.collection('users').doc(req.user.uid).get();
    const callerAccountId = callerDoc.data()?.stripeAccountId;
    if (!callerAccountId || callerAccountId !== sellerStripeAccountId) {
      return res.status(403).json({ error: 'Payouts are only permitted to your own connected account' });
    }

    // Create a transfer to the seller's connected account
    const transfer = await stripe.transfers.create({
      amount: Math.round(amount * 100), // Convert to pence/cents
      currency: 'gbp',
      destination: sellerStripeAccountId,
      metadata: {
        orderId: orderId || '',
        description: description || 'Seller payout',
      },
    });

    console.log(`Payout to seller: £${amount} → ${sellerStripeAccountId}`);

    res.json({
      transferId: transfer.id,
      amount: amount,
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
app.get('/api/payout/:transferId', async (req, res) => {
  try {
    const { transferId } = req.params;
    const transfer = await stripe.transfers.retrieve(transferId);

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

// ==========================================
// ORDER CHECKOUT (buyer pays via hosted Stripe Checkout)
// ==========================================
// Line items are built SERVER-SIDE from the Firestore order, so the buyer
// can never tamper with amounts. Money lands in the platform account (escrow).
app.post('/api/checkout-order', authenticate, async (req, res) => {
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

    const frontendUrl = process.env.FRONTEND_URL || 'https://www.viele.store';
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: lineItems,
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
app.post('/api/refund-order', authenticate, requireOwner, async (req, res) => {
  try {
    const { orderId } = req.body;
    if (!orderId) return res.status(400).json({ error: 'orderId is required' });
    if (!firestoreDb) return res.status(500).json({ error: 'Database not configured' });

    const snap = await firestoreDb.collection('orders').doc(orderId).get();
    if (!snap.exists) return res.status(404).json({ error: 'Order not found' });
    const order = snap.data();

    if (!order.stripePaymentIntentId) {
      return res.status(400).json({ error: 'No payment found for this order' });
    }
    if (order.returnStatus === 'refunded') {
      return res.status(400).json({ error: 'This order has already been refunded' });
    }

    const refund = await stripe.refunds.create({
      payment_intent: order.stripePaymentIntentId,
    });

    await snap.ref.set({
      returnStatus: 'refunded',
      refundedAt: new Date().toISOString(),
      stripeRefundId: refund.id,
    }, { merge: true });

    console.log(`Refund issued for order ${orderId}: ${refund.id} (£${refund.amount / 100})`);
    res.json({ refundId: refund.id, status: refund.status, amount: refund.amount / 100 });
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
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price, quantity: 1 }],
      customer_email: email,
      client_reference_id: uid,
      metadata: { uid, tier },
      subscription_data: { metadata: { uid, tier } },
      success_url: `${frontendUrl}/seller?subscribed=1`,
      cancel_url: `${frontendUrl}/seller`,
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error('Checkout session error:', err.message, '| type:', err.type, '| code:', err.code, '| cause:', err.cause?.message || err.cause);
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
        await orderRef.set({
          // Payment received — the SELLER manually confirms the order from their dashboard
          status: 'paid',
          stripeSessionId: session.id,
          stripePaymentIntentId: session.payment_intent,
          paidAt: new Date().toISOString(),
        }, { merge: true });
        console.log(`Order payment completed: ${session.metadata.orderId}`);

        // Best-effort confirmation email
        try {
          const orderSnap = await orderRef.get();
          const order = orderSnap.data();
          if (order?.buyerEmail) {
            await emailService.sendOrderConfirmationEmail({
              to: order.buyerEmail,
              name: order.shippingAddress?.fullName || 'there',
              orderId: session.metadata.orderId,
              items: (order.items || []).map((i) => ({
                image: i.product?.image || '',
                name: i.product?.name || 'Product',
                quantity: i.quantity || 1,
                price: i.product?.price || 0,
              })),
              total: order.total || 0,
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
app.get('/api/balance', async (req, res) => {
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
app.get('/api/transactions', async (req, res) => {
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
app.post('/api/email/welcome', async (req, res) => {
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
app.post('/api/email/password-reset', async (req, res) => {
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
app.post('/api/email/order-confirmation', async (req, res) => {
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
app.post('/api/email/seller-notification', async (req, res) => {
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
app.post('/api/email/payout-confirmation', async (req, res) => {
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
app.get('/api/admin/stats', async (req, res) => {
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
app.get('/api/admin/payments', async (req, res) => {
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
app.get('/api/admin/payouts', async (req, res) => {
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
