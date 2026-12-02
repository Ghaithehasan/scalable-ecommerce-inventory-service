// Runs inside the optional scaling-checks container, on the local Docker network.
const assert = require('node:assert/strict');
const { lookup } = require('node:dns/promises');
const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { io } = require('socket.io-client');
const { Server } = require('socket.io');
const { ThrottlerStorageService } = require('@nestjs/throttler');
const { ConfigService } = require('@nestjs/config');
const { RateLimitStorage } = require('./dist/auth/rate-limit-storage');

const mode = process.argv[2] || 'load';
const runId = process.argv[3] || randomUUID();
const password = process.env.DEMO_PASSWORD;
const email = process.env.DEMO_EMAIL;
const managerEmail = process.env.DEMO_MANAGER_EMAIL;
const clientIp = `198.18.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
const sockets = [];
const createdJobs = [];

async function call(base, method, url, token, body, headers = {}) {
  const response = await fetch(base + url, {
    method,
    headers: {
      'X-Forwarded-For': clientIp,
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body && { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(12000),
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: response.status, instance: response.headers.get('x-app-instance'), data };
}

async function login(base, username = email) {
  const response = await call(base, 'POST', '/auth/login', null, { email: username, password });
  assert.equal(response.status, 200, `Login failed: ${response.status}`);
  return response.data.accessToken;
}

async function replicas() {
  const addresses = await lookup('api', { all: true, family: 4 });
  const peers = [];
  for (const { address } of addresses) {
    const base = `http://${address}:3000`;
    const health = await call(base, 'GET', '/health');
    assert.equal(health.status, 200);
    peers.push({ base, instance: health.instance });
  }
  return peers;
}

async function until(work, label, milliseconds = 20000) {
  const end = Date.now() + milliseconds;
  while (Date.now() < end) {
    const result = await work();
    if (result) return result;
    await wait(200);
  }
  throw new Error(`${label} timed out`);
}

async function connect(base, token) {
  const socket = io(`${base}/realtime`, {
    transports: ['websocket'], auth: { token }, reconnection: false, timeout: 5000,
  });
  sockets.push(socket);
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Socket authentication timed out')), 7000);
    const fail = (error) => { clearTimeout(timeout); reject(error); };
    socket.once('connect_error', fail);
    socket.once('unauthorized', () => fail(new Error('Socket unauthorized')));
    socket.once('connected', () => { clearTimeout(timeout); resolve(); });
  });
  return socket;
}

async function load() {
  // Keep login's separate 5/min abuse test from affecting repeated read tests.
  // Every measured request below still goes through Nginx.
  const token = await login((await replicas())[0].base);
  const amount = Number(process.argv[4] || 500);
  const expected = Number(process.argv[5] || 3);
  assert(Number.isInteger(amount) && amount > 0 && amount <= 1000);
  const statuses = {}, instances = {}, times = [];
  let next = 0;
  const start = performance.now();
  await Promise.all(Array.from({ length: 20 }, async () => {
    while (next++ < amount) {
      const begin = performance.now();
      try {
        const response = await call('http://nginx', 'GET', '/categories?page=1&limit=20', token);
        statuses[response.status] = (statuses[response.status] || 0) + 1;
        instances[response.instance || 'missing'] = (instances[response.instance || 'missing'] || 0) + 1;
        if (response.status === 200) assert(Array.isArray(response.data.data));
      } catch {
        statuses.networkError = (statuses.networkError || 0) + 1;
      }
      times.push(performance.now() - begin);
    }
  }));
  times.sort((a, b) => a - b);
  const percentile = (p) => Number(times[Math.ceil(times.length * p) - 1].toFixed(2));
  const report = { requests: amount, concurrency: 20, route: 'GET /categories?page=1&limit=20', statuses, instances,
    p50ms: percentile(0.5), p95ms: percentile(0.95), p99ms: percentile(0.99), elapsedMs: Math.round(performance.now() - start) };
  assert.equal(statuses[200], amount, JSON.stringify(report));
  assert.equal(statuses.networkError || 0, 0, JSON.stringify(report));
  assert.equal(instances.missing, undefined, JSON.stringify(report));
  assert.equal(Object.keys(instances).length, expected, JSON.stringify(report));
  return report;
}

