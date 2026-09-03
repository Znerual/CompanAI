# CompanAI — one-command start of DeepSeek Harness with the CompanAI plugin.
#   make start            # setup (harness build, deps, UI) if needed, then run dsh web on :3080
#   make start PORT=3090  # other port      make start OPEN=1   # open browser
#   make stop | logs | status | dump-config | test | build | ui | clean | reset-data
SHELL := /bin/bash
.ONESHELL:
ROOT      := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
HARNESS   ?= $(ROOT)/../deepseek-harness
PORT      ?= 3080
OPEN      ?= 0
DSH_HOME  ?= $(ROOT)/dsh_home
LOG       := $(DSH_HOME)/dsh.log
PIDFILE   := $(DSH_HOME)/dsh.pid
export COMPANAI_HARNESS_DIR := $(HARNESS)
export DSH_HOME

.PHONY: start start-bg stop restart status logs setup harness deps ui build test typecheck dump-config clean reset-data check-env

## start: run in the foreground (Ctrl-C stops)
start: setup check-env
	@echo ">> dsh web on http://127.0.0.1:$(PORT)  — CompanAI console at /companai/  (log: $(LOG))"
	@bash scripts/dsh.sh -- --port $(PORT) $(if $(filter 0,$(OPEN)),--no-open,) 2>&1 | tee $(LOG)

## start-bg: run detached; `make logs` to follow, `make stop` to stop
start-bg: setup check-env stop
	@mkdir -p $(DSH_HOME)
	@nohup setsid bash scripts/dsh.sh -- --no-open --port $(PORT) > $(LOG) 2>&1 < /dev/null & echo $$! > $(PIDFILE)
	@for i in $$(seq 1 120); do grep -aq "dsh web: http" $(LOG) 2>/dev/null && break; grep -aqiE "plugin tree failed|host preparation failed|ELIFECYCLE" $(LOG) 2>/dev/null && { echo "BOOT FAILED:"; grep -av '^\s*at ' $(LOG) | tail -30; exit 1; }; sleep 1; done
	@grep -ao "http://127.0.0.1:$(PORT)/?token=[A-Za-z0-9_-]*" $(LOG) | head -1 | sed 's|^|>> open: |; s|$$|  (console: /companai/)|'

stop:
	@if [ -f $(PIDFILE) ]; then kill $$(cat $(PIDFILE)) 2>/dev/null && echo ">> stopped" || true; rm -f $(PIDFILE); fi
	@pkill -f "bin[.]ts --profile web --patch $(ROOT)/companai" 2>/dev/null || true

restart: stop start-bg

status:
	@if [ -f $(PIDFILE) ] && kill -0 $$(cat $(PIDFILE)) 2>/dev/null; then echo "running (pid $$(cat $(PIDFILE)))"; grep -ao "http://127.0.0.1:[0-9]*/?token=[A-Za-z0-9_-]*" $(LOG) | head -1; else echo "not running"; fi

logs:
	@tail -f $(LOG)

## setup: everything required, idempotent (harness checkout+build, node deps, harness links, console build)
setup: harness deps ui

harness:
	@command -v node >/dev/null || { echo "node >= 24 required"; exit 1; }
	@command -v pnpm >/dev/null || { echo "pnpm required (corepack enable)"; exit 1; }
	@if [ ! -f "$(HARNESS)/package.json" ]; then echo ">> cloning DeepSeek Harness into $(HARNESS)"; git clone https://github.com/deepseek-ai/deepseek-harness.git "$(HARNESS)"; fi
	@if [ ! -d "$(HARNESS)/node_modules" ]; then echo ">> pnpm install (harness)"; (cd "$(HARNESS)" && pnpm install); fi
	@if [ ! -f "$(HARNESS)/apps/cli/lib/bin.js" ] || [ ! -d "$(HARNESS)/apps/web/dist" ]; then echo ">> pnpm run build (harness, one-time)"; (cd "$(HARNESS)" && pnpm run build); fi

deps:
	@if [ ! -d node_modules/@deepseek-ai/cordis ] || [ ! -d node_modules/vitest ]; then echo ">> pnpm install (CompanAI)"; pnpm install; fi

ui:
	@if [ ! -f ui/dist/index.html ] || [ -n "$$(find ui/src -newer ui/dist/index.html -type f 2>/dev/null | head -1)" ]; then echo ">> building console"; pnpm build:ui; fi

check-env:
	@if [ -z "$$LM_STUDIO_API_KEY" ] && ! grep -qE '^export LM_STUDIO_API_KEY=' "$$HOME/.bashrc" 2>/dev/null && ! grep -qE '^LM_STUDIO_API_KEY=.+' .env 2>/dev/null; then echo "warning: LM_STUDIO_API_KEY not found (env, ~/.bashrc or .env) — LM Studio route will fail, runs fall back to OpenRouter"; fi
	@if [ -z "$$OPENROUTER_API_KEY" ] && ! grep -qE '^OPENROUTER_API_KEY=.+' .env 2>/dev/null; then echo "note: OPENROUTER_API_KEY not set — no fallback route"; fi

dump-config: deps
	@bash scripts/dsh.sh --dump-config

build: deps
	@pnpm build

test: deps
	@pnpm typecheck && pnpm test

typecheck: deps
	@pnpm typecheck

clean:
	@rm -rf packages/*/lib ui/dist

## reset-data: wipe CompanAI runtime data (SQLite, artefacts, agent sessions) — keeps profiles/settings
reset-data: stop
	@rm -rf $(DSH_HOME)/companai $(DSH_HOME)/sessions && echo ">> data wiped"
