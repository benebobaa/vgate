/**
 * The openbao kind (OpenBao in dev mode, `bao` CLI and BAO_* variables) and the Secrets helper on the real image.
 * Skipped unless VGATE_DOCKER_TESTS=1; the containers (m7kv-openbao, m7kv-idle) are removed in `finally`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openbao } from '../env/catalog/openbao.ts';
import { healthRefusesIdleContainer, RUN_DOCKER } from './kv-docker-support.ts';
import { exerciseSecrets } from './vault-docker-support.ts';

describe('openbao on the real image', { skip: !RUN_DOCKER }, () => {
  it('starts in dev mode with its own definition, seeds secrets once healthy, and the helper asserts what a service wrote', async () => {
    await exerciseSecrets(openbao, 'm7kv-openbao', ['bao', 'version']);
  });

  it('the health check is not satisfied by a container that is not running openbao', () => {
    assert.equal(healthRefusesIdleContainer(openbao, 'm7kv-idle'), true);
  });
});
