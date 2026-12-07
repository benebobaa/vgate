/**
 * IBM MQ Advanced for Developers (docs/legacy.md, "IBM MQ"). The image starts only with IBM's developer licence
 * accepted, and vgate never accepts it for anyone: `acceptLicense: true` must be written in service.yaml. Published
 * for amd64 only, so it runs under emulation on arm64 hosts.
 * OWNED BY THE IBM MQ BUILDER: this skeleton only fixes the kind's name, image and ports.
 */
import type { DependencyKind } from './types.ts';

export const ibmmq: DependencyKind = {
  kind: 'ibmmq',
  defaultImage: 'icr.io/ibm-messaging/mq:9.4.5.1-r1',
  platform: 'linux/amd64',
  ports: { main: 1414, rest: 9443 },
  health: { exec: ['chkmqready'] },
  healthTimeout: 240,
  exports: (endpoint) => ({ host: endpoint.host, port: String(endpoint.ports.main) }),
};
