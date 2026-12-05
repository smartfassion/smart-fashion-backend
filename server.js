const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '200kb' }));

const PORT = process.env.PORT || 10000;
const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN || 'https://smartfassion.github.io';
const BUSINESS_KORO_BASE = 'https://api.businesskoro.com/api/v1/storefront';

const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '')
  .split(',').map(v => v.trim().toLowerCase()).filter(Boolean);

const ADMIN_PHONES = (process.env.ADMIN_PHONES || '')
  .split(',').map(v => v.trim()).filter(Boolean);

app.use(cors({
  origin: FRONTEND_ORIGIN.split(',').map(v => v.trim()),
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));
app.options('*', cors());

if (!admin.apps.length) {
  const privateKey = (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n');

  if (process.env.FIREBASE_PROJECT_ID &&
      process.env.FIREBASE_CLIENT_EMAIL && privateKey) {
    try {
      admin.initializeApp({
        credential: admin.credential.cert({
          projectId: process.env.FIREBASE_PROJECT_ID,
          clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
          privateKey
        })
      });
      console.log('Firebase Admin initialized');
    } catch (e) {
      console.error('Firebase initialization error:', e);
    }
  } else {
    console.error('Firebase Admin environment variables are missing');
  }
}

const db = () => admin.firestore();
const serverTime = () => admin.firestore.FieldValue.serverTimestamp();

const FRONTEND_URL = process.env.FRONTEND_URL || 'https://smartfassion.github.io/smart-fashion-backend/';

async function sendAdminPush(title, body, data = {}) {
  if (!admin.apps.length) return;
  try {
    const snapshot = await db().collection('adminPushTokens').get();
    const jobs = snapshot.docs.map(async doc => {
      const token = doc.data().token;
      if (!token) return;
      try {
        await admin.messaging().send({
          token,
          notification: { title, body },
          data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)])),
          webpush: {
            notification: {
              title,
              body,
              icon: FRONTEND_URL + 'icon-192.png',
              badge: FRONTEND_URL + 'icon-192.png',
              tag: data.type || 'smart-fashion-update',
              renotify: true
            },
            fcmOptions: { link: data.url || FRONTEND_URL }
          }
        });
      } catch (error) {
        const code = error.code || '';
        if (code.includes('registration-token-not-registered') ||
            code.includes('invalid-registration-token')) {
          await doc.ref.delete().catch(() => {});
        } else {
          console.error('Push send failed:', code, error.message);
        }
      }
    });
    await Promise.all(jobs);
  } catch (error) {
    console.error('Admin push error:', error.message);
  }
}

async function trackNewBusinessKoroProducts(rows) {
  const ids = [...new Set(rows.map(p => productId(p)).filter(Boolean))];
  if (!ids.length || !admin.apps.length) return;
  const ref = db().collection('system').doc('productWatch');
  try {
    const newlyAdded = await db().runTransaction(async transaction => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) {
        transaction.set(ref, { knownProductIds: ids.slice(-5000), updatedAt: serverTime() });
        return [];
      }
      const known = new Set((snapshot.data().knownProductIds || []).map(String));
      const added = rows.filter(p => {
        const id = productId(p);
        return id && !known.has(id);
      }).map(p => ({
        id: productId(p),
        name: String(p.name || p.title || p.productName || 'নতুন পণ্য')
      }));
      transaction.set(ref, {
        knownProductIds: [...new Set([...known, ...ids])].slice(-5000),
        updatedAt: serverTime()
      }, { merge: true });
      return added;
    });
    if (newlyAdded.length) {
      const names = newlyAdded.slice(0, 3).map(p => p.name).join(', ');
      const extra = newlyAdded.length > 3 ? 'সহ আরও ' + (newlyAdded.length - 3) + 'টি' : '';
      await sendAdminPush(
        '🆕 নতুন পণ্য যোগ হয়েছে',
        names + extra + ' — ওয়েবসাইটে দেখে নিন।',
        { type: 'new_product', url: FRONTEND_URL, productIds: newlyAdded.map(p => p.id).join(',') }
      );
    }
  } catch (error) {
    console.error('Product watch error:', error.message);
  }
}

