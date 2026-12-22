/**
 * Entrypoint for local-directory and package installs.
 *
 * OpenCode V2 loads a configured directory through `package.json` `exports` (or root `index`),
 * while V1 resolves the same file. The implementation lives in `src/`.
 */
export { default } from "./src/index.ts"
