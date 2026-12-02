const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { parseEnv, promisify } = require('node:util');

const root = path.resolve(__dirname, '..');
const envFile = path.join(root, '.env');
const localEnv = fs.existsSync(envFile) ? parseEnv(fs.readFileSync(envFile, 'utf8')) : {};
const setting = (name, fallback) => process.env[name] ?? localEnv[name] ?? fallback;
const docker = [
  path.join(process.env.LOCALAPPDATA || '', 'Programs/DockerDesktop/resources/bin/docker.exe'),
  'C:/Program Files/Docker/Docker/resources/bin/docker.exe',
].find(file => fs.existsSync(file)) || 'docker';
const composeArgs = ['compose', '-f', 'compose.local.yaml', '-f', 'compose.scaling.yaml', '-f', 'compose.observability.yaml'];
const exec = promisify(execFile);

async function compose(...args) {
  const command = exec(docker, [...composeArgs, ...args], {
    cwd: root, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
  });
  if (args[0] === 'build' || args[0] === 'up' || args[0] === 'exec') {
    command.child.stdout.pipe(process.stdout);
    command.child.stderr.pipe(process.stderr);
  }
  return command;
}

async function origin(service, port) {
  const address = (await compose('port', service, port)).stdout.trim();
  assert(/^127\.0\.0\.1:[0-9]+$/.test(address), `${service} must be published on loopback`);
  return `http://${address}`;
}

async function fetchJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(6000) });
  assert(response.ok, `HTTP ${response.status} from ${new URL(url).pathname}`);
  return response.json();
}

