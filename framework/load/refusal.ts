/**
 * Load against a shared environment (staging, production) is a decision, never a default: the environment says so
 * with `allowLoad: true`. `vgate perf` and `vgate load` both ask this one function.
 */
import type { ServiceConfig } from '../config.ts';

/** Why load may not be sent to the service's environment, or undefined when it may. */
export function sharedEnvironmentRefusal(svc: Pick<ServiceConfig, 'name' | 'env'>): string | undefined {
  if (svc.env.disposable || svc.env.allowLoad === true) return undefined;
  return (
    `k6 refused: environment ${svc.env.name} is not disposable. Load against it needs ` +
    `environments.${svc.env.name}.allowLoad: true in ${svc.name}'s service.yaml (docs/after-deploy.md).`
  );
}

/**
 * Load on anything vgate did not start and seal itself (a shared environment, a stack the person started, an app that
 * runs as a host command) is a decision: `environments.<env>.allowLoad: true`. `vgate load` asks this; a disposable
 * environment is no exception, because disposable says what the tests may break, not what a load may reach.
 */
export function unsealedRefusal(svc: Pick<ServiceConfig, 'name' | 'env'>, why: string): string | undefined {
  if (svc.env.allowLoad === true) return undefined;
  return (
    `load refused: ${why}. Load against it needs environments.${svc.env.name}.allowLoad: true in ` +
    `${svc.name}'s service.yaml (docs/load.md).`
  );
}