async function storageEvidence() {
  const before = Array.from({ length: 3 }, () => new ThrottlerStorageService());
  const after = Array.from({ length: 3 }, () => new RateLimitStorage(new ConfigService({ RATE_LIMIT_REDIS_URL: process.env.RATE_LIMIT_REDIS_URL })));
  try {
    await Promise.all(after.flatMap((storage) => [storage.onModuleInit(), storage.onModuleInit()]));
    const accepted = async (stores, key) => {
      const result = await Promise.all(Array.from({ length: 15 }, (_, n) => stores[n % 3].increment(key, 60000, 5, 60000, 'default')));
      return result.filter((item) => !item.isBlocked).length;
    };
    const localAccepted = await accepted(before, runId);
    const sharedAccepted = await accepted(after, runId);
    assert.equal(localAccepted, 15);
    assert.equal(sharedAccepted, 5);
    // Same client stays blocked even when the storage object/connection restarts.
    after[0].onModuleDestroy();
    after[0] = new RateLimitStorage(new ConfigService({ RATE_LIMIT_REDIS_URL: process.env.RATE_LIMIT_REDIS_URL }));
    await after[0].onModuleInit();
    assert((await after[0].increment(runId, 60000, 5, 60000, 'default')).isBlocked);
    const expiryKey = `${runId}-expiry`;
    assert(!(await after[0].increment(expiryKey, 100, 1, 150, 'default')).isBlocked);
    assert((await after[1].increment(expiryKey, 100, 1, 150, 'default')).isBlocked);
    await wait(200);
    assert(!(await after[2].increment(expiryKey, 100, 1, 150, 'default')).isBlocked);
    return { fixture: 'Three independent instances of the old storage and the new storage, 15 concurrent attempts, limit 5',
      beforeMemoryAccepted: localAccepted, afterRedisAccepted: sharedAccepted, reconnectRetainedBlock: true, expiryPassed: true };
  } finally {
    before.forEach((storage) => storage.onApplicationShutdown());
    after.forEach((storage) => storage.onModuleDestroy());
  }
}

async function pollingEvidence() {
  const a = new Server(0), b = new Server(0);
  try {
    await Promise.all([a, b].map((server) => server.httpServer.listening ? Promise.resolve() : new Promise(r => server.httpServer.once('listening', r))));
    const baseA = `http://127.0.0.1:${a.httpServer.address().port}`;
    const baseB = `http://127.0.0.1:${b.httpServer.address().port}`;
    const handshake = await (await fetch(`${baseA}/socket.io/?EIO=4&transport=polling`)).text();
    const { sid } = JSON.parse(handshake.slice(1));
    const response = await fetch(`${baseB}/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sid)}`);
    assert.equal(response.status, 400);
    return { fixture: 'Original Socket.IO polling settings on two isolated servers', beforeStatus: response.status, beforeError: await response.json() };
  } finally {
    await Promise.all([a, b].map(server => new Promise(resolve => server.close(resolve))));
  }
}

