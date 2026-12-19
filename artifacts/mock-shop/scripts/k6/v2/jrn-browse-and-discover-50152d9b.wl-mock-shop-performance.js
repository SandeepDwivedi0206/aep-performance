// Generated deterministically by APE P5/P10 k6 Compiler
// Application: mock-shop | Journey: jrn-browse-and-discover-50152d9b | Workload: wl-mock-shop-performance
// CorrelationPlan: corr-jrn-browse-and-discover-50152d9b-7db50ae3 | IR: 1.0.0
import http from 'k6/http';
import { check, group, sleep } from 'k6';

const BASE_URL = __ENV.APE_BASE_URL || __ENV.BASE_URL || __ENV.APE_TARGET_URL || 'http://127.0.0.1:4100';

export const options = {
  "scenarios": {
    "wl-mock-shop-performance": {
      "executor": "ramping-vus",
      "startVUs": 0,
      "stages": [
        {
          "duration": "3s",
          "target": 5
        },
        {
          "duration": "10s",
          "target": 5
        },
        {
          "duration": "2s",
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

  group('tx-browse_catalog / step-1', () => {
    const url = `${BASE_URL}/api/products`;
    const params = {
      headers: {
      },
      tags: { stepId: 'step-1', transaction: 'tx-browse_catalog' },
    };
    const res = http.get(url, params);
    check(res, { 'step-1 status ok': (r) => [200].includes(r.status) });
    try {
      const body = res.json();
      vars.id = body?.['items']?.[0]?.['id'];
    } catch {
      vars.id = '';
    }
    check(vars.id, { 'extracted id': (v) => Boolean(v) });
    sleep(1);
  });

  group('tx-detail_view / step-2', () => {
    const url = `${BASE_URL}/api/products/${vars.id}`;
    const params = {
      headers: {
      },
      tags: { stepId: 'step-2', transaction: 'tx-detail_view' },
    };
    const res = http.get(url, params);
    check(res, { 'step-2 status ok': (r) => [200].includes(r.status) });
    sleep(1);
  });

}
