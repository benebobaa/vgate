/**
 * Stands in for `@grpc/proto-loader` inside the simulator bundle (framework/env/catalog/grpc-sim.ts aliases to it).
 * `@grpc/grpc-js` requires that package lazily, only for its channelz and ORCA services, which the simulator never
 * starts. Without this, the bundle would carry the package and a second copy of protobufjs (the one it depends on).
 */
function notBundled(): never {
  throw new Error('@grpc/proto-loader is not part of the vgate gRPC simulator (channelz and ORCA are not served)');
}

export const loadSync = notBundled;
export const load = notBundled;
