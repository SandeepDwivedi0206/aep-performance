// Generated deterministically by APE P5/P10 k6 Compiler
// Application: mock-shop | Journey: jrn-checkout-flow-f79ce40f | Workload: wl-mock-shop-concurrency
// CorrelationPlan: corr-jrn-checkout-flow-f79ce40f-d6af6401 | IR: 1.0.0
import http from 'k6/http';
import { check, group, sleep } from 'k6';

const BASE_URL = __ENV.APE_BASE_URL || __ENV.BASE_URL || __ENV.APE_TARGET_URL || 'http://127.0.0.1:4100';

export const options = {
  "scenarios": {
    "wl-mock-shop-concurrency": {
      "executor": "ramping-vus",
      "startVUs": 0,
      "stages": [
        {
          "duration": "15s",
          "target": 10
        },
        {
          "duration": "15s",
          "target": 10
        },
        {
          "duration": "15s",
          "target": 0
        }
      ]
    }
  },
  "thresholds": {
    "http_req_duration": [
      "p(95)<500",
      "p(99)<1000"
    ],
    "http_req_failed": [
      "rate<0.01"
    ]
  }
};

export default function () {
  const iterStartMs = Date.now();
  const vars = {};

  group('tx-cart_checkout::step-1', () => {
    const url = `${BASE_URL}/api/cart`;
    const params = {
      headers: {
      },
      tags: { stepId: 'step-1', transaction: 'tx-cart_checkout' },
    };
    const res = http.get(url, params);
    check(res, { 'step-1 status ok': (r) => [200].includes(r.status) });
    sleep(1);
  });

  group('tx-cart_checkout::step-2', () => {
    const url = `${BASE_URL}/api/cart/items`;
    const params = {
      headers: {
      'Content-Type': `application/json`,
      },
      tags: { stepId: 'step-2', transaction: 'tx-cart_checkout' },
    };
    const res = http.post(url, JSON.stringify({ requestId: `${__VU}-${__ITER}` }), params);
    check(res, { 'step-2 status ok': (r) => [201].includes(r.status) });
    sleep(1);
  });

  group('tx-cart_checkout::step-3', () => {
    const url = `${BASE_URL}/api/checkout`;
    const params = {
      headers: {
      'Content-Type': `application/json`,
      },
      tags: { stepId: 'step-3', transaction: 'tx-cart_checkout' },
    };
    const res = http.post(url, JSON.stringify({ requestId: `${__VU}-${__ITER}` }), params);
    check(res, { 'step-3 status ok': (r) => [201].includes(r.status) });
    sleep(1);
  });

}
