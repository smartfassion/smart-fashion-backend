
const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');

const app = express();

app.use(express.json({ limit: '200kb' }));

const allowedOrigin =
  process.env.FRONTEND_ORIGIN || 'https://smartfassion.github.io';

app.use(cors({
  origin: allowedOrigin,
  methods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

// Firebase Admin setup
if (
  process.env.FIREBASE_PROJECT_ID &&
  process.env.FIREBASE_CLIENT_EMAIL &&
  process.env.FIREBASE_PRIVATE_KEY
) {
  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n')
    })
  });
} else {
  console.error('Firebase Admin environment variables are missing');
}

const db = admin.apps.length ? admin.firestore() : null;

const bkBase = 'https://api.businesskoro.com/api/v1/storefront';

// Business Koro headers
function bkHeaders() {
  if (!process.env.BUSINESS_KORO_API_KEY) {
    throw new Error('Business Koro API key is not configured');
  }

  const headers = {
    'x-api-key': process.env.BUSINESS_KORO_API_KEY,
    'Content-Type': 'application/json'
  };

  if (process.env.BUSINESS_KORO_DOMAIN) {
    headers['x-domain'] = process.env.BUSINESS_KORO_DOMAIN;
  }

  return headers;
}

// Get Business Koro products
async function getBusinessKoroProducts() {
  const response = await fetch(`${bkBase}/products`, {
    headers: bkHeaders()
  });

  const result = await response.json();

  if (!response.ok) {
    throw new Error(result.message || 'Business Koro products failed');
  }

  return result;
}

// Get saved website price
async function getPriceOverride(productId) {
  if (!db) return null;

  const doc = await db
    .collection('priceOverrides')
    .doc(String(productId))
    .get();

  if (!doc.exists) return null;

  return Number(doc.data().price);
}

// Extract product image URLs
function getProductImages(product) {
  const images = [];

  if (Array.isArray(product.images)) {
    for (const item of product.images) {
      if (typeof item === 'string') {
        images.push(item);
      } else if (item && typeof item === 'object') {
        const url = item.url || item.src;
        if (typeof url === 'string') images.push(url);
      }
    }
  }

  if (typeof product.image === 'string') {
    images.push(product.image);
  } else if (product.image && typeof product.image === 'object') {
    const url = product.image.url || product.image.src;
    if (typeof url === 'string') images.push(url);
  }

  if (typeof product.imageUrl === 'string') {
    images.push(product.imageUrl);
  }

  return [...new Set(images)].filter(url =>
    /^https:\/\//i.test(url)
  );
}

// Only safe variant information
function cleanVariants(variants) {
  if (!Array.isArray(variants)) return [];

  return variants.map(v => ({
    id: v.id || '',
    color: v.color || '',
    size: v.size || '',
    inStock: v.inStock !== false,
    stockQuantity: Number(v.stockQuantity || 0)
  }));
}

// Remove private Business Koro fields
async function makePublicProduct(product) {
  const images = getProductImages(product);

  const overridePrice = await getPriceOverride(product.id);

  const price =
    overridePrice !== null
      ? overridePrice
      : Number(product.suggestedPrice || 0);

  return {
    id: String(product.id),
    name: product.name || '',
    slug: product.slug || '',
    description: product.description || '',
    category: product.category || '',
    price: price,

    // Image fields for website
    image: images[0] || null,
    images: images,
    imageAlt: product.imageAlt || product.name || '',

    // Stock information
    inStock: product.inStock !== false,
    stockQuantity: Number(product.stockQuantity || 0),

    // Safe variant information
    variants: cleanVariants(product.variants)
  };
}

