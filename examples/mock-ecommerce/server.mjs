import http from 'node:http';
import crypto from 'node:crypto';
import { URL } from 'node:url';

const PORT = Number(process.env.MOCK_PORT ?? 4100);
const HOST = process.env.MOCK_HOST ?? '127.0.0.1';

const PRODUCTS = [
  { id: 'prod-101', name: 'Mechanical Keyboard Pro', category: 'electronics', price: 149.99, stock: 42 },
  { id: 'prod-102', name: 'Ergonomic Wireless Mouse', category: 'electronics', price: 79.5, stock: 85 },
  { id: 'prod-103', name: '4K USB-C Monitor 27"', category: 'displays', price: 399.0, stock: 19 },
  { id: 'prod-104', name: 'Noise-Cancelling Headphones', category: 'audio', price: 249.0, stock: 31 },
  { id: 'prod-105', name: 'Standing Desk Converter', category: 'furniture', price: 189.0, stock: 24 },
  { id: 'prod-106', name: 'USB-C Docking Station', category: 'electronics', price: 119.99, stock: 60 },
];

const sessions = new Map(); // token -> { email, csrfToken, createdAt }
const carts = new Map(); // token -> Array<{ productId, quantity }>
const orders = new Map(); // orderId -> { orderId, email, items, total, status, createdAt }

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Latency multiplier applied to every simulated delay. Set MOCK_LATENCY_FACTOR=1 for the fast baseline.
const LATENCY_FACTOR = Number(process.env.MOCK_LATENCY_FACTOR ?? 20);

function jitter(minMs, maxMs) {
  const base = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
  return Math.round(base * LATENCY_FACTOR);
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
  });
  res.end(html);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractToken(req) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  const cookieHeader = req.headers.cookie ?? '';
  const match = cookieHeader.match(/mock_session=([^;]+)/);
  return match ? match[1] : null;
}

const OPENAPI_SPEC = {
  openapi: '3.0.3',
  info: {
    title: 'MockShop E-Commerce API',
    version: '1.0.0',
    description: 'Local mock e-commerce website and REST API for APE end-to-end performance testing.',
  },
  servers: [{ url: `http://${HOST}:${PORT}` }],
  paths: {
    '/health': {
      get: {
        summary: 'Service health check',
        operationId: 'getHealth',
        responses: { '200': { description: 'Healthy' } },
      },
    },
    '/api/auth/login': {
      post: {
        summary: 'Authenticate user and issue session token',
        operationId: 'loginUser',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  email: { type: 'string', example: 'demo@mockshop.local' },
                  password: { type: 'string', example: 'demo1234' },
                },
                required: ['email', 'password'],
              },
            },
          },
        },
        responses: { '200': { description: 'Authenticated' }, '401': { description: 'Invalid credentials' } },
      },
    },
    '/api/products': {
      get: {
        summary: 'List and search catalog products',
        operationId: 'listProducts',
        parameters: [
          { name: 'q', in: 'query', schema: { type: 'string' } },
          { name: 'category', in: 'query', schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'Product list' } },
      },
    },
    '/api/products/{id}': {
      get: {
        summary: 'Get product detail by ID',
        operationId: 'getProductById',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Product detail' }, '404': { description: 'Not found' } },
      },
    },
    '/api/cart': {
      get: {
        summary: 'Get active user shopping cart',
        operationId: 'getCart',
        responses: { '200': { description: 'Cart contents' }, '401': { description: 'Unauthorized' } },
      },
    },
    '/api/cart/items': {
      post: {
        summary: 'Add product to shopping cart',
        operationId: 'addCartItem',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  productId: { type: 'string', example: 'prod-101' },
                  quantity: { type: 'integer', example: 1 },
                },
                required: ['productId', 'quantity'],
              },
            },
          },
        },
        responses: { '201': { description: 'Item added' }, '401': { description: 'Unauthorized' } },
      },
    },
    '/api/checkout': {
      post: {
        summary: 'Checkout active shopping cart and create order',
        operationId: 'checkoutCart',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  shippingAddress: { type: 'string', example: '123 Perf Way, Austin, TX' },
                  paymentMethod: { type: 'string', example: 'card_mock' },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'Order confirmed' }, '400': { description: 'Empty cart' } },
      },
    },
  },
};

