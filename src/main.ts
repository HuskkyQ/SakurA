/**
 * Package entry point. The Pi-specific CLI assembly lives under `src/pi/` so
 * this file remains a stable, host-neutral entry for the published binary.
 */
export { main } from "./pi/cli.js";
export type { CliHooks, CliIo } from "./pi/cli.js";
