/**
 * The vault kind (HashiCorp Vault in dev mode) and the Secrets helper on the real image. Skipped unless
 * VGATE_DOCKER_TESTS=1; the containers (m7kv-vault, m7kv-idle) are removed in `finally`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { vault } from '../env/catalog/vault.ts';
import { healthRefusesIdleContainer, RUN_DOCKER } from './kv-docker-support.ts';
import { exerciseSecrets } from './vault-docker-support.ts';

describe('vault on the real image', { skip: !RUN_DOCKER }, () => {
  it('starts in dev mode with its own definition, seeds secrets once healthy, and the helper asserts what a service wrote', async () => {
    await exerciseSecrets(vault, 'm7kv-vault', ['vault', 'version']);
  });

  it('the health check is not satisfied by a container that is not running vault', () => {
    assert.equal(healthRefusesIdleContainer(vault, 'm7kv-idle'), true);
  });
});
