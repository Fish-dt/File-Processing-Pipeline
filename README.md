# File Processing Pipeline

An async file-processing pipeline built with Node.js. Files uploaded via the REST API are stored in S3 (LocalStack in dev), queued in SQS, picked up by a worker process, and results are written to Postgres — with real-time status updates pushed to clients over WebSocket.

---

## Architecture

```
Client
  │
  ├─ POST /api/upload ──► API Server ──► S3 (upload raw file)
  │                           │
  │                           └──► SQS (enqueue job)
  │                                    │
  │                               Worker Process
  │                                    │
  │                           ┌────────┴────────┐
  │                        S3 (write artifacts) Postgres (persist results)
  │                                    │
  └─ WebSocket /ws ◄─────── Notifier (ws push + email)
```

- **API** — Express server, handles uploads, auth, job queries
- **Worker** — Long-polling SQS consumer; processes files concurrently
- **LocalStack** — Local AWS emulator running S3 and SQS (FIFO + DLQ)
- **Postgres** — Stores users, jobs, results, and notification logs
- **Notifier** — Pushes job updates over WebSocket and sends email

---

## Tech Stack

| Layer | Technology |
|---|---|
| API | Express 4, multer, helmet, morgan |
| Worker | Node.js (native), sharp (image processing) |
| Queue | AWS SQS (FIFO) via `@aws-sdk/client-sqs` |
| Storage | AWS S3 via `@aws-sdk/client-s3` |
| Database | PostgreSQL 16, `node-postgres` |
| Real-time | WebSocket (`ws`) |
| Auth | JWT (`jsonwebtoken`) |
| Dev infra | LocalStack 3, Docker Compose |
| Logging | Pino + pino-pretty |

---

## Prerequisites

- **Docker** with Docker Compose v2
- **Node.js 20+** (for running tests locally)

---

## Quick Start

```bash
git clone git@github.com:Fish-dt/File-Processing-Pipeline.git
cd File-Processing-Pipeline

cp .env.example .env        # or use the included .env for local dev

docker compose up --build
```

The API will be available at `http://localhost:3000`.

LocalStack initialises the S3 bucket and SQS queues automatically via `scripts/localstack-init.sh`.

---

## Run Migrations

```bash
docker compose exec api npm run migrate
```

This creates all tables, indexes, triggers, and seeds a demo user (`demo@example.com`) for local development.

---

## Running Tests

```bash
npm test
```

Or with coverage:

```bash
npm test -- --coverage
```

> Tests mock AWS services and the database, so no running infrastructure is required.

---

## Environment Variables

| Variable | Description | Default |
|---|---|---|
| `POSTGRES_DB` | Database name | `file_pipeline` |
| `POSTGRES_USER` | DB username | `pipeline` |
| `POSTGRES_PASSWORD` | DB password | `pipeline` |
| `DATABASE_URL` | Full Postgres connection string | — |
| `S3_ENDPOINT` | S3 endpoint (LocalStack in dev) | `http://localstack:4566` |
| `SQS_ENDPOINT` | SQS endpoint (LocalStack in dev) | `http://localstack:4566` |
| `AWS_REGION` | AWS region | `us-east-1` |
| `S3_BUCKET_NAME` | S3 bucket for uploads and artifacts | `file-pipeline-uploads` |
| `SQS_QUEUE_URL` | SQS main queue URL | — |
| `SQS_DLQ_URL` | SQS dead-letter queue URL | — |
| `AWS_ACCESS_KEY_ID` | AWS key (use `test` for LocalStack) | `test` |
| `AWS_SECRET_ACCESS_KEY` | AWS secret (use `test` for LocalStack) | `test` |
| `NODE_ENV` | Environment (`development`/`production`) | `development` |
| `PORT` | API server port | `3000` |
| `WORKER_CONCURRENCY` | Max concurrent jobs per worker | `3` |
| `JWT_SECRET` | JWT signing secret | `dev-secret-change-me` |

---

## Project Structure

```
.
├── docker-compose.yaml          # Postgres, LocalStack, API, Worker
├── Dockerfile                   # Node 20 Alpine image
├── scripts/
│   └── localstack-init.sh       # Creates S3 bucket + SQS queues on startup
└── src/
    ├── server.js                # Express app + WebSocket server
    ├── workers/
    │   └── processor.js         # SQS consumer / job runner
    ├── controllers/
    │   └── upload.js            # POST /api/upload, GET /api/jobs
    ├── services/
    │   ├── processor.js         # File processing logic (images, PDFs)
    │   ├── s3.js                # S3 upload/download helpers
    │   ├── sqs.js               # SQS enqueue/receive/DLQ helpers
    │   └── notifier.js          # WebSocket push + email notifications
    ├── middleware/
    │   └── auth.js              # JWT auth middleware
    ├── db/
    │   ├── index.js             # pg Pool wrapper (query + transaction)
    │   └── migrate.js           # Schema migrations + dev seed
    └── utils/
        └── logger.js            # Pino logger
```

---

## API Reference

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Health check (DB + queue depth) |
| `POST` | `/api/upload` | Upload one or more files (multipart/form-data, field: `files`) |
| `GET` | `/api/jobs` | List jobs (`?status=&limit=&offset=`) |
| `GET` | `/api/jobs/:id` | Get a single job with presigned result download URLs |
| `GET` | `/api/admin/queue` | SQS queue depth |
| `WS` | `/ws?token=<jwt>` | Real-time job update stream |

### Auth

Pass a Bearer JWT in the `Authorization` header. For local dev, use the shortcut:

```
Authorization: Bearer dev:00000000-0000-0000-0000-000000000001
```

This resolves to the seeded demo user and bypasses JWT verification (non-production only).
