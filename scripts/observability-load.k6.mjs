import { check } from 'k6';
import http from 'k6/http';

const base = 'http://nginx';

export const options = {
  discardResponseBodies: true,
  scenarios: {
    categories: {
      executor: 'constant-arrival-rate',
      rate: Number(__ENV.OBS_LOAD_RATE || 20),
      timeUnit: '1s',
      duration: __ENV.OBS_LOAD_DURATION || '30s',
      preAllocatedVUs: 20,
    },
  },
  thresholds: { checks: ['rate==1'], dropped_iterations: ['count==0'] },
};

export function setup() {
  const response = http.post(`${base}/auth/login`, JSON.stringify({
    email: __ENV.DEMO_EMAIL,
    password: __ENV.DEMO_PASSWORD,
  }), {
    headers: { 'Content-Type': 'application/json' },
    responseType: 'text',
  });
  if (response.status !== 200) {
    throw new Error(`Demo login failed (HTTP ${response.status}). Verify the local demo account.`);
  }
  return { token: response.json('accessToken') };
}

export default function ({ token }) {
  const response = http.get(`${base}/categories`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  check(response, {
    'category list returned HTTP 200 from an API replica': result =>
      result.status === 200 && Boolean(result.headers['X-App-Instance']),
  });
}