// Only these explicitly listed Dhaka City selections qualify for the Tk 70 rate.
// Every other valid district/upazila/thana selection is charged Tk 130.
const DHAKA_CITY_CODES = new Set([
  'city:uttara', 'city:mirpur', 'city:pallabi', 'city:kafrul',
  'city:gulshan', 'city:banani', 'city:badda', 'city:rampura',
  'city:khilkhet', 'city:tejgaon', 'city:mohammadpur', 'city:adabor',
  'city:dhanmondi', 'city:kalabagan', 'city:hatirjheel', 'city:motijheel',
  'city:paltan', 'city:shahbagh', 'city:ramna', 'city:lalbagh',
  'city:wari', 'city:sutrapur', 'city:jatrabari', 'city:khilgaon',
  'city:sabujbagh', 'city:kamrangirchar', 'city:shyampur', 'city:kotwali',
  'city:demra'
]);

function normalizeBangla(value) {
  return String(value || '').trim().toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[য়]/g, 'য়');
}

function calculateDelivery(district, thanaCode) {
  const isDhakaCity = normalizeBangla(district) === 'ঢাকা' &&
    DHAKA_CITY_CODES.has(String(thanaCode || '').trim());
  return {
    deliveryArea: isDhakaCity ? 'inside_dhaka' : 'outside_dhaka',
    deliveryCharge: isDhakaCity ? 70 : 130
  };
}

function businessHeaders() {
  return {
    'Content-Type': 'application/json',
    'x-api-key': process.env.BUSINESS_KORO_API_KEY || '',
    'x-domain': process.env.BUSINESS_KORO_DOMAIN || ''
  };
}

async function requireAdmin(req, res, next) {
  try {
    if (!admin.apps.length) {
      return res.status(503).json({ success: false, message: 'Firebase Admin is not configured' });
    }

    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, message: 'Login required' });
    }

    const decoded = await admin.auth().verifyIdToken(header.slice(7));
    const email = (decoded.email || '').toLowerCase();
    const phone = decoded.phone_number || '';

    const approvedEmail = decoded.email_verified === true && ADMIN_EMAILS.includes(email);
    const approvedPhone = phone && ADMIN_PHONES.includes(phone);

    if (!approvedEmail && !approvedPhone) {
      return res.status(403).json({
        success: false,
        message: 'অনুমোদিত ও verified Admin Gmail দিয়ে প্রবেশ করুন।'
      });
    }

    req.adminUser = {
      uid: decoded.uid,
      email,
      phone,
      loginType: approvedPhone ? 'phone' : 'email'
    };
    next();
  } catch (e) {
    console.error('Admin authentication:', e.message);
    res.status(401).json({ success: false, message: 'Invalid or expired login' });
  }
}

app.get('/', (req, res) => {
  res.json({
    success: true,
    message: 'Smart Fashion & Gadgets API',
    health: '/api/health',
    products: '/api/products',
    publicEvents: '/api/events/active',
    firebase: admin.apps.length > 0
  });
});

app.get('/api/health', (req, res) => {
  res.json({
    success: true,
    message: 'Smart Fashion & Gadgets API',
    firebase: admin.apps.length > 0
  });
});

app.get('/api/admin/me', requireAdmin, (req, res) => {
  res.json({ success: true, admin: req.adminUser });
});

app.post('/api/admin/push-token', requireAdmin, async (req, res) => {
  try {
    const token = String(req.body.token || '').trim();
    if (!token || token.length > 4096) {
      return res.status(400).json({ success: false, message: 'Push token সঠিক নয়।' });
    }
    const tokenId = crypto.createHash('sha256').update(token).digest('hex');
    await db().collection('adminPushTokens').doc(tokenId).set({
      token,
      uid: req.adminUser.uid,
      email: req.adminUser.email || '',
      updatedAt: serverTime()
    }, { merge: true });
    res.json({ success: true, message: 'Push token সংরক্ষণ হয়েছে।' });
  } catch (error) {
    console.error('Save push token:', error.message);
    res.status(500).json({ success: false, message: 'Push token সংরক্ষণ হয়নি।' });
  }
});

