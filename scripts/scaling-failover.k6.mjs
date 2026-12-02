import { check } from 'k6';
import exec from 'k6/execution';
import http from 'k6/http';
import { Counter } from 'k6/metrics';

const rate = Number(__ENV.FAILOVER_RPS ?? 10);
const duration = __ENV.FAILOVER_DURATION ?? '90s';
if (!Number.isSafeInteger(rate) || rate < 1) {
  throw new Error('FAILOVER_RPS must be a positive integer');
}

const responses = new Counter('failover_responses');

export const options = {
  discardResponseBodies: true,
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
  scenarios: {
    failover: {
      executor: 'constant-arrival-rate',
      rate,
      timeUnit: '1s',
      duration,
      preAllocatedVUs: Math.max(rate, 5),
      maxVUs: Math.max(rate * 4, 10),
      gracefulStop: '5s',
    },
  },
};

export default function () {
  const response = http.get('http://nginx/health', { timeout: '3s', redirects: 0 });
  const instance = response.headers?.['X-App-Instance'] ?? '-';
  const ok = check(response, {
    'HTTP 200 from an API replica': (res) => res.status === 200 && instance !== '-',
  });
  responses.add(1, { status: String(response.status), instance });

  // Keep the live display readable while recording every result in the JSON output.
  if (!ok || exec.scenario.iterationInTest % rate === 0) {
    const elapsed = ((Date.now() - exec.scenario.startTime) / 1000).toFixed(1);
    const latency = (response.timings?.duration ?? 0).toFixed(1);
    console.log(`+${elapsed}s HTTP=${response.status} API=${instance} ${latency}ms`);
  }
}