async function until(description, check, timeout = 90000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await wait(1000);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function applicationLogs(since) {
  const { stdout, stderr } = await compose(
    'logs', '--no-log-prefix', '--no-color', '--since', since, 'api', 'inventory', 'worker',
  );
  const lines = `${stdout}\n${stderr}`.split(/\r?\n/).filter(Boolean);
  const entries = lines.flatMap(line => {
    try { return [JSON.parse(line)]; }
    catch { return []; }
  });
  return { lines, entries };
}

function trace(entries, id) {
  return entries.filter(entry => entry?.correlation_id === id)
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

async function verify() {
  const started = new Date().toISOString();
  const report = { started, ok: false };
  const orders = [];
  const password = setting('SCALING_DEMO_PASSWORD', 'LocalPerf2026!Demo');
  const customer = setting('SCALING_DEMO_EMAIL', 'perf.v1.customer001@example.com');
  const manager = setting('SCALING_DEMO_MANAGER_EMAIL', 'perf.v1.manager@example.com');
  let base;
  let adminToken;
  let stopped;

  async function api(method, route, { token, body, order = false } = {}) {
    const response = await fetch(base + route, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(order ? { 'Idempotency-Key': randomUUID() } : {}),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    return {
      status: response.status,
      data: await response.json(),
      id: response.headers.get('x-correlation-id'),
    };
  }

  async function login(email) {
    const login = await api('POST', '/auth/login', { body: { email, password } });
    assert.equal(login.status, 200, 'Local demo login failed. Check your performance demo seed.');
    assert(login.id && login.data.accessToken, 'Login must return a token and a correlation ID');
    return login;
  }

  try {
    const [apiUrl, prometheus, grafana, mailpit] = await Promise.all([
      origin('nginx', '80'), origin('prometheus', '9090'),
      origin('grafana', '3000'), origin('mailpit', '8025'),
    ]);
    base = apiUrl;
    const query = async expr => (await fetchJson(`${prometheus}/api/v1/query?query=${encodeURIComponent(expr)}`)).data.result;
    const activeAlerts = async () => (await fetchJson(`${prometheus}/api/v1/alerts`)).data.alerts;
    const firing = async name => (await activeAlerts()).find(alert => alert.labels.alertname === name && alert.state === 'firing');
    const messages = async () => (await fetchJson(`${mailpit}/api/v1/messages?limit=100`)).messages;
    const seenMail = new Set((await messages()).map(message => message.ID));
    const alertMail = (name, status) => until(`Mailpit [${status}] ${name}`, async () =>
      (await messages()).find(message => !seenMail.has(message.ID) && message.Subject === `[${status}] ${name}`));
    const queueSize = async () => Number((await query(
      'rabbitmq_detailed_queue_messages_ready{queue="orders.email"}',
    ))[0]?.value[1]);
    const byReplica = async () => Object.fromEntries((await query(
      'sum by (replica) (app_http_requests_total{route="/categories", method="GET"})',
    )).map(sample => [sample.metric.replica, Number(sample.value[1])]));
    const p95 = async () => Number((await query(
      '1000 * histogram_quantile(0.95, sum by (le) (rate(app_http_request_duration_seconds_bucket[1m])))',
    ))[0]?.value[1]);

    await until('three API scrape targets and RabbitMQ', async () => {
      const targets = await query('up{job=~"api|rabbitmq"}');
      return targets.filter(target => target.metric.job === 'api' && target.value[1] === '1').length === 3 &&
        targets.some(target => target.metric.job === 'rabbitmq' && target.value[1] === '1');
    });
    const dashboard = await fetchJson(`${grafana}/api/dashboards/uid/ecommerce-observability`);
    const grafanaProbe = await fetchJson(
      `${grafana}/api/datasources/proxy/uid/ecommerce-prometheus/api/v1/query?query=up`,
    );
    assert.equal(dashboard.dashboard.panels.length, 4);
    assert(grafanaProbe.data.result.length >= 4, 'Grafana must be able to query the scrape targets');
    assert.equal((await compose('ps', '-q', 'worker')).stdout.trim().split(/\r?\n/).filter(Boolean).length, 3);

    const customerLogin = await login(customer);
    const token = customerLogin.data.accessToken;
    adminToken = (await login(manager)).data.accessToken;
    const products = await api('GET', '/products?limit=100', { token });
    assert.equal(products.status, 200);
    const product = products.data.data.find(item => item.isActive && item.availableQuantity >= 8);
    assert(product, 'A local active product needs at least eight available items');
    const body = { items: [{ productId: product.id, quantity: 1 }] };
    const place = () => api('POST', '/orders', { token, body, order: true });

    console.log('k6: 600 GET /categories through Nginx over 30 seconds.');
    const before = await byReplica();
    const k6 = await compose('run', '--rm', '--no-deps', '-T', 'k6-observability');
    const counts = await until('new HTTP traffic on all three replicas', async () => {
      const deltas = Object.fromEntries(Object.entries(await byReplica())
        .map(([replica, total]) => [replica, total - (before[replica] ?? 0)])
        .filter(([, delta]) => delta > 0));
      const total = Object.values(deltas).reduce((sum, count) => sum + count, 0);
      return Object.keys(deltas).length === 3 && total >= 600 ? deltas : null;
    }, 30000);
    report.load = { requestsByReplica: counts, prometheusP95Ms: await p95(), k6: k6.stdout.trim() };
    assert(Number.isFinite(report.load.prometheusP95Ms));
    console.log(JSON.stringify(counts));

    console.log('Stopping the three workers and creating eight local demo orders.');
    await until('an empty order email queue', async () => await queueSize() === 0);
    stopped = 'worker';
    await compose('stop', stopped);
    for (let i = 0; i < 8; i++) {
      const result = await place();
      assert.equal(result.status, 201, 'Demo order creation failed');
      orders.push({ id: result.data.id, correlationId: result.id });
    }
    const backlog = await until('queue backlog alert', () => firing('OrderEmailQueueBacklog'));
    await alertMail('OrderEmailQueueBacklog', 'firing');
    report.queueAlert = { state: backlog.state, ready: await queueSize(), email: true };
    console.log(`Queue alert firing with ${report.queueAlert.ready} waiting jobs.`);
    await compose('start', stopped);
    stopped = undefined;

    const correlationId = orders[0].correlationId;
    assert(correlationId);
    report.trace = await until('a complete order trace', async () => {
      const entries = trace((await applicationLogs(started)).entries, correlationId);
      const matches = (service, event, filter = () => true) =>
        entries.some(entry => entry.service === service && entry.event === event && filter(entry));
      return matches('api', 'http.request.completed', entry => entry.route === '/orders' && entry.status_code === 201) &&
        matches('inventory', 'grpc.request.completed', entry => entry.grpc_method === 'ReserveStock' && entry.grpc_code === 0) &&
        matches('api', 'outbox.email.published', entry => entry.order_id === orders[0].id) &&
        matches('worker', 'worker.email.sent', entry => entry.order_id === orders[0].id)
        ? entries : null;
    });
    await alertMail('OrderEmailQueueBacklog', 'resolved');
    report.queueAlert.resolved = true;
    console.log(`Order trace: ${correlationId}`);

    console.log('Stopping Inventory and sending order requests to observe HTTP 503.');
    stopped = 'inventory';
    await compose('stop', stopped);
    const statuses = {};
    for (let batch = 0; batch < 10 && !report.failureAlert; batch++) {
      const results = await Promise.all(Array.from({ length: 5 }, place));
      for (const result of results) {
        if (result.status === 201) orders.push({ id: result.data.id });
        statuses[result.status] = (statuses[result.status] ?? 0) + 1;
      }
      assert(results.every(result => result.status === 503), 'Expected HTTP 503 while Inventory was stopped');
      await wait(4000);
      const alert = await firing('ApiHighFailureRatio');
      if (alert) report.failureAlert = { state: alert.state, ratio: Number(alert.value), statuses };
    }
    assert(report.failureAlert, 'HTTP 5xx alert did not fire');
    await alertMail('ApiHighFailureRatio', 'firing');
    report.failureAlert.email = true;
    console.log('HTTP failure ratio alert firing.');
    await compose('start', stopped);
    stopped = undefined;

    const logs = await applicationLogs(started);
    const loginLogs = trace(logs.entries, customerLogin.id);
    assert(loginLogs.some(entry => entry.route === '/auth/login' && entry.status_code === 200));
    assert(!logs.lines.some(line => [password, token, adminToken].some(secret => line.includes(secret))),
      'Demo credentials appeared in application logs');
    report.logPrivacy = { successfulLoginInJson: true, passwordOrJwtFound: false };
    report.ok = true;
  } catch (error) {
    report.failure = error.message;
    throw error;
  } finally {
    try {
      if (stopped) await compose('start', stopped);
      if (adminToken && orders.length) {
        await until('Inventory health', async () =>
          JSON.parse((await compose('ps', '--format', 'json', 'inventory')).stdout).Health === 'healthy');
        for (const order of orders) {
          assert.equal((await api('PATCH', `/orders/${order.id}/status`, {
            token: adminToken, body: { status: 'CANCELLED' },
          })).status, 200, `Could not cancel demo order ${order.id}`);
        }
      }
      report.cancelledDemoOrders = orders.map(order => order.id);
    } catch (error) {
      report.ok = false;
      report.cleanupFailure = error.message;
    }
    const directory = path.join(root, 'performance', 'observability-results');
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, `${started.replace(/[:.]/g, '-')}-local-demo.json`);
    fs.writeFileSync(file, JSON.stringify(report, null, 2) + '\n');
    console.log(`Report: ${file}`);
    if (report.cleanupFailure) throw new Error(report.cleanupFailure);
  }
}

async function main() {
  const [mode, id, since = '2h'] = process.argv.slice(2);
  if (mode === 'up') {
    if (id !== '--no-build') {
      console.log('Building the Main API and Inventory images...');
      await compose('build', 'main-migrate', 'inventory-migrate');
    }
    console.log('Starting the local stack and enabling RabbitMQ metrics...');
    await compose('up', '-d', '--no-build', '--wait');
    // Enable the plugin in place to keep the broker and its existing node data.
    await compose('exec', '-T', 'rabbitmq', 'rabbitmq-plugins', 'enable', 'rabbitmq_prometheus');
    console.log(`Grafana: ${await origin('grafana', '3000')}/d/ecommerce-observability`);
    return;
  }
  if (mode === 'verify') return verify();
  assert.equal(mode, 'trace', 'Use up, verify, or trace <correlation-id> [since]');
  assert(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id ?? ''),
    'Provide the X-Correlation-Id from the API response');
  const entries = trace((await applicationLogs(since)).entries, id);
  assert(entries.length, 'No matching logs in the selected time window');
  for (const entry of entries) console.log(JSON.stringify(entry));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