function getProductRows(result) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result.data)) return result.data;
  if (Array.isArray(result.products)) return result.products;
  if (Array.isArray(result.data?.products)) return result.data.products;
  if (Array.isArray(result.data?.items)) return result.data.items;
  if (Array.isArray(result.items)) return result.items;
  return [];
}

function productId(p) {
  return String(p.id ?? p._id ?? p.productId ?? p.product_id ?? '');
}

function baseProductPrice(p) {
  return Number(p.price ?? p.suggestedPrice ?? p.sellingPrice ?? 0);
}

function eventIsActive(event, now = Date.now()) {
  const start = new Date(event.startsAt).getTime();
  const end = new Date(event.endsAt).getTime();
  return event.enabled === true &&
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    now >= start && now < end;
}

async function getProductsWithPrices() {
  if (!process.env.BUSINESS_KORO_API_KEY || !process.env.BUSINESS_KORO_DOMAIN) {
    throw new Error('Missing BUSINESS_KORO_API_KEY or BUSINESS_KORO_DOMAIN');
  }

  const response = await fetch(`${BUSINESS_KORO_BASE}/products`, {
    method: 'GET',
    headers: businessHeaders()
  });

  const body = await response.text();
  let result;

  try {
    result = JSON.parse(body);
  } catch {
    throw new Error(`Business Koro returned invalid JSON. HTTP ${response.status}`);
  }

  if (!response.ok) {
    throw new Error(`Business Koro HTTP ${response.status}: ${body.slice(0, 300)}`);
  }

  const rows = getProductRows(result);
  if (!rows.length) throw new Error('No product array found in Business Koro response');

  const [priceSnapshot, eventSnapshot] = await Promise.all([
    db().collection('priceOverrides').get(),
    db().collection('discountEvents').get()
  ]);

  const overrides = {};
  priceSnapshot.forEach(doc => { overrides[doc.id] = doc.data(); });

  const events = eventSnapshot.docs.map(doc => ({
    id: doc.id,
    ...doc.data()
  }));

  const now = Date.now();

  return rows.map(p => {
    const id = productId(p);
    const override = overrides[id] || {};
    const sourcePrice = baseProductPrice(p);

    const originalPrice = Number(override.originalPrice ?? sourcePrice);
    const salePrice = Number(override.salePrice ?? override.price ?? sourcePrice);

    const matchingEvents = events
      .filter(e => Array.isArray(e.productIds) &&
        e.productIds.includes(id) && eventIsActive(e, now))
      .sort((a, b) => new Date(b.startsAt) - new Date(a.startsAt));

    const activeEvent = matchingEvents[0] || null;
    const eventPrice = activeEvent ? Number(activeEvent.discountPrice) : null;
    const validEventPrice = activeEvent && Number.isFinite(eventPrice) &&
      eventPrice >= 0 && eventPrice < salePrice;
    const effectivePrice = validEventPrice ? eventPrice : salePrice;

    return {
      ...p,
      id,
      originalPrice,
      salePrice,
      price: effectivePrice,
      activeEvent: validEventPrice ? {
        id: activeEvent.id,
        name: activeEvent.name,
        startsAt: activeEvent.startsAt,
        endsAt: activeEvent.endsAt
      } : null
    };
  });
}

app.get('/api/products', async (req, res) => {
  try {
    const rows = await getProductsWithPrices();
    trackNewBusinessKoroProducts(rows).catch(error => console.error('Product notification:', error.message));
    res.json({ success: true, data: rows });
  } catch (e) {
    console.error('Products error:', e);
    res.status(500).json({ success: false, message: 'Products could not be loaded' });
  }
});

