/**
 * YTA - Bachs Payment Gateway Controller (https://docs.bachs.io)
 * Integrates official Bachs Checkout Sessions, Webhooks & multi-currency processing
 */

const crypto = require('crypto');
const User = require('../model/user.model');

const BACHS_API_KEY = (process.env.BACHS_API_KEY || '').trim();
const DEFAULT_BACHS_BASE_URL = 'https://api.bachs.io/v1';
const rawBaseUrl = (process.env.BACHS_API_URL || '').trim().replace(/\/+$/, '');
const BACHS_BASE_URL = /^https?:\/\/.+/i.test(rawBaseUrl) ? rawBaseUrl : DEFAULT_BACHS_BASE_URL;

function safeErrorMessage(error, fallback = 'Payment service temporarily unavailable') {
  const msg = String(error?.message || fallback);
  if (/sk_live_|sk_test_|whsec_|Failed to parse URL/i.test(msg)) {
    return fallback;
  }
  return msg;
}

// Supported Bachs Currencies
const SUPPORTED_CURRENCIES = ['USD', 'NGN', 'KES', 'GHS', 'ZMW', 'UGX', 'TZS', 'RWF', 'XOF', 'XAF', 'MWK'];

const COURSE_KEYWORDS = [
  'course', 'playbook', 'track', 'roadmap', 'guide',
  'foundations', 'workshop', 'lab', 'atlas', 'method', 'sprint',
  'silentchannel', 'silentcast', 'channelpeak', 'channelops',
  'peakretention', 'clickmagnet', 'thumbclick', 'storyarc',
  'blueprint', 'mastery', '101', 'hack'
];

function inferItemType(itemType, itemName) {
  if (itemType && ['course', 'software', 'license', 'subscription'].includes(itemType)) {
    return itemType;
  }
  const lower = (itemName || '').toLowerCase();
  return COURSE_KEYWORDS.some(k => lower.includes(k)) ? 'course' : 'software';
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch (_) {
    return false;
  }
}

function verifyBachsWebhookSignature(req) {
  const secretRaw = process.env.BACHS_WEBHOOK_SECRET || '';
  if (!secretRaw.trim()) {
    return { configured: false, valid: true };
  }

  const secrets = secretRaw.split(',').map(s => s.trim()).filter(Boolean);
  const rawBody = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body || {});
  const sigV2 = req.headers['x-bachs-signature-v2'];
  const sigV1 = req.headers['x-bachs-signature'];
  const tsHeader = req.headers['x-bachs-timestamp'];

  let timestamp = tsHeader || '';
  const candidates = [];

  if (typeof sigV2 === 'string' && sigV2.trim()) {
    for (const part of sigV2.split(',')) {
      const [key, val] = part.trim().split('=');
      if (key === 't' && val) timestamp = val;
      if (key === 'v1' && val) candidates.push(val);
    }
  } else if (typeof sigV1 === 'string' && sigV1.trim()) {
    candidates.push(sigV1.trim());
  }

  if (!timestamp || candidates.length === 0) {
    return { configured: true, valid: false, reason: 'Missing Bachs signature headers' };
  }

  const signedPayload = `${timestamp}.${rawBody}`;
  for (const secret of secrets) {
    const expected = crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');
    if (candidates.some(sig => timingSafeHexEqual(expected, sig))) {
      return { configured: true, valid: true };
    }
  }

  return { configured: true, valid: false, reason: 'Signature mismatch' };
}

async function recordVerifiedPurchase({ email, itemId, itemName, itemType, amount, currency, checkoutId, reference }) {
  if (!email) return;
  const ref = checkoutId || reference;
  if (!ref) return;

  try {
    const purchaseRecord = {
      itemId: itemId || 'prod_' + Date.now(),
      itemName: itemName || 'YTA Product',
      itemType: inferItemType(itemType, itemName),
      price: Number(amount || 0),
      currency: (currency || 'USD').toUpperCase(),
      paymentMethod: 'Bachs Hosted Gateway',
      bacsReference: ref,
      purchasedAt: new Date()
    };

    await User.findOneAndUpdate(
      {
        email: email.toLowerCase().trim(),
        'purchases.bacsReference': { $ne: ref }
      },
      { $push: { purchases: purchaseRecord } },
      { new: true }
    );
  } catch (dbErr) {
    console.warn('Could not persist verified purchase to MongoDB:', dbErr.message);
  }
}

/**
 * Get Supported Currencies & Bachs Config
 * GET /api/payment/config
 */
exports.getConfig = (req, res) => {
  res.json({
    gateway: 'Bachs',
    defaultCurrency: 'USD',
    supportedCurrencies: SUPPORTED_CURRENCIES,
    documentation: 'https://docs.bachs.io'
  });
};

/**
 * Create Bachs Hosted Checkout Session
 * POST /api/payment/create-checkout
 * Body: { itemId, itemName, itemType, amount, currency, email, name, channelName, returnUrl }
 */
