# Same commands as the pnpm scripts, for machines with make.
.PHONY: up down check e2e

up:
	docker compose up -d --build --wait

down:
	docker compose down

check:
	pnpm check

e2e:
	pnpm test:e2e