// Admin authentication
async function requireAdmin(req, res, next) {
  try {
    if (!admin.apps.length || !db) {
      return res.status(503).json({
        error: 'Firebase Admin is not configured'
      });
    }

    const authHeader = req.headers.authorization || '';

    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        error: 'Login required'
      });
    }

    const decoded = await admin.auth().verifyIdToken(
      authHeader.slice(7)
    );

    const email = (decoded.email || '').toLowerCase();

    const allowedAdmins = (process.env.ADMIN_EMAILS || '')
      .split(',')
      .map(x => x.trim().toLowerCase())
      .filter(Boolean);

    if (
      !decoded.email_verified ||
      !allowedAdmins.includes(email)
    ) {
      return res.status(403).json({
        error: 'Verified, approved admin only'
      });
    }

    req.adminUser = decoded;
    next();

  } catch (error) {
    return res.status(401).json({
      error: 'Admin authentication failed'
    });
  }
}

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'Smart Fashion & Gadgets API'
  });
});

// Public products
app.get('/api/products', async (req, res) => {
  try {
    const raw = await getBusinessKoroProducts();

    const products = Array.isArray(raw.data)
      ? raw.data
      : [];

    const data = await Promise.all(
      products.map(makePublicProduct)
    );

    res.json({
      data,
      deliveryCharges: raw.deliveryCharges || {
        insideDhaka: 70,
        outsideDhaka: 130
      }
    });

  } catch (error) {
    console.error('Products error:', error.message);

    res.status(502).json({
      error: 'Products could not be loaded'
    });
  }
});

// Admin price update
app.patch(
  '/api/products/:id/price',
  requireAdmin,
  async (req, res) => {
    try {
      const price = Number(req.body.price);

      if (!Number.isFinite(price) || price <= 0) {
        return res.status(400).json({
          error: 'Invalid price'
        });
      }

      await db
        .collection('priceOverrides')
        .doc(String(req.params.id))
        .set({
          price,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedBy: req.adminUser.email
        });

      res.json({
        ok: true,
        price,
        note: 'Website price saved'
      });

    } catch (error) {
      console.error('Price save error:', error.message);

      res.status(500).json({
        error: 'Price save failed'
      });
    }
  }
);

// Customer order
app.post('/api/orders', async (req, res) => {
  try {
    const b = req.body || {};

    const required = [
      'productId',
      'customerName',
      'customerPhone',
      'customerAddress'
    ];

    if (
      required.some(key =>
        b[key] === undefined ||
        b[key] === null ||
        String(b[key]).trim() === ''
      )
    ) {
      return res.status(400).json({
        error: 'Required order fields missing'
      });
    }

    // Get the real product price from the backend
    const raw = await getBusinessKoroProducts();

    const products = Array.isArray(raw.data)
      ? raw.data
      : [];

    const product = products.find(
      p => String(p.id) === String(b.productId)
    );

    if (!product) {
      return res.status(404).json({
        error: 'Product not found'
      });
    }

    const overridePrice = await getPriceOverride(product.id);

    const sellingPrice =
      overridePrice !== null
        ? overridePrice
        : Number(product.suggestedPrice || 0);

    if (!Number.isFinite(sellingPrice) || sellingPrice <= 0) {
      return res.status(400).json({
        error: 'Product price is invalid'
      });
    }

    const payload = {
      productId: String(product.id),
      customerName: String(b.customerName).slice(0, 120),
      customerPhone: String(b.customerPhone).slice(0, 30),
      customerAddress: String(b.customerAddress).slice(0, 500),
      customerDivision: String(b.customerDivision || 'Dhaka'),
      customerDistrict: String(b.customerDistrict || 'Dhaka'),
      customerArea: String(b.customerArea || ''),
      sellingPrice,
      deliveryChargePaidByCustomer:
        b.deliveryChargePaidByCustomer !== false,
      customerNote: String(b.customerNote || '').slice(0, 500)
    };

    const response = await fetch(`${bkBase}/orders`, {
      method: 'POST',
      headers: bkHeaders(),
      body: JSON.stringify(payload)
    });

    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
      return res.status(response.status).json({
        error: result.message || result.error || 'Business Koro order failed'
      });
    }

    res.status(201).json(result);

  } catch (error) {
    console.error('Order error:', error.message);

    res.status(502).json({
      error: 'Order submission failed'
    });
  }
});

// Not found
app.use((req, res) => {
  res.status(404).json({
    error: 'Not found'
  });
});

const port = process.env.PORT || 10000;

app.listen(port, () => {
  console.log(`API running on ${port}`);
});
