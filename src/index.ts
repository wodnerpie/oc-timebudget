/**
 * oc-timebudget — OpenCode time-budget plugin.
 *
 * Default export is one object consumed by both runtimes:
 *  - OpenCode V2 reads `id` and `setup` (Promise plugin form) and ignores `server`.
 *  - OpenCode V1 (1.18.29+) reads `id` and `server` and ignores `setup`.
 */
import { createV1Server } from "./v1.ts"
import { createV2Plugin } from "./v2.ts"

const plugin = {
  ...createV2Plugin(),
  server: createV1Server,
}

export default plugin
