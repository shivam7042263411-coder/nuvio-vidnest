/**
 * Node entry point for the Reanime.cz subtitle addon.
 *
 * `core.js` holds the protocol logic; this file only adapts node:http to the
 * Web-standard fetch handler so the addon can also run on Cloudflare Workers
 * and Deno Deploy (see worker.js).
 *
 *   node reanime-subs/index.js
 *   PORT=8080 node reanime-subs/index.js
 */

import http from "node:http";
import { pathToFileURL } from "node:url";
import { handleRequest, MANIFEST } from "./core.js";

export function createServer() {
  return http.createServer(async (incoming, outgoing) => {
    const origin = "http://" + (incoming.headers.host || "localhost");
    const response = await handleRequest(
      new Request(origin + incoming.url, { method: incoming.method, headers: incoming.headers }),
      process.env
    );
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT) || 7000;
  createServer().listen(port, () => {
    console.log(MANIFEST.name + " on http://localhost:" + port + "/manifest.json");
  });
}

export { MANIFEST } from "./core.js";
export { getSubtitles, parseId, parseSubtitleTracks, isAss, languageCode } from "./core.js";