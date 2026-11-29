
const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');

const app = express();

app.use(express.json({ limit: '200kb' }));

// ===============================
// CONFIGURATION
// ===============================

const PORT = process.env.PORT || 10000;

const FRONTEND_ORIGIN =
  process.env.FRONTEND_ORIGIN || 'https://smartfassion.github.io';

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

// ===============================
// CORS
// ===============================

app.use(cors({
  origin: FRONTEND_ORIGIN,
  methods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.options('*', cors());

// ===============================
// FIREBASE ADMIN
// ===============================

if (!admin.apps.length) {
  const privateKey = (process.env.FIREBASE_PRIVATE_KEY || '')
    .replace(/\\n/g, '\n');

  if (
    process.env.FIREBASE_PROJECT_ID &&
    process.env.FIREBASE_CLIENT_EMAIL &&
    privateKey
  ) {
    admin.initializeApp({
      credential: admin.credential.cert({
        projectId: process.env.FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        privateKey
      })
    });
  } else {
    console.error('Firebase Admin environment variables are missing');
  }
}

const db = () => admin.firestore();

// ===============================
// BUSINESS KORO HEADERS
// ===============================

function businessHeaders() {
  return {
    'Content-Type': 'application/json',
    'x-api-key': process.env.BUSINESS_KORO_API_KEY || '',
    'x-domain': process.env.BUSINESS_KORO_DOMAIN || ''
  };
}

// ===============================
// ADMIN AUTHENTICATION
// Gmail OR Phone OTP
// ===============================

async function requireAdmin(req, res, next) {
  try {
    if (!admin.apps.length) {
      return res.status(503).json({
        success: false,
        message: 'Firebase Admin is not configured'
      });
    }

    const authHeader = req.headers.authorization || '';

    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        message: 'Login required'
      });
    }

    const token = authHeader.substring(7);
    const decoded = await admin.auth().verifyIdToken(token);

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

    return res.status(401).json({
      success: false,
      message: 'Invalid or expired login'
    });
  }
}

// ===============================
// HEALTH CHECK
// ===============================

app.get('/api/health', (req, res) => {
  res.json({
    success: true,
    message: 'Smart Fashion & Gadgets API',
    firebase: admin.apps.length > 0
  });
});

// ===============================
// ADMIN STATUS CHECK
// ===============================

app.get('/api/admin/me', requireAdmin, (req, res) => {
  res.json({
    success: true,
    admin: req.adminUser
  });
});

// ===============================
// GET PRODUCTS FROM BUSINESS KORO
// ===============================

app.get('/api/products', async (req, res) => {
  try {
    const response = await fetch(
      `${BUSINESS_KORO_BASE}/products`,
      {
        method: 'GET',
        headers: businessHeaders()
      }
    );

    const result = await response.json();

    if (!response.ok) {
      return res.status(response.status).json(result);
    }

    // Apply saved price overrides
    if (Array.isArray(result.data)) {
      const snapshot = await db()
        .collection('priceOverrides')
        .get();

      const overrides = {};

      snapshot.forEach(doc => {
        overrides[doc.id] = doc.data();
      });

      result.data = result.data.map(product => {
        const productId = String(
          product.id || product._id || ''
        );

        const override = overrides[productId];

        if (override && override.price !== undefined) {
          return {
            ...product,
            price: override.price
          };
        }

        return product;
      });
    }

    res.json(result);

  } catch (error) {
    console.error('Products error:', error);

    res.status(500).json({
      success: false,
      message: 'Products could not be loaded'
    });
  }
});

// ===============================
// UPDATE PRODUCT PRICE
// ADMIN ONLY
// ===============================

app.patch('/api/products/:id/price', requireAdmin, async (req, res) => {
  try {
    const productId = String(req.params.id || '').trim();
    const price = Number(req.body.price);

    if (!productId) {
      return res.status(400).json({
        success: false,
        message: 'Product ID is required'
      });
    }

    if (!Number.isFinite(price) || price < 0) {
      return res.status(400).json({
        success: false,
        message: 'Enter a valid price'
      });
    }

    await db()
      .collection('priceOverrides')
      .doc(productId)
      .set({
        price,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedBy: req.adminUser.uid,
        loginType: req.adminUser.loginType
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
});

// ===============================
// CREATE ORDER
// ===============================

app.post('/api/orders', async (req, res) => {
  try {
    const response = await fetch(
      `${BUSINESS_KORO_BASE}/orders`,
      {
        method: 'POST',
        headers: businessHeaders(),
        body: JSON.stringify(req.body)
      }
    );

    const result = await response.json();

    res.status(response.status).json(result);

  } catch (error) {
    console.error('Order error:', error);

    res.status(500).json({
      success: false,
      message: 'Order could not be submitted'
    });
  }
});

// ===============================
// NOT FOUND
// ===============================

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: 'API route not found'
  });
});

// ===============================
// START SERVER
// ===============================

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
