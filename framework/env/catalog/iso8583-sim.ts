/**
 * vgate's ISO 8583 simulator (docs/legacy.md, "ISO 8583"): a framed TCP listener and a WireMock-shaped admin API,
 * running vgate's own simulator files (written into the environment directory by `files`) in a pinned Node image.
 * OWNED BY THE ISO 8583 BUILDER: this skeleton only fixes the kind's name, image and ports.
 */
import type { DependencyKind } from './types.ts';

export const iso8583Sim: DependencyKind = {
  kind: 'iso8583-sim',
  defaultImage: 'node:24.23.0-alpine3.24',
  ports: { main: 8583, admin: 8080 },
  health: { http: { port: 'admin', path: '/__admin/health' } },
  exports: (endpoint) => ({
    host: endpoint.host,
    port: String(endpoint.ports.main),
    adminUrl: `http://${endpoint.host}:${endpoint.ports.admin}`,
  }),
};
