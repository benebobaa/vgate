/**
 * An SFTP server (docs/legacy.md, "SFTP and batch files"): linuxserver/openssh-server, one user with a password and
 * the folders a service drops and picks files in.
 * OWNED BY THE FILES BUILDER: this skeleton only fixes the kind's name, image and ports.
 */
import type { DependencyKind } from './types.ts';

export const sftp: DependencyKind = {
  kind: 'sftp',
  defaultImage: 'linuxserver/openssh-server:10.3_p1-r2-ls245',
  ports: { main: 2222 },
  health: { tcp: { port: 'main' } },
  exports: (endpoint) => ({ host: endpoint.host, port: String(endpoint.ports.main) }),
};
