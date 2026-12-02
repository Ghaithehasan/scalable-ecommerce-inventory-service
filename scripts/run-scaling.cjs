const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');

const root = path.resolve(__dirname, '..');
const dockerCandidates = process.platform === 'win32' ? [
  path.join(process.env.LOCALAPPDATA || '', 'Programs/DockerDesktop/resources/bin/docker.exe'),
  'C:/Program Files/Docker/Docker/resources/bin/docker.exe',
] : [];
const docker = dockerCandidates.find(file => fs.existsSync(file)) || 'docker';
const compose = ['compose', '-f', 'compose.local.yaml', '-f', 'compose.scaling.yaml'];
const mode = process.argv[2] || 'verify';
const runId = randomUUID();
const output = path.join(root, 'performance/scalability-results');
const report = { ok: false, runId, generatedAt: new Date().toISOString(), checks: {} };
let stoppedApi;
let pausedWorkers = [];
let orders = [];

function execute(args, live = false) {
  return new Promise((resolve, reject) => {
    const process = spawn(docker, args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    process.stdout.on('data', chunk => { stdout += chunk; if (live) global.process.stdout.write(chunk); });
    process.stderr.on('data', chunk => { stderr += chunk; if (live) global.process.stderr.write(chunk); });
    process.on('error', reject);
    process.on('exit', code => code === 0 ? resolve({ stdout, stderr }) : reject(Object.assign(new Error(`Docker exited ${code}: ${stderr || stdout}`), { stdout })));
  });
}

async function c(args, live = false) { return execute([...compose, ...args], live); }
async function containers(service) {
  return (await c(['ps', '-q', service])).stdout.trim().split(/\r?\n/).filter(Boolean);
}
async function inspect(ids) { return JSON.parse((await execute(['inspect', ...ids])).stdout); }
async function until(callback, label, milliseconds = 60000) {
  const end = Date.now() + milliseconds;
  while (Date.now() < end) {
    if (await callback()) return;
    await wait(1000);
  }
  throw new Error(`${label} timed out`);
}

async function probe(name, extra = [], env = []) {
  const args = ['run', '--rm', '--no-deps', '-T', ...env.flatMap(pair => ['-e', pair]), 'scaling-checks', name, runId, ...extra];
  let result;
  try { result = await c(args); }
  catch (error) { result = { stdout: error.stdout || '', stderr: error.message }; }
  const line = result.stdout.trim().split(/\r?\n/).findLast(line => line.startsWith('{"ok":'));
  if (!line) throw new Error(`No JSON report from ${name}: ${result.stdout || result.stderr}`);
  const data = JSON.parse(line);
  if (data.partialOrders?.length) orders = data.partialOrders;
  if (!data.ok) throw new Error(data.error);
  return data;
}

async function rabbitQueue() {
  const port = (await c(['port', 'rabbitmq', '15672'])).stdout.trim();
  const result = await fetch(`http://${port}/api/queues/%2F/orders.email`, {
    headers: { Authorization: `Basic ${Buffer.from('ecommerce:local-demo-only').toString('base64')}` },
    signal: AbortSignal.timeout(5000),
  });
  assert(result.ok, 'RabbitMQ management API failed');
  return result.json();
}

async function verifyWorkers() {
  console.log('Checking three email workers on the same queue...');
  await until(async () => (await rabbitQueue()).consumers === 3, 'Three consumers');
  const workerIds = await containers('worker');
  assert.equal(workerIds.length, 3);
  // Keep all consumers registered before the batch arrives. Starting stopped
  // workers one by one lets the first ready worker finish a tiny batch alone.
  // Pause briefly instead; prefetch reserves one message for each consumer.
  pausedWorkers = workerIds;
  await execute(['pause', ...workerIds]);
  const jobs = await probe('jobs');
  orders = jobs.orders;
  await until(async () => {
    const queue = await rabbitQueue();
    return queue.messages_ready + queue.messages_unacknowledged >= orders.length;
  }, 'Twelve queued emails', 20000);
  const since = new Date().toISOString();
  await execute(['unpause', ...workerIds]);
  pausedWorkers = [];
  const names = Object.fromEntries((await inspect(workerIds)).map(c => [c.Id, c.Name.replace(/^\//, '')]));
  const assignments = {};
  await until(async () => {
    for (const id of workerIds) {
      const logs = await execute(['logs', '--since', since, id]);
      const output = logs.stdout + '\n' + logs.stderr;
      const sentOrders = new Set();
      for (const line of output.split(/\r?\n/)) {
        if (!line.startsWith('{')) continue;
        try {
          const entry = JSON.parse(line);
          if (entry.event === 'worker.email.sent') sentOrders.add(entry.order_id);
        } catch {
          // Other process output is irrelevant to the delivery check.
        }
      }
      assignments[names[id]] = orders
        .filter(order => sentOrders.has(order.id) || output.includes(`Sent confirmation for order ${order.number}`))
        .map(order => order.id);
    }
    return new Set(Object.values(assignments).flat()).size === orders.length;
  }, 'Email delivery by the three workers');
  assert.equal(Object.keys(assignments).length, 3);
  assert(Object.values(assignments).every(ids => ids.length > 0), 'All three workers must participate');
  assert.equal(Object.values(assignments).flat().length, orders.length, 'An order appeared in multiple worker logs');

  const mailpitPort = (await c(['port', 'mailpit', '8025'])).stdout.trim();
  const mail = await (await fetch(`http://${mailpitPort}/api/v1/messages?limit=100`)).json();
  assert(orders.every(order => mail.messages.some(m => m.Subject.includes(order.number))), 'Missing Mailpit message');
  const ids = orders.map(order => order.id);
  assert(ids.every(Number.isSafeInteger));
  const sql = `SELECT count(*) FROM order_email_outbox WHERE order_id IN (${ids.join(',')})`;
  const pending = await c(['exec', '-T', 'postgres', 'sh', '-c', 'psql -U "$MAIN_DB_USER" -d "$MAIN_DB_NAME" -At -c "$1"', '--', sql]);
  assert.equal(pending.stdout.trim(), '0');
  report.checks.workers = { consumers: (await rabbitQueue()).consumers, jobs: orders, assignments, deliveredToMailpit: true, pendingOutboxRows: 0 };
  report.checks.workerDemoCleanup = await probe('cleanup', [], [`ORDER_IDS=${ids.join(',')}`]);
  orders = [];
  console.log(`Workers shared 12 emails: ${Object.entries(assignments).map(([name, jobs]) => `${name}=${jobs.length}`).join(', ')}`);
}

async function verify() {
  const apis = await containers('api');
  assert.equal(apis.length, 3, 'Start scaling mode first with npm run scaling:up');
  console.log('Checking shared state, JWT, sockets and cross-replica orders...');
  report.checks.features = await probe('features');
  console.log('Sending 500 requests through Nginx with 20 concurrent requests...');
  report.checks.allReplicas = await probe('load', ['500', '3']);
  console.log(JSON.stringify(report.checks.allReplicas.instances));

  stoppedApi = apis[0];
  const stopped = (await inspect([stoppedApi]))[0];
  report.stoppedReplica = { name: stopped.Name.replace(/^\//, ''), instance: stopped.Config.Hostname };
  console.log(`Stopping ${report.stoppedReplica.name} and sending another 500 requests...`);
  await execute(['stop', '--time', '10', stoppedApi]);
  report.checks.oneReplicaStopped = await probe('load', ['500', '2']);
  assert(!report.checks.oneReplicaStopped.instances[stopped.Config.Hostname]);
  await execute(['start', stoppedApi]);
  await until(async () => (await inspect([stoppedApi]))[0].State.Health?.Status === 'healthy', 'Replica restart');
  stoppedApi = undefined;
  // Nginx's passive failure cooldown and DNS refresh must both elapse.
  await wait(6000);
  report.checks.recovered = await probe('load', ['60', '3']);
  await verifyWorkers();
  report.ok = true;
}

function writeReport() {
  fs.mkdirSync(output, { recursive: true });
  const text = JSON.stringify(report, null, 2) + '\n';
  const filename = `${report.generatedAt.replace(/[:.]/g, '-')}.json`;
  fs.writeFileSync(path.join(output, filename), text);
  fs.writeFileSync(path.join(output, 'latest.json'), text);
  const lines = ['# Local scalability evidence', '', `Run ${report.runId}`, '', `Passed: ${report.ok}`, '',
    '| Scenario | Requests | HTTP 200 | Instance counts | p50 ms | p95 ms | p99 ms |',
    '| --- | ---: | ---: | --- | ---: | ---: | ---: |'];
  for (const key of ['allReplicas', 'oneReplicaStopped', 'recovered']) {
    const check = report.checks[key];
    if (check) lines.push(`| ${key} | ${check.requests} | ${check.statuses[200] || 0} | ${JSON.stringify(check.instances)} | ${check.p50ms} | ${check.p95ms} | ${check.p99ms} |`);
  }
  if (report.checks.features) {
    const f = report.checks.features;
    lines.push('', `Memory rate-limit fixture accepted ${f.rateLimitStorage.beforeMemoryAccepted}/15 with a limit of 5. Shared Redis accepted ${f.rateLimitStorage.afterRedisAccepted}/15.`, '',
      'Live login responses across three APIs: ' + JSON.stringify(f.liveSharedLoginLimit), '',
      'Original polling fixture returned HTTP 400 for a session sent to another server. WebSocket through Nginx and Redis broadcasts passed.', '',
      'JWT, idempotent order replay, product cache invalidation and live Inventory stock passed across replicas.');
  }
  if (report.checks.workers) lines.push('', '## Email workers', '', '```json', JSON.stringify(report.checks.workers.assignments, null, 2), '```', '', '12 emails appeared in Mailpit. The demo orders were cancelled to restore stock.');
  if (report.error) lines.push('', `Failure: ${report.error}`);
  fs.writeFileSync(path.join(output, 'latest.md'), lines.join('\n') + '\n');
  console.log(`Report: ${path.join(output, 'latest.md')}`);
}

async function main() {
  if (mode === 'up') {
    await c(['config', '--quiet']);
    if (!process.argv.includes('--no-build')) await c(['build', 'main-migrate', 'inventory-migrate', 'scaling-checks'], true);
    await c(['up', '-d', '--no-build', '--wait', 'nginx', 'worker'], true);
    console.log('Three APIs and three email workers are running. API URL: http://127.0.0.1:3000');
  } else if (mode === 'compare') {
    await c([
      'up', '--no-build', '--no-log-prefix', '--attach', 'k6-distribution',
      '--exit-code-from', 'k6-distribution',
      'nginx-demo-round-robin', 'nginx-demo-least-conn', 'nginx-demo-ip-hash', 'k6-distribution',
    ], true);
    console.log(`Measurements: ${path.join(output, 'k6-distribution.json')}`);
  } else if (mode === 'single') {
    await c(['stop', 'nginx']);
    await execute(['compose', '-f', 'compose.local.yaml', 'up', '-d', '--no-build', '--wait', '--scale', 'api=1', '--scale', 'worker=1', 'api', 'worker'], true);
    console.log('Returned to one API and one worker with the existing database volumes.');
  } else if (mode === 'verify') {
    try { await verify(); }
    finally {
      try {
        if (stoppedApi) await execute(['start', stoppedApi]);
        if (pausedWorkers.length) await execute(['unpause', ...pausedWorkers]);
        if (orders.length) report.checks.workerDemoCleanup = await probe('cleanup', [], [`ORDER_IDS=${orders.map(o => o.id).join(',')}`]);
      } catch (error) { report.cleanupError = error.message; }
    }
  } else throw new Error('Use up, verify, compare, or single');
}

main().catch(error => { report.error = error.message; console.error(error.message); process.exitCode = 1; })
  .finally(() => { if (mode === 'verify') writeReport(); });
