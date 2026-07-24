// P2-I5 — CLI around the disposable certification stack (tools/nfr/stack.mjs).
//
//   node tools/nfr-stack.mjs up [--seed-cadence] [--no-build]
//   node tools/nfr-stack.mjs cadence <seed|measured>
//   node tools/nfr-stack.mjs status
//   node tools/nfr-stack.mjs logs [service]
//   node tools/nfr-stack.mjs down
//   node tools/nfr-stack.mjs profile        # print the certification profile as JSON
//
// Every command is scoped to the certification compose project; none of them can reach the
// owner's live staging stack.
import { compose, loadEnv, log, parseEnvFile, stackDown, stackUp, applyCadence } from "./nfr/stack.mjs";
import { ENV_FILE, PROJECT, WEB_PORT, KEYCLOAK_PORT, profileSummary, pinnedVersions } from "./nfr/profile.mjs";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

const [cmd, ...rest] = process.argv.slice(2);

function envOrEmpty() {
  return existsSync(ENV_FILE) ? parseEnvFile(ENV_FILE) : {};
}

try {
  switch (cmd) {
    case "up": {
      stackUp({ seedCadence: rest.includes("--seed-cadence"), build: !rest.includes("--no-build") });
      compose(envOrEmpty(), ["ps", "--format", "table {{.Service}}\t{{.Status}}\t{{.Ports}}"]);
      log(`certification stack ready — UI/API http://localhost:${WEB_PORT}  |  Keycloak http://localhost:${KEYCLOAK_PORT}`);
      break;
    }
    case "cadence": {
      const mode = rest[0];
      if (!["seed", "measured"].includes(mode)) throw new Error("usage: cadence <seed|measured>");
      applyCadence(loadEnv(), { seedCadence: mode === "seed" });
      break;
    }
    case "reset-identity": {
      // Keycloak imports a realm only into an EMPTY store, so adding a certification identity means
      // dropping the IdP's own database and letting it re-import. The application database — and
      // therefore the corpus — is untouched, and the realm's identities keep their pinned ids.
      const e = envOrEmpty();
      compose(e, ["stop", "keycloak", "keycloak-db"], { capture: true });
      compose(e, ["rm", "-f", "keycloak", "keycloak-db"], { capture: true });
      spawnSync("docker", ["volume", "rm", `${PROJECT}_keycloak-db-data`], { encoding: "utf8" });
      stackUp({ build: false });
      log("identity provider re-imported from the freshly rendered realm; corpus untouched");
      break;
    }
    case "status":
      compose(envOrEmpty(), ["ps", "--format", "table {{.Service}}\t{{.Status}}\t{{.Ports}}"]);
      break;
    case "logs":
      compose(envOrEmpty(), ["logs", "--tail", "200", ...(rest[0] ? [rest[0]] : [])]);
      break;
    case "down":
      stackDown(envOrEmpty());
      break;
    case "profile":
      process.stdout.write(JSON.stringify({ profile: profileSummary(), pinned: pinnedVersions() }, null, 2) + "\n");
      break;
    default:
      process.stdout.write(`usage: node tools/nfr-stack.mjs <up|cadence <seed|measured>|reset-identity|status|logs [svc]|down|profile>   (project ${PROJECT})\n`);
      process.exit(cmd ? 1 : 0);
  }
} catch (error) {
  process.stderr.write(`[nfr-stack] ERROR: ${error.message}\n`);
  process.exit(1);
}
