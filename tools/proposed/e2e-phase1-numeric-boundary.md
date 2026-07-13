# Proposed wiring: make the numeric HTTP→DB corpus a mandatory gate

`tools/e2e-phase1.mjs` is a frozen poka-yoke artifact (`.claude/hooks/pre-tool.mjs` denies agent Edit/Write).
It is already the mandatory `e2e` stage of `tools/full-gate.mjs` (HMAC receipt `e2e`) **and** the `e2e` job in
`.github/workflows/quality-gates.yml`. Adding the numeric-fidelity corpus to it therefore makes the corpus
run, mandatory and fail-loud, in **both** local full-gate and CI — with no other file changed.

This change cannot be applied by the agent (frozen file). Apply it out-of-band (human edit), exactly like the
prior proposed replacements whose headers say "requires a manual, out-of-band copy by a human".

The corpus body and its independent golden vectors are already committed and non-frozen:
`tools/numeric-boundary-corpus.mjs` and `tools/numeric-golden-vectors.json`. It is proven to pass now against
the running stack via `node tools/numeric-boundary-staging.mjs` (Keycloak-authenticated staging).

## Hunk 1 — add the import (top of `tools/e2e-phase1.mjs`, with the other imports)

```js
import { runNumericBoundaryCorpus } from "./numeric-boundary-corpus.mjs";
```

## Hunk 2 — run the corpus as the final step

Insert immediately **before** the closing protocol print
(`process.stdout.write("\n=== E2E PHASE 1 PROTOCOL ===" ...)`), i.e. right after the `step("outbox+audit", ...)`
line. It reuses the module's existing `root`, `dbQuery`, `ingestToken`, `baseUrl` and `randomUUID`:

```js
  // Numeric fidelity on the real HTTP → Jackson → validation → gateway → PostgreSQL boundary, against
  // independent fixed golden vectors (checksum sent is the pre-committed sha, never read from the server).
  const postRaw = async (path, rawBody) => {
    const response = await fetch(`${baseUrl}/api/v1${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ingestToken}`,
        "X-Correlation-Id": randomUUID(),
        "Idempotency-Key": randomUUID(),
        "Content-Type": "application/json",
      },
      body: rawBody,
    });
    const text = await response.text();
    return { status: response.status, body: text === "" ? null : JSON.parse(text) };
  };
  const numeric = await runNumericBoundaryCorpus({ root, postRaw, dbQuery, runId: randomUUID().slice(0, 8) });
  step("numeric-fidelity",
    `HTTP→Jackson→PostgreSQL numeric corpus: ${numeric.checks} checks over ${numeric.vectors} golden vectors passed`);
```

`runNumericBoundaryCorpus` throws (fails the gate) on any of: corpus missing/empty, a case not run, an
unexpected 4xx/202, a missing read-back, a rounded (non-exact) read-back, or any side effect for a rejected
value. A throw here aborts `main()`, so the `e2e` stage's HMAC receipt is never written and both local
full-gate and CI fail loud.

## Recommended companion change (also a frozen file)

Add the two new dependencies to the frozen set in `.claude/hooks/pre-tool.mjs` (both `PROTECTED_PATHS` and
`PROTECTED_NAME_PATTERN`) so they cannot be silently weakened once the gate depends on them:

- `tools/numeric-boundary-corpus.mjs`
- `tools/numeric-golden-vectors.json`