// Public: return only enabled events that have not ended.
// No admin identity, creator, or internal Firestore fields are exposed.
app.get('/api/events/active', async (req, res) => {
  try {
    if (!admin.apps.length) {
      return res.status(503).json({ success: false, message: 'Event service is not configured' });
    }

    const snapshot = await db().collection('discountEvents')
      .where('enabled', '==', true)
      .get();

    const now = Date.now();
    const events = snapshot.docs.map(doc => {
      const data = doc.data() || {};
      const start = new Date(data.startsAt).getTime();
      const end = new Date(data.endsAt).getTime();

      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= now) return null;
      if (typeof data.name !== 'string' || !Array.isArray(data.productIds)) return null;

      const discountPrice = Number(data.discountPrice);
      if (!Number.isFinite(discountPrice) || discountPrice < 0) return null;

      return {
        id: doc.id,
        name: data.name,
        discountPrice,
        startsAt: data.startsAt,
        endsAt: data.endsAt,
        productIds: data.productIds.map(String)
      };
    }).filter(Boolean);

    events.sort((a, b) => new Date(a.startsAt) - new Date(b.startsAt));
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, events });
  } catch (e) {
    console.error('Public event list:', e);
    res.status(500).json({ success: false, message: 'ইভেন্ট লোড করা যায়নি।' });
  }
});

// Admin: save regular original price and sale price.
// Old clients sending {price} remain supported.
app.patch('/api/products/:id/price', requireAdmin, async (req, res) => {
  try {
    const id = String(req.params.id || '').trim();
    const hasOld = req.body.originalPrice !== undefined;
    const hasSale = req.body.salePrice !== undefined;
    const oldPrice = Number(req.body.originalPrice);
    const newSalePrice = Number(req.body.salePrice);
    const legacyPrice = Number(req.body.price);

    if (!id) {
      return res.status(400).json({ success: false, message: 'Product ID missing' });
    }

    let data = {};
    if (hasOld || hasSale) {
      if (!Number.isFinite(oldPrice) || oldPrice < 0 ||
          !Number.isFinite(newSalePrice) || newSalePrice < 0) {
        return res.status(400).json({ success: false, message: 'দুইটি সঠিক দাম লিখুন।' });
      }
      data = { originalPrice: oldPrice, salePrice: newSalePrice };
    } else {
      if (!Number.isFinite(legacyPrice) || legacyPrice < 0) {
        return res.status(400).json({ success: false, message: 'Enter a valid price' });
      }
      data = { salePrice: legacyPrice, price: legacyPrice };
    }

    await db().collection('priceOverrides').doc(id).set({
      ...data,
      updatedAt: serverTime(),
      updatedBy: req.adminUser.uid
    }, { merge: true });

    res.json({ success: true, productId: id, ...data });
  } catch (e) {
    console.error('Price update:', e);
    res.status(500).json({ success: false, message: 'দাম সংরক্ষণ করা যায়নি।' });
  }
});

// Admin: list discount events
app.get('/api/admin/events', requireAdmin, async (req, res) => {
  try {
    const snapshot = await db().collection('discountEvents').get();
    const events = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    events.sort((a, b) => new Date(b.startsAt) - new Date(a.startsAt));
    res.json({ success: true, events });
  } catch (e) {
    console.error('Event list:', e);
    res.status(500).json({ success: false, message: 'ইভেন্ট লোড করা যায়নি।' });
  }
});

