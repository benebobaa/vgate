// k6 script of the `list-charges` scenario (../load.yaml): one customer asks for their charges, the way the shop's
// order page does. vgate sets the arrival rate and the window and passes BASE_URL, AUTH_HEADER and AUTH_VALUE; the
// script only says what one iteration does. Its own `options` are ignored (docs/load.md).
import http from 'k6/http';
import { check } from 'k6';

export default function () {
  // Ten customers, cust-load-0 to cust-load-9, each with twenty charges (seed.sql): every request reads twenty real
  // rows, and the database sees more than one filter value.
  const customer = `cust-load-${__VU % 10}`;
  // The header only when the scenario has a user: an anonymous scenario gets no AUTH_HEADER and sends none.
  const headers = __ENV.AUTH_HEADER ? { [__ENV.AUTH_HEADER]: __ENV.AUTH_VALUE } : {};
  const res = http.get(`${__ENV.BASE_URL}/charges?customer=${customer}`, { headers });
  // Informational only: vgate judges the status the proxy saw (4xx and 5xx are errors), not these checks.
  check(res, { 'status is 200': (r) => r.status === 200 });
}
