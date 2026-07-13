# DataPulse agent routing

All agents must read and follow `CLAUDE.md`, which is the repository contract for
delegation, scope, evidence, and independent acceptance.

## Default workflow

1. Use `datapulse_explorer` (Scout) for fast read-only fact gathering when the
   repository state is not yet clear.
2. Use `datapulse_architect` (Sol) for material product, public-contract, trust-boundary,
   or architecture decisions. The architect does not edit code.
3. After the owner accepts the outcome and any irreversible choice, use
   `datapulse_worker` (Terra) for normal implementation. Use `datapulse_fast_worker`
   (Luna) only for narrow mechanical changes with an already accepted design; Luna does
   not make product, migration, security, concurrency, or public-contract decisions.
4. Review with agents that did not implement the change:
   - `datapulse_db_reviewer` (Codd) for migrations, data correctness, concurrency,
     tenancy, identity, permissions, idempotency, audit, and outbox;
   - `datapulse_ux_reviewer` (Norman) for real browser journeys and product clarity;
   - `datapulse_gate_reviewer` (Hoare) for test integrity, CI, full-gate, and poka-yoke.
5. The root agent consolidates evidence and reports disagreements to the owner. It does
   not average conflicting conclusions or convert a worker self-report into acceptance.

## Coordination constraints

- Never ask the same agent to implement and independently accept its own work.
- Run read-heavy reviewers in parallel only when their scopes are independent.
- Do not run multiple write-heavy agents against the same worktree.
- Default nesting depth is one; subagents do not recursively fan out.
- A green test proves only its asserted behavior. UX, security, and public-contract
  correctness require their respective independent review.
- NAS push, proposed-bundle installation, frozen-artifact changes, and irreversible
  product decisions require explicit owner authorization.
- `design/` remains an uncommitted reference unless the owner explicitly accepts it.
