
const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');

const app = express();

app.use(express.json({ limit: '200kb' }));

const PORT = process.env.PORT || 10000;

const FRONTEND_ORIGIN =
  process.env.FRONTEND_ORIGIN ||
  'https://smartfassion.github.io';

const BUSINESS_KORO_BASE =
  'https://api.businesskoro.com/api/v1/storefront';

const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '')
  .split(',')
  .map(v => v.trim().toLowerCase())
  .filter(Boolean);

const ADMIN_PHONES = (process.env.ADMIN_PHONES || '')
  .split(',')
  .map(v => v.trim())
  .filter(Boolean);

// CORS
app.use(cors({
  origin: FRONTEND_ORIGIN,
  methods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.options('*', cors());

// FIREBASE ADMIN INITIALIZATION
if (!admin.apps.length) {
  const privateKey = (process.env.FIREBASE_PRIVATE_KEY || '')
    .replace(/\\n/g, '\n');

  if (
    process.env.FIREBASE_PROJECT_ID &&
    process.env.FIREBASE_CLIENT_EMAIL &&
    privateKey
  ) {
    try {
      admin.initializeApp({
        credential: admin.credential.cert({
          projectId: process.env.FIREBASE_PROJECT_ID,
          clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
          privateKey
        })
      });

      console.log('Firebase Admin initialized successfully');
    } catch (error) {
      console.error('Firebase initialization error:', error);
    }
  } else {
    console.error('Firebase Admin environment variables are missing');
  }
}

const db = () => admin.firestore();

// BUSINESS KORO HEADERS
function businessHeaders() {
  return {
    'Content-Type': 'application/json',
    'x-api-key': process.env.BUSINESS_KORO_API_KEY || '',
    'x-domain': process.env.BUSINESS_KORO_DOMAIN || ''
  };
}

// ADMIN AUTHENTICATION
async function requireAdmin(req, res, next) {
  try {
    if (!admin.apps.length) {
      return res.status(503).json({
        success: false,
        message: 'Firebase Admin is not configured'
      });
    }

    const header = req.headers.authorization || '';

    if (!header.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        message: 'Login required'
      });
    }

    const decoded = await admin.auth()
      .verifyIdToken(header.slice(7));

    const email = (decoded.email || '').toLowerCase();
    const phone = decoded.phone_number || '';

    const approvedEmail =
      decoded.email_verified === true &&
      ADMIN_EMAILS.includes(email);

    const approvedPhone =
      phone && ADMIN_PHONES.includes(phone);

    if (!approvedEmail && !approvedPhone) {
      return res.status(403).json({
        success: false,
        message: 'You are not an authorized admin'
      });
    }

    req.adminUser = {
      uid: decoded.uid,
      email,
      phone,
      loginType: approvedPhone ? 'phone' : 'email'
    };

    next();

  } catch (error) {
    console.error('Admin authentication error:', error.message);

    res.status(401).json({
      success: false,
      message: 'Invalid or expired login'
    });
  }
}

// HEALTH CHECK
app.get('/api/health', (req, res) => {
  res.json({
    success: true,
    message: 'Smart Fashion & Gadgets API',
    firebase: admin.apps.length > 0
  });
});

// ADMIN PROFILE
app.get('/api/admin/me', requireAdmin, (req, res) => {
  res.json({
    success: true,
    admin: req.adminUser
  });
});

// LOAD PRODUCTS AND APPLY ADMIN PRICE OVERRIDES
async function getProductsWithPrices() {

  if (
    !process.env.BUSINESS_KORO_API_KEY ||
    !process.env.BUSINESS_KORO_DOMAIN
  ) {
    throw new Error(
      'Missing BUSINESS_KORO_API_KEY or BUSINESS_KORO_DOMAIN'
    );
  }

  console.log('Loading products from Business Koro...');

  const response = await fetch(
    `${BUSINESS_KORO_BASE}/products`,
    {
      method: 'GET',
      headers: businessHeaders()
    }
  );

  const responseText = await response.text();

  console.log(
    'Business Koro HTTP status:',
    response.status
  );

  console.log(
    'Business Koro response:',
    responseText.slice(0, 1500)
  );

  let result;

  try {
    result = JSON.parse(responseText);
  } catch {
    throw new Error(
      `Business Koro returned invalid JSON. HTTP ${response.status}`
    );
  }

  if (!response.ok) {
    throw new Error(
      `Business Koro HTTP ${response.status}: ${responseText.slice(0, 500)}`
    );
  }

  let rows = [];

  if (Array.isArray(result)) {
    rows = result;
  } else if (Array.isArray(result.data)) {
    rows = result.data;
  } else if (Array.isArray(result.products)) {
    rows = result.products;
  } else if (Array.isArray(result.data?.products)) {
    rows = result.data.products;
  } else if (Array.isArray(result.data?.items)) {
    rows = result.data.items;
  } else if (Array.isArray(result.items)) {
    rows = result.items;
  }

  if (!rows.length) {
    throw new Error(
      'No product array found in Business Koro response'
    );
  }

  console.log(
    'Business Koro products found:',
    rows.length
  );

  const snapshot = await db()
    .collection('priceOverrides')
    .get();

  const overrides = {};

  snapshot.forEach(doc => {
    overrides[doc.id] = doc.data();
  });

  return rows.map(p => {
    const id = String(
      p.id ??
      p._id ??
      p.productId ??
      p.product_id ??
      ''
    );

    const override = overrides[id];

    const originalPrice = Number(
      p.price ??
      p.suggestedPrice ??
      p.sellingPrice ??
      0
    );

    return {
      ...p,
      id,
      price:
        override && override.price !== undefined
          ? Number(override.price)
          : originalPrice
    };
  });
}

// PUBLIC PRODUCTS API
app.get('/api/products', async (req, res) => {
  try {
    const rows = await getProductsWithPrices();

    res.json({
      success: true,
      data: rows
    });

  } catch (error) {
    console.error('Products error:', error);

    res.status(500).json({
      success: false,
      message: 'Products could not be loaded'
    });
  }
});

// ADMIN: UPDATE PRODUCT PRICE
app.patch(
  '/api/products/:id/price',
  requireAdmin,
  async (req, res) => {
    try {
      const productId = String(
        req.params.id || ''
      ).trim();

      const price = Number(req.body.price);

      if (
        !productId ||
        !Number.isFinite(price) ||
        price < 0
      ) {
        return res.status(400).json({
          success: false,
          message: 'Enter a valid product ID and price'
        });
      }

      await db()
        .collection('priceOverrides')
        .doc(productId)
        .set({
          price,
          updatedAt:
            admin.firestore.FieldValue.serverTimestamp(),
          updatedBy: req.adminUser.uid
        }, { merge: true });

      res.json({
        success: true,
        message: 'Product price updated',
        productId,
        price
      });

    } catch (error) {
      console.error('Price update error:', error);

      res.status(500).json({
        success: false,
        message: 'Price update failed'
      });
    }
  }
);

// CUSTOMER ORDER
app.post('/api/orders', async (req, res) => {
  try {
    if (!admin.apps.length) {
      return res.status(503).json({
        success: false,
        message: 'Order service is not configured'
      });
    }

    const name = String(req.body.name || '').trim();
    const phone = String(req.body.phone || '').trim();
    const address = String(req.body.address || '').trim();

    const deliveryArea = req.body.deliveryArea;
    const items = req.body.items;

    if (
      !name ||
      name.length > 100 ||
      !phone ||
      phone.length > 25 ||
      !address ||
      address.length > 500
    ) {
      return res.status(400).json({
        success: false,
        message: 'নাম, ফোন ও সম্পূর্ণ ঠিকানা সঠিকভাবে দিন।'
      });
    }

    if (
      !['inside_dhaka', 'outside_dhaka']
        .includes(deliveryArea)
    ) {
      return res.status(400).json({
        success: false,
        message: 'ডেলিভারি এলাকা নির্বাচন করুন।'
      });
    }

    if (
      !Array.isArray(items) ||
      items.length < 1 ||
      items.length > 30
    ) {
      return res.status(400).json({
        success: false,
        message: 'কার্টে সঠিক পণ্য যোগ করুন।'
      });
    }

    // VERIFY PRODUCT PRICES ON SERVER
    const products = await getProductsWithPrices();

    const orderItems = [];
    let subtotal = 0;

    for (const item of items) {
      const id = String(item.id || '');
      const qty = Number(item.qty);

      const product = products.find(
        p => p.id === id
      );

      if (
        !product ||
        !Number.isInteger(qty) ||
        qty < 1 ||
        qty > 50
      ) {
        return res.status(400).json({
          success: false,
          message: 'কার্টের একটি পণ্য বা পরিমাণ সঠিক নয়।'
        });
      }

      const price = Number(product.price);

      if (!Number.isFinite(price) || price < 0) {
        return res.status(400).json({
          success: false,
          message: 'পণ্যের দাম যাচাই করা যায়নি।'
        });
      }

      const lineTotal = price * qty;
      subtotal += lineTotal;

      orderItems.push({
        productId: id,
        name: String(
          product.name ||
          product.title ||
          'পণ্য'
        ),
        price,
        quantity: qty,
        lineTotal
      });
    }

    const deliveryCharge =
      deliveryArea === 'inside_dhaka' ? 70 : 130;

    const total = subtotal + deliveryCharge;

    const order = {
      customer: {
        name,
        phone,
        address
      },
      deliveryArea,
      items: orderItems,
      subtotal,
      deliveryCharge,
      total,
      paymentMethod: 'Cash on Delivery',
      status: 'নতুন',
      createdAt:
        admin.firestore.FieldValue.serverTimestamp()
    };

    const doc = await db()
      .collection('orders')
      .add(order);

    res.status(201).json({
      success: true,
      message: 'অর্ডার গ্রহণ করা হয়েছে।',
      orderId: doc.id,
      subtotal,
      deliveryCharge,
      total
    });

  } catch (error) {
    console.error('Order error:', error);

    res.status(500).json({
      success: false,
      message: 'অর্ডার জমা হয়নি। আবার চেষ্টা করুন।'
    });
  }
});

// ADMIN: VIEW ORDERS
app.get(
  '/api/admin/orders',
  requireAdmin,
  async (req, res) => {
    try {
      const snapshot = await db()
        .collection('orders')
        .orderBy('createdAt', 'desc')
        .limit(100)
        .get();

      const orders = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      }));

      res.json({
        success: true,
        orders
      });

    } catch (error) {
      console.error('Get orders error:', error);

      res.status(500).json({
        success: false,
        message: 'অর্ডার লোড করা যায়নি।'
      });
    }
  }
);