// Admin: create discount event
app.post('/api/admin/events', requireAdmin, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const discountPrice = Number(req.body.discountPrice);
    const startsAt = String(req.body.startsAt || '');
    const endsAt = String(req.body.endsAt || '');
    const productIds = [...new Set(
      (Array.isArray(req.body.productIds) ? req.body.productIds : [])
        .map(x => String(x).trim()).filter(Boolean)
    )];

    const startMs = new Date(startsAt).getTime();
    const endMs = new Date(endsAt).getTime();

    if (!name || name.length > 100 || !Number.isFinite(discountPrice) ||
        discountPrice < 0 || !Number.isFinite(startMs) || !Number.isFinite(endMs) ||
        endMs <= startMs || !productIds.length || productIds.length > 100) {
      return res.status(400).json({ success: false, message: 'ইভেন্টের নাম, দাম, পণ্য ও সঠিক সময় দিন।' });
    }

    const products = await getProductsWithPrices();
    const validIds = new Set(products.map(p => p.id));
    if (productIds.some(id => !validIds.has(id))) {
      return res.status(400).json({ success: false, message: 'নির্বাচিত পণ্যের মধ্যে অকার্যকর পণ্য আছে।' });
    }

    const doc = await db().collection('discountEvents').add({
      name,
      discountPrice,
      startsAt: new Date(startMs).toISOString(),
      endsAt: new Date(endMs).toISOString(),
      productIds,
      enabled: req.body.enabled !== false,
      createdAt: serverTime(),
      createdBy: req.adminUser.uid,
      updatedAt: serverTime()
    });

    res.status(201).json({ success: true, eventId: doc.id });
  } catch (e) {
    console.error('Create event:', e);
    res.status(500).json({ success: false, message: 'ইভেন্ট তৈরি করা যায়নি।' });
  }
});

// Admin: enable/disable event or edit its fields
app.patch('/api/admin/events/:id', requireAdmin, async (req, res) => {
  try {
    const ref = db().collection('discountEvents').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ success: false, message: 'ইভেন্ট পাওয়া যায়নি।' });

    const update = { updatedAt: serverTime(), updatedBy: req.adminUser.uid };
    if (req.body.enabled !== undefined) update.enabled = req.body.enabled === true;

    if (req.body.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name || name.length > 100) return res.status(400).json({ success: false, message: 'ইভেন্টের নাম সঠিক নয়।' });
      update.name = name;
    }

    if (req.body.discountPrice !== undefined) {
      const price = Number(req.body.discountPrice);
      if (!Number.isFinite(price) || price < 0) return res.status(400).json({ success: false, message: 'ইভেন্টের দাম সঠিক নয়।' });
      update.discountPrice = price;
    }

    if (req.body.startsAt !== undefined) {
      const t = new Date(req.body.startsAt).getTime();
      if (!Number.isFinite(t)) return res.status(400).json({ success: false, message: 'শুরুর সময় সঠিক নয়।' });
      update.startsAt = new Date(t).toISOString();
    }

    if (req.body.endsAt !== undefined) {
      const t = new Date(req.body.endsAt).getTime();
      if (!Number.isFinite(t)) return res.status(400).json({ success: false, message: 'শেষের সময় সঠিক নয়।' });
      update.endsAt = new Date(t).toISOString();
    }

    if (update.startsAt || update.endsAt) {
      const current = doc.data();
      const start = new Date(update.startsAt || current.startsAt).getTime();
      const end = new Date(update.endsAt || current.endsAt).getTime();
      if (end <= start) return res.status(400).json({ success: false, message: 'শেষের সময় শুরুর পরে হতে হবে।' });
    }

    await ref.update(update);
    res.json({ success: true, message: 'ইভেন্ট আপডেট হয়েছে।' });
  } catch (e) {
    console.error('Update event:', e);
    res.status(500).json({ success: false, message: 'ইভেন্ট আপডেট হয়নি।' });
  }
});