const STOREFRONT_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>MockShop — E-Commerce Storefront</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; background: #f6f7fb; color: #1a1f36; }
    header { background: #111827; color: #fff; padding: 1rem 2rem; display: flex; justify-content: space-between; align-items: center; }
    main { max-width: 1000px; margin: 2rem auto; padding: 0 1rem; }
    .toolbar { display: flex; gap: 0.75rem; margin-bottom: 1.5rem; }
    input, button { padding: 0.55rem 0.9rem; border-radius: 6px; border: 1px solid #d1d5db; font-size: 0.95rem; }
    button { background: #2563eb; color: #fff; border: none; cursor: pointer; }
    button.secondary { background: #374151; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 1rem; }
    .card { background: #fff; border-radius: 10px; padding: 1rem; box-shadow: 0 1px 4px rgba(0,0,0,0.08); }
    .price { font-weight: 700; color: #059669; margin: 0.5rem 0; }
    #status { margin-top: 1rem; padding: 0.75rem; border-radius: 6px; background: #e0f2fe; color: #0369a1; display: none; }
  </style>
</head>
<body>
  <header>
    <strong>MockShop E-Commerce</strong>
    <div>
      <button id="loginBtn" class="secondary">Sign In (Demo)</button>
      <button id="checkoutBtn">Checkout (<span id="cartCount">0</span>)</button>
    </div>
  </header>
  <main>
    <div class="toolbar">
      <input id="searchInput" type="search" placeholder="Search products..." />
      <button id="searchBtn">Search</button>
    </div>
    <div id="catalog" class="grid"></div>
    <div id="status"></div>
  </main>
  <script>
    let token = null;
    const statusEl = document.getElementById('status');
    const showStatus = (msg) => { statusEl.textContent = msg; statusEl.style.display = 'block'; };

    async function loadProducts(q = '') {
      const res = await fetch('/api/products' + (q ? '?q=' + encodeURIComponent(q) : ''));
      const data = await res.json();
      const grid = document.getElementById('catalog');
      grid.innerHTML = data.items.map(p => \`
        <div class="card">
          <h3>\${p.name}</h3>
          <div>Category: \${p.category}</div>
          <div class="price">$\${p.price.toFixed(2)}</div>
          <button onclick="addToCart('\${p.id}')">Add to Cart</button>
        </div>\`).join('');
    }

    async function ensureLogin() {
      if (token) return token;
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'demo@mockshop.local', password: 'demo1234' })
      });
      const data = await res.json();
      token = data.token;
      showStatus('Signed in as ' + data.user.email);
      return token;
    }

    window.addToCart = async (productId) => {
      await ensureLogin();
      const res = await fetch('/api/cart/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ productId, quantity: 1 })
      });
      const data = await res.json();
      document.getElementById('cartCount').textContent = String(data.itemCount);
      showStatus('Added ' + productId + ' to cart');
    };

    document.getElementById('loginBtn').onclick = () => ensureLogin();
    document.getElementById('searchBtn').onclick = () => loadProducts(document.getElementById('searchInput').value);
    document.getElementById('checkoutBtn').onclick = async () => {
      await ensureLogin();
      const res = await fetch('/api/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ shippingAddress: '123 Perf Way, Austin, TX', paymentMethod: 'card_mock' })
      });
      const data = await res.json();
      if (res.ok) {
        document.getElementById('cartCount').textContent = '0';
        showStatus('Order confirmed: ' + data.orderId + ' ($' + data.total.toFixed(2) + ')');
      } else {
        showStatus(data.error || 'Checkout failed');
      }
    };

    loadProducts();
  </script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);
  const method = req.method ?? 'GET';
  const pathname = url.pathname;

  if (method === 'GET' && pathname === '/') {
    await sleep(jitter(3, 12));
    return sendHtml(res, 200, STOREFRONT_HTML);
  }

  if (method === 'GET' && pathname === '/health') {
    return sendJson(res, 200, {
      status: 'ok',
      service: 'mock-ecommerce',
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  }

  if (method === 'GET' && pathname === '/openapi.json') {
    return sendJson(res, 200, OPENAPI_SPEC);
  }

  if (method === 'POST' && pathname === '/api/auth/login') {
    await sleep(jitter(10, 30));
    const body = await readJsonBody(req);
    if (!body || !body.email || !body.password) {
      return sendJson(res, 400, { error: 'email and password are required' });
    }
    const token = crypto.randomBytes(16).toString('hex');
    const csrfToken = crypto.randomBytes(12).toString('hex');
    sessions.set(token, { email: String(body.email), csrfToken, createdAt: Date.now() });
    carts.set(token, []);
    return sendJson(
      res,
      200,
      {
        token,
        csrfToken,
        user: { email: String(body.email), role: 'customer' },
      },
      { 'Set-Cookie': `mock_session=${token}; HttpOnly; Path=/; SameSite=Lax` },
    );
  }

  if (method === 'GET' && pathname === '/api/products') {
    await sleep(jitter(5, 25));
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const category = (url.searchParams.get('category') ?? '').trim().toLowerCase();
    let items = PRODUCTS;
    if (category) {
      items = items.filter((p) => p.category.toLowerCase() === category);
    }
    if (q) {
      items = items.filter(
        (p) => p.name.toLowerCase().includes(q) || p.category.toLowerCase().includes(q),
      );
    }
    return sendJson(res, 200, { count: items.length, items });
  }

  if (method === 'GET' && pathname.startsWith('/api/products/')) {
    await sleep(jitter(4, 18));
    const id = pathname.slice('/api/products/'.length);
    const product = PRODUCTS.find((p) => p.id === id);
    if (!product) {
      return sendJson(res, 404, { error: 'Product not found', productId: id });
    }
    return sendJson(res, 200, product);
  }

  if (method === 'GET' && pathname === '/api/cart') {
    await sleep(jitter(5, 20));
    const token = extractToken(req);
    if (!token || !sessions.has(token)) {
      return sendJson(res, 401, { error: 'Authentication required' });
    }
    const items = carts.get(token) ?? [];
    const total = items.reduce((sum, entry) => {
      const p = PRODUCTS.find((prod) => prod.id === entry.productId);
      return sum + (p ? p.price * entry.quantity : 0);
    }, 0);
    return sendJson(res, 200, { items, itemCount: items.reduce((s, i) => s + i.quantity, 0), total: Number(total.toFixed(2)) });
  }

  if (method === 'POST' && pathname === '/api/cart/items') {
    await sleep(jitter(8, 30));
    const token = extractToken(req);
    if (!token || !sessions.has(token)) {
      return sendJson(res, 401, { error: 'Authentication required' });
    }
    const body = await readJsonBody(req);
    if (!body || !body.productId) {
      return sendJson(res, 400, { error: 'productId is required' });
    }
    const product = PRODUCTS.find((p) => p.id === body.productId);
    if (!product) {
      return sendJson(res, 404, { error: 'Product not found' });
    }
    const quantity = Math.max(1, Number(body.quantity ?? 1));
    const cart = carts.get(token) ?? [];
    const existing = cart.find((i) => i.productId === product.id);
    if (existing) {
      existing.quantity += quantity;
    } else {
      cart.push({ productId: product.id, quantity });
    }
    carts.set(token, cart);
    return sendJson(res, 201, {
      status: 'added',
      productId: product.id,
      itemCount: cart.reduce((s, i) => s + i.quantity, 0),
    });
  }

  if (method === 'POST' && pathname === '/api/checkout') {
    await sleep(jitter(20, 75));
    const token = extractToken(req);
    if (!token || !sessions.has(token)) {
      return sendJson(res, 401, { error: 'Authentication required' });
    }
    const cart = carts.get(token) ?? [];
    if (cart.length === 0) {
      return sendJson(res, 400, { error: 'Cart is empty' });
    }
    const body = (await readJsonBody(req)) ?? {};
    const total = cart.reduce((sum, entry) => {
      const p = PRODUCTS.find((prod) => prod.id === entry.productId);
      return sum + (p ? p.price * entry.quantity : 0);
    }, 0);
    const orderId = `ord-${crypto.randomBytes(6).toString('hex')}`;
    const session = sessions.get(token);
    const order = {
      orderId,
      email: session.email,
      items: [...cart],
      shippingAddress: body.shippingAddress ?? '123 Perf Way, Austin, TX',
      paymentMethod: body.paymentMethod ?? 'card_mock',
      total: Number(total.toFixed(2)),
      status: 'confirmed',
      createdAt: new Date().toISOString(),
    };
    orders.set(orderId, order);
    carts.set(token, []);
    return sendJson(res, 201, order);
  }

  if (method === 'GET' && pathname.startsWith('/api/orders/')) {
    await sleep(jitter(5, 18));
    const orderId = pathname.slice('/api/orders/'.length);
    const order = orders.get(orderId);
    if (!order) {
      return sendJson(res, 404, { error: 'Order not found' });
    }
    return sendJson(res, 200, order);
  }

  return sendJson(res, 404, { error: 'Not Found', path: pathname });
});

server.listen(PORT, HOST, () => {
  console.log(`MockShop E-Commerce server running at http://${HOST}:${PORT}`);
});