// ADMIN: UPDATE ORDER STATUS
app.patch(
  '/api/admin/orders/:id/status',
  requireAdmin,
  async (req, res) => {
    try {
      const status = String(
        req.body.status || ''
      );

      const allowed = [
        'নতুন',
        'নিশ্চিত',
        'প্রসেসিং',
        'পাঠানো হয়েছে',
        'সম্পন্ন',
        'বাতিল'
      ];

      if (!allowed.includes(status)) {
        return res.status(400).json({
          success: false,
          message: 'সঠিক অর্ডার স্ট্যাটাস দিন।'
        });
      }

      const ref = db()
        .collection('orders')
        .doc(req.params.id);

      const doc = await ref.get();

      if (!doc.exists) {
        return res.status(404).json({
          success: false,
          message: 'অর্ডার পাওয়া যায়নি।'
        });
      }

      await ref.update({
        status,
        updatedAt:
          admin.firestore.FieldValue.serverTimestamp(),
        updatedBy: req.adminUser.uid
      });

      res.json({
        success: true,
        message: 'স্ট্যাটাস আপডেট হয়েছে।'
      });

    } catch (error) {
      console.error('Order status error:', error);

      res.status(500).json({
        success: false,
        message: 'স্ট্যাটাস আপডেট হয়নি।'
      });
    }
  }
);

// UNKNOWN API ROUTE
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: 'API route not found'
  });
});

// START SERVER
app.listen(PORT, () => {
  console.log(
    `Smart Fashion & Gadgets server running on port ${PORT}`
  );
});
