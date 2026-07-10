// Minimal OIDC discovery + JWKS stub for e2e runs. Serves the issuer metadata
// and a public JWKS from /data/jwks.json. Tokens are signed by the e2e driver
// with the matching private key. Never used in production deployments.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";

const port = Number(process.env.PORT ?? "8081");
const issuer = process.env.ISSUER ?? `http://oidc-stub:${port}`;
const jwks = readFileSync(process.env.JWKS_PATH ?? "/data/jwks.json", "utf8");

const discovery = JSON.stringify({
  issuer,
  jwks_uri: `${issuer}/jwks`,
  authorization_endpoint: `${issuer}/authorize`,
  token_endpoint: `${issuer}/token`,
  response_types_supported: ["code"],
  subject_types_supported: ["public"],
  id_token_signing_alg_values_supported: ["RS256"],
});

createServer((request, response) => {
  if (request.url === "/.well-known/openid-configuration") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(discovery);
    return;
  }
  if (request.url === "/jwks") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(jwks);
    return;
  }
  response.writeHead(404, { "content-type": "application/json" });
  response.end("{}");
}).listen(port, () => {
  process.stdout.write(`oidc-stub listening on ${port} as ${issuer}\n`);
});
