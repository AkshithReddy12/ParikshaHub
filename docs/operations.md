# ParikshaHub — Operations

> Status: **deployed setup designed (step 1)**. Admit-card release and result-day plans, measured numbers,
> monitoring and alerts are filled in as the system is built and load-tested. Decision record: ADR-010 in
> [solution.md](solution.md#adr-010-deployment-one-ec2-instance-with-docker-compose-rds-and-s3).

## 1. Deployed setup (public demo on AWS)

### 1.1 Shape

| Piece | AWS resource | Notes |
|---|---|---|
| App host | 1 × EC2 `t4g.medium` (ARM64, 2 vCPU, 4 GB), Amazon Linux 2023, Docker + Compose plugin, 30 GB gp3 | `t4g.small` (2 GB) is the floor; RabbitMQ + Redis + 4 Node containers are tight in 2 GB |
| Public address | Elastic IP; DNS name (own domain, or `<ip-with-dashes>.sslip.io`) | Security group: 80 and 443 from anywhere; 22 from the operator's IP only |
| TLS | Caddy container, automatic Let's Encrypt certificate | |
| Database | RDS PostgreSQL 17, `db.t4g.micro`, 20 GB gp3, single-AZ, automated backups 7 days | One database `parikshahub`, one schema + role per service (`deploy/aws/rds-init.sh`). Not publicly accessible; security group allows only the EC2 instance |
| Object storage | S3 buckets `ph-<env>-application`, `-cards`, `-scanning`, `-allocation`, `-evaluation`, `-results`, `-notification` | Block Public Access on; SSE-S3; access only through presigned URLs (≤ 5 min) |
| Broker | RabbitMQ 4.1 container on the instance, volume on EBS | Management UI not exposed publicly (SSH tunnel) |
| Cache | Redis 8 container on the instance, AOF on | |
| Secrets | SSM Parameter Store (SecureString) | Pulled into `.env` on the instance at deploy; IAM instance role can read only `/parikshahub/*` |
| IAM | Instance role: S3 on the `ph-<env>-*` buckets only, SSM read on `/parikshahub/*` | No access keys on the instance |
| Logs | Container JSON logs with `trace_id`; `docker compose logs` on the instance | CloudWatch agent optional (cost) |

### 1.2 Containers on the instance

| Container | `PH_COMPONENTS` | Memory limit |
|---|---|---|
| caddy | — | 64 MB |
| edge | `gateway,public-read,history` | 512 MB |
| core | `application,catalog,payment,allocation,admitcard,scanning,evaluation,results,notification` | 1 GB |
| workers | `payment-reconciler,allocation-worker,card-worker,ingest-worker,scoring-worker,sms-sender,whatsapp-sender,department-deliverer` | 1 GB |
| simulators | `sim-payment,sim-sms,sim-whatsapp,sim-hub,sim-department` | 256 MB |
| rabbitmq | — | 512 MB (memory watermark 0.6) |
| redis | — | 256 MB |

The same image runs every app container; only `PH_COMPONENTS` and env differ. Locally each component runs in its own
container instead, which is what the brief's "scale, stop, kill or restart any single component" demonstrations use.

### 1.3 Configuration (all from environment)

| Variable | Local | AWS demo |
|---|---|---|
| `DATABASE_URL_<SERVICE>` | `postgres://ph_<svc>:…@postgres:5432/ph_<svc>` | `postgres://ph_<svc>:…@<rds-endpoint>:5432/parikshahub?sslmode=require` |
| `DB_SCHEMA_<SERVICE>` | `public` | `<svc>` |
| `AMQP_URL` | `amqp://ph:…@rabbitmq:5672` | same (container) or Amazon MQ `amqps://…` |
| `REDIS_URL` | `redis://redis:6379` | same (container) or ElastiCache |
| `S3_ENDPOINT` | `http://objectstore:8333` | empty (AWS default endpoint) |
| `S3_REGION` / `S3_FORCE_PATH_STYLE` | `us-east-1` / `true` | e.g. `ap-south-1` / `false` |
| `S3_BUCKET_<NAME>` | `ph-cards`, … | `ph-demo-cards`, … |
| `S3_ACCESS_KEY` / `S3_SECRET_KEY` | per-service SeaweedFS identity | unset (instance role) |
| `PUBLIC_BASE_URL` | `http://localhost:8080` | `https://<PUBLIC_HOST>` |
| `TEST_CONTROL_ENABLED` | `true` | `true` on the demo (admin-only, audited); `false` in real production |
| `*_SECRET` (HMAC, QR signing, field encryption key) | demo values in `.env.example` | SSM SecureString |

Start-up validates every variable with zod and refuses to start on a missing or malformed value.

### 1.4 Health

- `GET /healthz` on every component: the process is up.
- `GET /readyz`: its DB pool, broker channel and Redis answer within 1 s. Workers also report consumer count.
- Each bundle's Docker health check hits `/readyz` of every component it runs; `restart: unless-stopped` plus
  `depends_on: condition: service_healthy` order the start.

### 1.5 Deploy steps (summary)

1. Create the S3 buckets, the RDS instance, the SSM parameters and the IAM instance role (one-off; commands in
   `deploy/aws/README.md`, added with the services).
2. Launch the EC2 instance with the role and Elastic IP; install Docker; clone the repository.
3. `deploy/aws/rds-init.sh` once; then `docker compose -f docker-compose.yml -f deploy/aws/compose.aws.yml up -d`
   (the override file is added with the services). Migrations run per service on start; the seeder loads demo data and
   one login per role.
4. Point DNS at the Elastic IP; Caddy obtains the certificate on first request.

### 1.6 Rough monthly cost (demo)

Approximate on-demand prices; check the AWS pricing pages for the chosen region before relying on them.

| Item | Approx. per month |
|---|---|
| EC2 `t4g.medium` (≈ $0.034/h) | ≈ $25 (`t4g.small` ≈ $12) |
| EBS 30 GB gp3 | ≈ $2.5 |
| Public IPv4 address (≈ $0.005/h) | ≈ $3.6 |
| RDS `db.t4g.micro` + 20 GB gp3 | ≈ $14 |
| S3 (a few GB of demo cards and sheets, requests) | < $1 |
| Data transfer out (demo traffic) | < $1 |
| **Total** | **≈ $45** (≈ $32 with `t4g.small`) |

New AWS accounts on the free plan receive up to $200 of credits valid for 6 months
([AWS announcement](https://aws.amazon.com/about-aws/whats-new/2025/07/aws-free-tier-credits-month-free-plan)),
which covers this demo for the review period. A budget alarm at $20 is set on the account.

### 1.7 What the demo deliberately is not

- Not highly available: one instance, single-AZ RDS. Recovery is restart or redeploy (RTO target 30 min, NFR-AVL-002).
- Not sized for the brief's full load. Full-scale scenario runs and the result-lookup load test run locally; section 3
  extrapolates to the production shape.
- No real payment, SMS, WhatsApp, hub or department integration: the simulators run on the instance.

## 2. Admit-card release

_TODO (after Scenario 4/5/6 are built): worker count, measured cards per minute, priority queue behaviour, S3 request
cost, read-model capacity for status checks._

## 3. Result day

_TODO (after Scenario 12/13 and the load test): read-model capacity, measured lookups per second and where it
struggles, notification drain time with WhatsApp + SMS, what scales, what breaks first._

## 4. Keeping marks and money correct

_TODO: outbox/inbox, constraints, reconciliation jobs and the invariant checker, with how each is monitored._

## 5. Monitoring and alerts

_TODO: metrics and alert thresholds from NFR-OPS-003/004._

## 6. Production shape (beyond the demo)

_TODO: separate RDS instances per service group, Amazon MQ cluster, ElastiCache with replicas, ECS services per
component with autoscaling on queue depth, CloudFront in front of public-read._