exports.createCheckoutSession = async (req, res) => {
  try {
    if (!BACHS_API_KEY) {
      return res.status(503).json({
        success: false,
        message: 'Payment gateway is not configured (missing BACHS_API_KEY).'
      });
    }

    const { itemId, itemName, itemType, amount, currency, email, name, channelName, returnUrl } = req.body;

    const selectedCurrency = currency && SUPPORTED_CURRENCIES.includes(currency.toUpperCase())
      ? currency.toUpperCase()
      : 'USD';

    const formattedAmount = Number(amount || 49).toFixed(2);

    // Dynamically resolve website URL so redirect works in local dev, Vercel, or custom domains
    let siteBaseUrl = returnUrl 
      || req.headers.origin 
      || (req.headers.referer ? new URL(req.headers.referer).origin : null)
      || process.env.APP_PUBLIC_URL 
      || 'http://localhost:3000';

    siteBaseUrl = siteBaseUrl.replace(/\/+$/, '');

    const success_url = `${siteBaseUrl}/?payment=success&item=${encodeURIComponent(itemName || 'YTA')}&amount=${formattedAmount}&currency=${selectedCurrency}`;
    const cancel_url = `${siteBaseUrl}/?payment=cancelled`;

    const payload = {
      pricing: {
        amount: formattedAmount,
        currency: selectedCurrency
      },
      customer: {
        email: email || 'customer@yta.com',
        name: name || channelName || 'YTA Creator'
      },
      metadata: {
        itemId: itemId || 'prod_' + Date.now(),
        itemName: itemName || 'YTA Product',
        itemType: itemType || 'software',
        channelName: channelName || ''
      },
      success_url,
      cancel_url
    };

    const bachsResponse = await fetch(`${BACHS_BASE_URL}/checkout-sessions`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${BACHS_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    const data = await bachsResponse.json();

    if (!bachsResponse.ok) {
      console.error('Bachs API Error:', data);
      return res.status(bachsResponse.status).json({
        success: false,
        message: data.detail || 'Failed to initialize Bachs checkout session',
        error: data
      });
    }

    // Persist order details via Bachs metadata; fulfilled once payment succeeds via verify-session or webhook
    return res.status(200).json({
      success: true,
      message: 'Bachs Checkout Session created successfully',
      checkout_id: data.checkout_id,
      checkout_url: data.checkout_url,
      amount: data.amount,
      currency: data.currency
    });
  } catch (error) {
    console.error('Bachs Checkout creation error:', error);
    return res.status(500).json({
      success: false,
      message: safeErrorMessage(error, 'Server error creating checkout session')
    });
  }
};

/**
 * Verify Bachs Payment Session
 * GET /api/payment/verify-session/:checkoutId
 */
exports.verifySession = async (req, res) => {
  try {
    if (!BACHS_API_KEY) {
      return res.status(503).json({ success: false, message: 'Payment gateway not configured.' });
    }

    const { checkoutId } = req.params;

    const response = await fetch(`${BACHS_BASE_URL}/checkout-sessions/${checkoutId}`, {
      headers: {
        'Authorization': `Bearer ${BACHS_API_KEY}`
      }
    });

    const data = await response.json();
    if (!response.ok) {
      return res.status(response.status).json({ success: false, message: data.detail });
    }

    const sessionStatus = (data.status || '').toLowerCase();
    const paymentStatus = (data.payment_status || data.charge?.status || '').toLowerCase();
    const isPaid = ['complete', 'completed', 'paid', 'succeeded'].includes(sessionStatus)
      || ['paid', 'succeeded'].includes(paymentStatus);

    if (isPaid) {
      const meta = data.metadata || data.charge?.meta || {};
      const email = data.customer?.email || data.customer_details?.email || data.charge?.customer?.email;
      await recordVerifiedPurchase({
        email,
        itemId: meta.itemId,
        itemName: meta.itemName,
        itemType: meta.itemType,
        amount: data.amount,
        currency: data.currency,
        checkoutId: data.checkout_id || checkoutId,
        reference: data.reference
      });
    }

    return res.status(200).json({
      success: true,
      paid: isPaid,
      session: data
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: safeErrorMessage(error) });
  }
};

/**
 * Bachs Webhook Endpoint
 * POST /api/payment/webhook
 * Handles events: collection.succeeded, checkout.completed (plus legacy aliases)
 */
exports.handleWebhook = async (req, res) => {
  try {
    const sigCheck = verifyBachsWebhookSignature(req);
    if (!sigCheck.valid) {
      console.warn('[Bachs Webhook] Rejected invalid signature:', sigCheck.reason);
      return res.status(401).json({ success: false, message: sigCheck.reason });
    }
    if (!sigCheck.configured) {
      console.warn('[Bachs Webhook] BACHS_WEBHOOK_SECRET not set; skipping signature check.');
    }

    const event = req.body || {};
    const eventType = event.type || event.event_type || 'unknown';
    const sessionData = event.data || {};

    console.log(`[Bachs Webhook] Received event: ${eventType}`, {
      eventId: event.id || null,
      checkoutId: sessionData.checkout_id || sessionData.id || null,
      chargeId: sessionData.charge_id || null
    });

    const successEvents = [
      'collection.succeeded',
      'checkout.completed',
      'checkout_session.completed',
      'charge.successful'
    ];

    if (successEvents.includes(eventType)) {
      const chargeStatus = (sessionData.status || '').toLowerCase();
      // If event is collection.succeeded or checkout.completed with non-failed status, fulfill order
      if (!chargeStatus || !['failed', 'cancelled', 'canceled', 'expired'].includes(chargeStatus)) {
        const customerEmail = sessionData.customer?.email || sessionData.customer_details?.email;
        const metadata = sessionData.metadata || sessionData.meta || {};
        await recordVerifiedPurchase({
          email: customerEmail,
          itemId: metadata.itemId,
          itemName: metadata.itemName,
          itemType: metadata.itemType,
          amount: sessionData.amount,
          currency: sessionData.currency,
          checkoutId: sessionData.checkout_id || sessionData.id,
          reference: sessionData.reference || sessionData.charge_id || event.id
        });
        console.log(`[Bachs Webhook] Fulfilled purchase for ${customerEmail || 'guest'} - Item: ${metadata.itemName || 'YTA Product'}`);
      }
    }

    return res.status(200).json({ received: true });
  } catch (error) {
    console.error('[Bachs Webhook] Error:', error);
    return res.status(400).json({ error: error.message });
  }
};
