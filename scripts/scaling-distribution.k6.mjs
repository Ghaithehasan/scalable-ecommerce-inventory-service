import { check, fail, sleep } from 'k6';
import http from 'k6/http';
import { Counter } from 'k6/metrics';
import ws from 'k6/ws';

const requestsPerPhase = 60;
const algorithms = ['round-robin', 'least-conn', 'ip-hash'];
const comparisons = new Counter('distribution_comparisons_completed');
const responses = new Counter('distribution_responses');

export const options = {
  discardResponseBodies: true,
  scenarios: {
    distribution: {
      executor: 'per-vu-iterations',
      vus: 1,
      iterations: 1,
      maxDuration: '75s',
      gracefulStop: '0s',
    },
  },
  thresholds: {
    checks: ['rate==1'],
    distribution_comparisons_completed: [`count==${algorithms.length}`],
  },
};

function upstream(response) {
  return (response?.headers?.['X-Demo-Upstream'] ?? '').split(',').pop().trim();
}

function measure(algorithm, host, phase, peers) {
  const tags = { algorithm, phase };
  const counts = {};
  let errors = 0;

  for (let index = 0; index < requestsPerPhase; index++) {
    const response = http.get(`http://${host}/health`, { tags, timeout: '2s', redirects: 0 });
    const instance = response.headers?.['X-App-Instance'] ?? '';
    const address = upstream(response);
    const ok = check(response, {
      'HTTP 200 with a known API instance and upstream address': (res) => res.status === 200 && !!instance && !!address,
    }, tags);
    if (ok) {
      counts[instance] = (counts[instance] ?? 0) + 1;
      peers[address] = instance;
    } else {
      errors++;
    }
    responses.add(1, { ...tags, instance: instance || '-', status: String(response.status) });
    // Space the short requests so the ongoing WebSocket is easy to distinguish.
    sleep(0.05);
  }
  return { phase, counts, errors };
}

function compare(algorithm, peers) {
  const host = `nginx-demo-${algorithm}`;
  console.log(`\nRunning ${algorithm}: ${requestsPerPhase} HTTP requests before, during and after a WebSocket`);
  const before = measure(algorithm, host, 'before_socket', peers);
  const instances = [...new Set(Object.values(peers))].sort();
  const expectedBefore = algorithm === 'ip-hash' ? 1 : 3;
  if (before.errors || instances.length !== 3 || Object.keys(before.counts).length !== expectedBefore) {
    fail(`Expected ${expectedBefore} replicas to answer the ${algorithm} baseline with all 3 APIs running. Observed ${JSON.stringify(before)}.`);
  }

  let during;
  const upgrade = ws.connect(`ws://${host}/socket.io/?EIO=4&transport=websocket`, { tags: { algorithm } }, (socket) => {
    socket.setTimeout(() => socket.close(), 10000);
    socket.on('message', (packet) => {
      // Engine.IO's opening packet confirms the transport. The test only needs
      // the open connection; it doesn't send any Socket.IO application events.
      if (!during && packet.startsWith('0{')) {
        during = measure(algorithm, host, 'socket_open', peers);
        socket.close();
      }
    });
  });
  const socketInstance = peers[upstream(upgrade)];
  if (!during || upgrade?.status !== 101 || !instances.includes(socketInstance)) {
    fail(`Could not confirm the WebSocket or identify its API. HTTP ${upgrade?.status ?? 'n/a'}.`);
  }
  sleep(0.5);
  const after = measure(algorithm, host, 'after_socket', peers);

  const ordered = [socketInstance, ...instances.filter((instance) => instance !== socketInstance)];
  const rows = [before, during, after].map(({ phase, counts, errors }) =>
    `${phase.padEnd(14)} | ${ordered.map((instance) => String(counts[instance] ?? 0).padStart(12)).join(' | ')} | ${errors}`);
  console.log([
    `${algorithm} | WebSocket API: ${socketInstance} | ${requestsPerPhase} requests per phase`,
    `${'phase'.padEnd(14)} | ${ordered.join(' | ')} | errors`,
    ...rows,
  ].join('\n'));

  const expected = algorithm === 'ip-hash' ? check([before, during, after], {
    'requests from one client IP stay on the same replica in all phases': (phases) =>
      phases.every(({ counts }) => counts[socketInstance] === requestsPerPhase),
  }, { algorithm }) : check(during, {
    'open WebSocket has the expected effect on HTTP distribution': ({ counts }) => {
      const servedBySocket = counts[socketInstance] ?? 0;
      const otherReplicasServed = ordered.slice(1).every((instance) => counts[instance] > 0);
      return otherReplicasServed && (algorithm === 'least-conn' ? servedBySocket === 0 : servedBySocket > 0);
    },
    'all replicas serve HTTP again after closing the WebSocket': () => instances.every((instance) => after.counts[instance] > 0),
  }, { algorithm });
  if (expected && during.errors === 0 && after.errors === 0) comparisons.add(1);
}

export default function () {
  comparisons.add(0);
  // Learn the three replica IDs from Round Robin. IP Hash only serves this client from one of them.
  const peers = {};
  for (const algorithm of algorithms) compare(algorithm, peers);
}