// Customer order: server calculates product prices AND delivery charge.
app.post('/api/orders', async (req, res) => {
  try {
    if (!admin.apps.length) {
      return res.status(503).json({ success: false, message: 'Order service is not configured' });
    }

    const name = String(req.body.name || '').trim();
    const phone = String(req.body.phone || '').trim();
    const address = String(req.body.address || '').trim();
    const division = String(req.body.division || '').trim();
    const district = String(req.body.district || '').trim();
    const thanaCode = String(req.body.thanaCode || '').trim();
    const items = req.body.items;

    if (!name || name.length > 100 || !phone || phone.length > 25 ||
        !address || address.length > 500 || !division || !district || !thanaCode) {
      return res.status(400).json({ success: false, message: 'নাম, ফোন, বিভাগ, জেলা, উপজেলা/থানা ও সম্পূর্ণ ঠিকানা সঠিকভাবে দিন।' });
    }

    // Reject a fake city code attached to a non-Dhaka division/district.
    if (thanaCode.startsWith('city:') &&
        (normalizeBangla(division) !== 'ঢাকা' || normalizeBangla(district) !== 'ঢাকা' ||
         !DHAKA_CITY_CODES.has(thanaCode))) {
      return res.status(400).json({ success: false, message: 'ঢাকা সিটির ঠিকানা যাচাই করা যায়নি। আবার এলাকা নির্বাচন করুন।' });
    }

    if (!Array.isArray(items) || items.length < 1 || items.length > 30) {
      return res.status(400).json({ success: false, message: 'অর্ডারের পণ্য সঠিক নয়।' });
    }

    const products = await getProductsWithPrices();
    const orderItems = [];
    let subtotal = 0;

    for (const item of items) {
      const id = String(item.id || '');
      const qty = Number(item.qty);
      const product = products.find(p => p.id === id);

      if (!product || !Number.isInteger(qty) || qty < 1 || qty > 50) {
        return res.status(400).json({ success: false, message: 'পণ্য বা পরিমাণ সঠিক নয়।' });
      }

      const stockQty = Number(product.stockQuantity ?? product.stock ?? 1);
      if (product.inStock === false || product.isAvailable === false ||
          (Number.isFinite(stockQty) && stockQty <= 0)) {
        return res.status(400).json({ success: false, message: `${product.name || 'পণ্য'} স্টকে নেই।` });
      }

      const price = Number(product.price);
      if (!Number.isFinite(price) || price < 0) {
        return res.status(400).json({ success: false, message: 'পণ্যের দাম যাচাই করা যায়নি।' });
      }

      const lineTotal = price * qty;
      subtotal += lineTotal;
      orderItems.push({
        productId: id,
        name: String(product.name || product.title || 'পণ্য'),
        price,
        quantity: qty,
        lineTotal,
        eventName: product.activeEvent?.name || null
      });
    }

    // Do NOT trust req.body.deliveryArea or any client-sent delivery fee.
    const { deliveryArea, deliveryCharge } = calculateDelivery(district, thanaCode);
    const total = subtotal + deliveryCharge;

    const order = {
      customer: { name, phone, address },
      division,
      district,
      thanaCode,
      deliveryArea,
      items: orderItems,
      subtotal,
      deliveryCharge,
      total,
      paymentMethod: 'Cash on Delivery',
      status: 'নতুন',
      createdAt: serverTime()
    };

    const doc = await db().collection('orders').add(order);
    sendAdminPush(
      '🔔 নতুন অর্ডার এসেছে',
      'Order ID: ' + doc.id + ' | ' + name + ' | মোট ' + total + ' টাকা',
      { type: 'new_order', orderId: doc.id, url: FRONTEND_URL + '#admin' }
    ).catch(error => console.error('Order push:', error.message));
    res.status(201).json({
      success: true,
      message: 'অর্ডার গ্রহণ করা হয়েছে।',
      orderId: doc.id,
      subtotal,
      deliveryCharge,
      total
    });
  } catch (e) {
    console.error('Order error:', e);
    res.status(500).json({ success: false, message: 'অর্ডার জমা হয়নি। আবার চেষ্টা করুন।' });
  }
});

// Admin: orders
app.get('/api/admin/orders', requireAdmin, async (req, res) => {
  try {
    const snapshot = await db().collection('orders').orderBy('createdAt', 'desc').limit(100).get();
    const orders = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json({ success: true, orders });
  } catch (e) {
    console.error('Get orders:', e);
    res.status(500).json({ success: false, message: 'অর্ডার লোড করা যায়নি।' });
  }
});

const CANCEL_UNDO_MS = 10 * 60 * 1000;