async function features() {
  const peers = await replicas();
  assert.equal(peers.length, 3);
  const [token, admin] = await Promise.all([login(peers[0].base), login(peers[1].base, managerEmail)]);
  const identities = await Promise.all(peers.map(p => call(p.base, 'GET', '/auth/me', token)));
  assert(identities.every(r => r.status === 200 && r.data.id === identities[0].data.id));
  const report = { replicas: peers.map(p => p.instance), jwtWorksAcrossAllReplicas: true,
    rateLimitStorage: await storageEvidence(), socketPolling: await pollingEvidence() };

  const rateStatuses = [];
  const rateIp = '198.19.' + clientIp.split('.').slice(2).join('.');
  for (let n = 0; n < 9; n++) {
    rateStatuses.push((await call(peers[n % 3].base, 'POST', '/auth/login', null,
      { email: 'scaling-invalid@example.invalid', password: 'InvalidDemoPassword!' }, { 'X-Forwarded-For': rateIp })).status);
  }
  assert.deepEqual(rateStatuses, [401, 401, 401, 401, 401, 429, 429, 429, 429]);
  report.liveSharedLoginLimit = rateStatuses;
  const spoofStatuses = [];
  for (let n = 0; n < 6; n++) {
    spoofStatuses.push((await call('http://nginx', 'POST', '/auth/login', null,
      { email: 'scaling-invalid@example.invalid', password: 'InvalidDemoPassword!' }, { 'X-Forwarded-For': `203.0.113.${n + 1}` })).status);
  }
  assert.deepEqual(spoofStatuses, [401, 401, 401, 401, 401, 429]);
  report.nginxOverwritesSpoofedForwardedFor = spoofStatuses;

  const customerSocket = await connect(peers[0].base, token);
  const dashboard = await connect(peers[1].base, admin);
  const throughNginx = await connect('http://nginx', admin);
  const changes = [], created = [], proxied = [];
  customerSocket.on('order.status.changed', event => changes.push(event));
  dashboard.on('order.created', event => created.push(event));
  throughNginx.on('order.created', event => proxied.push(event));
  const productPage = await call(peers[0].base, 'GET', '/products?limit=100', token);
  assert.equal(productPage.status, 200);
  const product = productPage.data.data.find(p => p.isActive && p.availableQuantity > 20);
  assert(product, 'Need a local product with more than 20 items in stock');
  let order;
  try {
    const body = { items: [{ productId: product.id, quantity: 1 }] };
    const headers = { 'Idempotency-Key': `scaling-${runId}` };
    const result = await call(peers[2].base, 'POST', '/orders', token, body, headers);
    assert.equal(result.status, 201);
    order = result.data;
    const replays = await Promise.all(peers.map(p => call(p.base, 'POST', '/orders', token, body, headers)));
    assert(replays.every(r => r.status === 201 && r.data.id === order.id));
    await until(() => created.some(e => e.orderId === order.id) && proxied.some(e => e.orderId === order.id), 'Cross-replica order.created');
    assert.equal((await call(peers[1].base, 'PATCH', `/orders/${order.id}/status`, admin, { status: 'CONFIRMED' })).status, 200);
    await until(() => changes.some(e => e.orderId === order.id && e.status === 'CONFIRMED'), 'Cross-replica status notification');
    report.socketPolling.afterWebsocketThroughNginx = true;
    report.redisBroadcastAcrossReplicas = true;
    report.idempotencyAcrossReplicas = { orderId: order.id, replayOrderIds: replays.map(r => r.data.id) };
    // Warm a product on A, edit it on B, and read the result on C.
    const original = (await call(peers[0].base, 'GET', `/products/${product.id}`, token)).data;
    const description = `${original.description || ''} [local-scaling-${runId}]`;
    try {
      assert.equal((await call(peers[1].base, 'PATCH', `/products/${product.id}`, admin, { description })).status, 200);
      const refreshed = await call(peers[2].base, 'GET', `/products/${product.id}`, token);
      assert.equal(refreshed.data.description, description);
      assert.equal(refreshed.data.availableQuantity, product.availableQuantity - 1);
      report.sharedProductInvalidationAndLiveStock = true;
    } finally {
      assert.equal((await call(peers[1].base, 'PATCH', `/products/${product.id}`, admin, { description: original.description })).status, 200);
    }
  } finally {
    if (order) {
      assert.equal((await call(peers[2].base, 'PATCH', `/orders/${order.id}/status`, admin, { status: 'CANCELLED' })).status, 200);
      report.demoOrderCancelled = true;
    }
  }
  return report;
}

async function jobs() {
  const peers = await replicas();
  const token = await login(peers[0].base);
  const page = await call(peers[0].base, 'GET', '/products?limit=100', token);
  const product = page.data.data.find(p => p.isActive && p.availableQuantity >= 30);
  assert(product, 'Need a local product with sufficient stock');
  const orders = createdJobs;
  for (let n = 0; n < 12; n++) {
    const response = await call(peers[n % peers.length].base, 'POST', '/orders', token,
      { items: [{ productId: product.id, quantity: 1 }] }, { 'Idempotency-Key': `scaling-jobs-${runId}-${n}` });
    assert.equal(response.status, 201, JSON.stringify({ orders, failed: response }));
    orders.push({ id: response.data.id, number: response.data.orderNumber });
  }
  return { orders, productId: product.id, quantityBefore: product.availableQuantity };
}

async function cleanup() {
  const peers = await replicas();
  const admin = await login(peers[1].base, managerEmail);
  const ids = (process.env.ORDER_IDS || '').split(',').map(Number);
  assert(ids.length <= 12 && ids.every(id => Number.isSafeInteger(id) && id > 0));
  const cancelled = [];
  for (const id of ids) {
    assert.equal((await call(peers[1].base, 'PATCH', `/orders/${id}/status`, admin, { status: 'CANCELLED' })).status, 200);
    cancelled.push(id);
  }
  return { cancelled };
}

async function main() {
  if (mode === 'load') return load();
  if (mode === 'features') return features();
  if (mode === 'jobs') return jobs();
  if (mode === 'cleanup') return cleanup();
  throw new Error(`Unknown probe ${mode}`);
}

main().then(result => console.log(JSON.stringify({ ok: true, mode, runId, ...result })))
  .catch(error => { console.log(JSON.stringify({ ok: false, mode, runId, partialOrders: createdJobs, error: error.stack })); process.exitCode = 1; })
  .finally(() => sockets.forEach(socket => socket.close()));
