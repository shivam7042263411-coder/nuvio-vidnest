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
  // env carries the secrets (SUBDL_API_KEY); nothing is baked into the bundle.
  fetch: (request, env) => handleRequest(request, env)
};