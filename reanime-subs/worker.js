/**
 * Cloudflare Workers / Deno Deploy entry point.
 *
 *   Cloudflare: connect this repo, root directory `reanime-subs`, then deploy.
 *   Deno Deploy: point the entrypoint at `reanime-subs/worker.js`.
 *
 * The default export is the standard fetch handler; core.js does the work.
 */

import { handleRequest } from "./core.js";

export default {
  fetch: handleRequest
};