app.patch('/api/admin/orders/:id/status', requireAdmin, async (req, res) => {
  try {
    const status = String(req.body.status || '');
    const allowed = ['নতুন', 'নিশ্চিত', 'প্রসেসিং', 'পাঠানো হয়েছে', 'সম্পন্ন', 'বাতিল'];
    if (!allowed.includes(status)) return res.status(400).json({ success: false, message: 'সঠিক অর্ডার স্ট্যাটাস দিন।' });

    const ref = db().collection('orders').doc(req.params.id);
    const result = await db().runTransaction(async transaction => {
      const doc = await transaction.get(ref);
      if (!doc.exists) return { missing: true };
      const current = doc.data() || {};
      if (current.status === 'বাতিল' && status !== 'বাতিল') {
        return { blocked: true };
      }
      if (status === 'বাতিল' && current.status !== 'বাতিল') {
        const now = Date.now();
        transaction.update(ref, {
          status,
          previousStatusAfterCancel: current.status || 'নতুন',
          cancelledAtMs: now,
          cancellationUndoUntilMs: now + CANCEL_UNDO_MS,
          updatedAt: serverTime(),
          updatedBy: req.adminUser.uid
        });
      } else {
        transaction.update(ref, {
          status,
          updatedAt: serverTime(),
          updatedBy: req.adminUser.uid
        });
      }
      return { ok: true };
    });

    if (result.missing) return res.status(404).json({ success: false, message: 'অর্ডার পাওয়া যায়নি।' });
    if (result.blocked) return res.status(409).json({ success: false, message: 'বাতিল অর্ডার শুধু ১০ মিনিটের মধ্যে Undo করা যাবে।' });
    res.json({ success: true, message: status === 'বাতিল' ? 'অর্ডার বাতিল হয়েছে। ১০ মিনিটের মধ্যে Undo করা যাবে।' : 'স্ট্যাটাস আপডেট হয়েছে।' });
  } catch (e) {
    console.error('Order status:', e);
    res.status(500).json({ success: false, message: 'স্ট্যাটাস আপডেট হয়নি।' });
  }
});

app.post('/api/admin/orders/:id/undo-cancel', requireAdmin, async (req, res) => {
  try {
    const ref = db().collection('orders').doc(req.params.id);
    const result = await db().runTransaction(async transaction => {
      const doc = await transaction.get(ref);
      if (!doc.exists) return { missing: true };
      const order = doc.data() || {};
      if (order.status !== 'বাতিল') return { invalid: true };
      const deadline = Number(order.cancellationUndoUntilMs || 0);
      if (!deadline || Date.now() > deadline) return { expired: true };

      const restoredStatus = String(order.previousStatusAfterCancel || 'নতুন');
      transaction.update(ref, {
        status: restoredStatus,
        cancellationUndoneAt: serverTime(),
        cancellationUndoneBy: req.adminUser.uid,
        updatedAt: serverTime(),
        updatedBy: req.adminUser.uid,
        previousStatusAfterCancel: admin.firestore.FieldValue.delete(),
        cancelledAtMs: admin.firestore.FieldValue.delete(),
        cancellationUndoUntilMs: admin.firestore.FieldValue.delete()
      });
      return { restoredStatus };
    });

    if (result.missing) return res.status(404).json({ success: false, message: 'অর্ডার পাওয়া যায়নি।' });
    if (result.invalid) return res.status(409).json({ success: false, message: 'এই অর্ডারটি বাতিল অবস্থায় নেই।' });
    if (result.expired) return res.status(410).json({ success: false, message: '১০ মিনিট পার হয়ে গেছে। বাতিল আর Undo করা যাবে না।' });
    res.json({ success: true, message: 'অর্ডার আগের স্ট্যাটাসে ফিরেছে।', status: result.restoredStatus });
  } catch (e) {
    console.error('Undo cancellation:', e);
    res.status(500).json({ success: false, message: 'বাতিল Undo করা যায়নি।' });
  }
});

app.use((req, res) => {
  res.status(404).json({ success: false, message: 'API route not found' });
});

app.listen(PORT, () => {
  console.log(`Smart Fashion & Gadgets server running on port ${PORT}`);
});
