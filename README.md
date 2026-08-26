# DataPulse

DataPulse is a metadata-driven, multi-domain master-data management (MDM)
platform. It keeps source facts immutable, makes provenance and quality
explainable, resolves identity into Golden Records, and delivers explicitly
published data to consumer-owned replicas.

This repository is a development snapshot. The current engineering status and
release evidence are tracked in [PROJECT_STATUS.md](PROJECT_STATUS.md).

## Repository map

- `backend/` — Java modules and the application runtime.
- `frontend/` — React stewardship UI.
- `contracts/` — OpenAPI, AsyncAPI, and model contracts.
- `database/` — append-only PostgreSQL migrations and invariant checks.
- `deploy/` — Docker Compose and container configuration.
- `tools/` — quality gates, probes, acceptance checks, and fixtures.
- `docs/` — product, architecture, delivery, and development documentation.
- `runbooks/` — operational procedures.

Architecture: [HLD](docs/architecture/HLD.md), [LLD](docs/architecture/LLD.md),
[ADR register](docs/architecture/adr/README.md).

## Requirements

- Java 25
- Gradle 9.2.1 or newer compatible with the build
- Node.js 24.18.0 and npm 11.7.0 for the frontend
- Docker Compose for integration, staging, and end-to-end checks

## Build and verify

```text
gradle --no-daemon clean build

cd frontend
npm ci --ignore-scripts
npm run gate
```

The complete CI workflow is defined in
[`.github/workflows/quality-gates.yml`](.github/workflows/quality-gates.yml).
Read [`docs/README.md`](docs/README.md) for the documentation map and the
required reading routes before changing product or architecture code.

Runtime credentials belong in local environment configuration. Start from
[`deploy/.env.example`](deploy/.env.example); real secrets must not be committed.
