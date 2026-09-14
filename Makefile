# CompanAI — one-command start of DeepSeek Harness with the CompanAI plugin.
#   make start            # setup (harness build, deps, UI) if needed, then run dsh web on :3080
#   make start PORT=3090  # other port      make start OPEN=0   # do not open the console in the browser
#   make stop | logs | status | dump-config | test | build | ui | clean | reset-data
SHELL := /bin/bash
.ONESHELL:
ROOT      := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
HARNESS   ?= $(ROOT)/../deepseek-harness
PORT      ?= 3080
OPEN      ?= 1
BROWSER   ?= $(shell command -v xdg-open || command -v open || command -v sensible-browser)
DSH_HOME  ?= $(ROOT)/dsh_home
LOG       := $(DSH_HOME)/dsh.log
PIDFILE   := $(DSH_HOME)/dsh.pid
export COMPANAI_HARNESS_DIR := $(HARNESS)
export DSH_HOME

.PHONY: start start-bg stop restart status logs setup harness sandbox deps ui build test typecheck dump-config clean reset-data check-env install-plugin start-installed start-installed-bg score-traces parquet rework-pairs

## start: run in the foreground (Ctrl-C stops); opens the console in the browser once it is up (OPEN=0 to skip)
start: setup check-env
	@mkdir -p $(DSH_HOME); : > $(LOG)
	@echo ">> dsh web on http://127.0.0.1:$(PORT)  — CompanAI console at /companai/  (log: $(LOG))"
	@if [ "$(OPEN)" != "0" ]; then ( for i in $$(seq 1 300); do t=$$(grep -ao "token=[A-Za-z0-9_-]*" $(LOG) 2>/dev/null | head -1); if [ -n "$$t" ]; then u="http://127.0.0.1:$(PORT)/companai/?$$t"; c=$$(curl -s -o /dev/null -w '%{http_code}' "$$u"); if [ "$$c" = "303" ]; then echo ">> opening $$u"; $(BROWSER) "$$u" >/dev/null 2>&1 || echo ">> open $$u in your browser"; break; fi; fi; sleep 0.5; done ) & fi
	@bash scripts/dsh.sh -- --port $(PORT) --no-open 2>&1 | tee $(LOG)

## start-bg: run detached; `make logs` to follow, `make stop` to stop
start-bg: setup check-env stop
	@mkdir -p $(DSH_HOME)
	@nohup setsid bash scripts/dsh.sh -- --no-open --port $(PORT) > $(LOG) 2>&1 < /dev/null & echo $$! > $(PIDFILE)
	@for i in $$(seq 1 120); do grep -aq "dsh web: http" $(LOG) 2>/dev/null && break; grep -aqiE "plugin tree failed|host preparation failed|ELIFECYCLE" $(LOG) 2>/dev/null && { echo "BOOT FAILED:"; grep -av '^\s*at ' $(LOG) | tail -30; exit 1; }; sleep 1; done
	@t=$$(grep -ao "token=[A-Za-z0-9_-]*" $(LOG) | head -1); u="http://127.0.0.1:$(PORT)/companai/?$$t"; for i in $$(seq 1 120); do [ "$$(curl -s -o /dev/null -w '%{http_code}' "$$u")" = "303" ] && break; sleep 0.5; done; echo ">> console: $$u"; if [ "$(OPEN)" = "1" ] && [ -z "$$NO_OPEN" ]; then $(BROWSER) "$$u" >/dev/null 2>&1 || true; fi

stop:
	@if [ -f $(PIDFILE) ]; then kill $$(cat $(PIDFILE)) 2>/dev/null && echo ">> stopped" || true; rm -f $(PIDFILE); fi
	@pkill -f "bin[.]ts --profile web --patch $(ROOT)/companai" 2>/dev/null || true
	@for i in $$(seq 1 50); do (ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null) | grep -q ":$(PORT) " || break; sleep 0.2; done

## restart: used by the dev loop; does not open a browser tab. Interrupted work resumes on its own; NO_RESUME=1 parks it for a human instead.
restart: export NO_OPEN=1
restart: export COMPANAI_RESUME_ON_RESTART=$(if $(NO_RESUME),0,1)
restart: stop start-bg

status:
	@if [ -f $(PIDFILE) ] && kill -0 $$(cat $(PIDFILE)) 2>/dev/null; then echo "running (pid $$(cat $(PIDFILE)))"; grep -ao "http://127.0.0.1:[0-9]*/?token=[A-Za-z0-9_-]*" $(LOG) | head -1; else echo "not running"; fi

logs:
	@tail -f $(LOG)

## setup: everything required, idempotent (harness checkout+build, node deps, harness links, console build)
setup: harness sandbox deps ui

harness:
	@command -v node >/dev/null || { echo "node >= 24 required"; exit 1; }
	@command -v pnpm >/dev/null || { echo "pnpm required (corepack enable)"; exit 1; }
	@if [ ! -f "$(HARNESS)/package.json" ]; then echo ">> cloning DeepSeek Harness into $(HARNESS)"; git clone https://github.com/deepseek-ai/deepseek-harness.git "$(HARNESS)"; fi
	@if [ ! -d "$(HARNESS)/node_modules" ]; then echo ">> pnpm install (harness)"; (cd "$(HARNESS)" && pnpm install); fi
	@if [ ! -f "$(HARNESS)/apps/cli/lib/bin.js" ] || [ ! -d "$(HARNESS)/apps/web/dist" ]; then echo ">> pnpm run build (harness, one-time)"; (cd "$(HARNESS)" && pnpm run build); fi

## sandbox: build the Landlock launcher the personas' bash tool runs under (bwrap is blocked on Ubuntu without root)
sandbox:
	@bash scripts/sandbox.sh

deps:
	@if [ ! -d node_modules/@deepseek-ai/cordis ] || [ ! -d node_modules/vitest ]; then echo ">> pnpm install (CompanAI)"; pnpm install; fi

ui:
	@if [ ! -f ui/dist/index.html ] || [ -n "$$(find ui/src -newer ui/dist/index.html -type f 2>/dev/null | head -1)" ]; then echo ">> building console"; pnpm build:ui; fi

check-env:
	@if [ -z "$$LM_STUDIO_API_KEY" ] && ! grep -qE '^export LM_STUDIO_API_KEY=' "$$HOME/.bashrc" 2>/dev/null && ! grep -qE '^LM_STUDIO_API_KEY=.+' .env 2>/dev/null; then echo "warning: LM_STUDIO_API_KEY not found (env, ~/.bashrc or .env) — LM Studio route will fail, runs fall back to Mistral"; fi
	@if [ -z "$$OPENROUTER_API_KEY" ] && ! grep -qE '^OPENROUTER_API_KEY=.+' .env 2>/dev/null; then echo "note: OPENROUTER_API_KEY not set — companai_web_search (Sonar) will fail; LLM routes do not use it"; fi
	@if [ -z "$$MISTRAL_API_KEY" ] && ! grep -qE '^export MISTRAL_API_KEY=' "$$HOME/.bashrc" 2>/dev/null && ! grep -qE '^MISTRAL_API_KEY=.+' .env 2>/dev/null; then echo "note: MISTRAL_API_KEY not set — large tier (Mistral Medium on Mistral) unavailable, large personas fall back to LM Studio"; fi

dump-config: deps
	@bash scripts/dsh.sh --dump-config

## build: compile packages to lib/ (+ console). Needed by the installed profile after every code change; `make start` (dev) does not need it.
build: deps ui
	@pnpm build

## install-plugin: ONE-TIME. Create profile $(PROFILE) (dsh-base + web app), install packages/bundle into it, write provider routes.
##   After code changes only `make build` + restart are needed — the profile links to this checkout.
PROFILE ?= companai
PROFILE_DIR := $(DSH_HOME)/profiles/$(PROFILE)
install-plugin: harness build check-env
	@mkdir -p $(PROFILE_DIR)
	@if [ ! -f $(PROFILE_DIR)/package.json ]; then \
	  printf '{\n  "name": "dsh-profile-$(PROFILE)",\n  "private": true,\n  "dependencies": {},\n  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"], "patchReload": "live" } }\n}\n' > $(PROFILE_DIR)/package.json; fi
	@python3 scripts/profile-patch.py $(PROFILE_DIR)/cordis.patch.yml
	@cd $(HARNESS) && COMPANAI_ROOT=$(ROOT) pnpm dsh plugin --profile $(PROFILE) add $(ROOT)/packages/bundle
	@echo ">> installed. Verify: make dump-config-installed   Run: make start-installed"

dump-config-installed:
	@cd $(HARNESS) && COMPANAI_ROOT=$(ROOT) pnpm dsh --profile $(PROFILE) --dump-config

## start-installed: run the installed profile (uses built lib/, no tsx). Rebuild with `make build` after code changes.
start-installed: check-env
	@echo ">> dsh --profile $(PROFILE) on http://127.0.0.1:$(PORT)"
	@cd $(HARNESS) && COMPANAI_ROOT=$(ROOT) NODE_OPTIONS= bash -c 'eval "$$(grep -E "^export (LM_STUDIO_API_KEY|MISTRAL_API_KEY|OPENROUTER_API_KEY)=" $$HOME/.bashrc)"; [ -f $(ROOT)/.env ] && set -a && . $(ROOT)/.env && set +a; exec pnpm dsh --profile $(PROFILE) -- --port $(PORT) $(if $(filter 0,$(OPEN)),--no-open,)' 2>&1 | tee $(LOG)

test: deps
	@pnpm typecheck && pnpm test

typecheck: deps
	@pnpm typecheck

## score-traces: ask the model that answered how likely its own answer was (Scoring). DRY=1 to see what would be scored.
##   Watch the reproduction rate it prints: a score whose `reproduced` is false must never be trained on.
score-traces: deps
	@node scripts/score-traces.mjs $(if $(DRY),--dry-run,) $(if $(LIMIT),--limit $(LIMIT),) $(if $(MODEL),--model $(MODEL),)

## parquet: pack an export into columns for training. OUT is a directory `traces.export` already wrote (the export
##   itself is the redaction boundary and is a deliberate act from the console — ADR 0014). Needs pyarrow.
##   WITH_TOKEN_IDS=1 only for a set staying on this machine: token ids decode back to the UNREDACTED prompt.
OUT ?= $(DSH_HOME)/exports
parquet:
	@python3 scripts/export-parquet.py $(OUT) --db $(DSH_HOME)/companai/companai.sqlite $(if $(WITH_TOKEN_IDS),--with-token-ids,)

## rework-pairs: preference pairs from blocked attempts that were reworked and then approved.
rework-pairs:
	@node scripts/rework-pairs.mjs

clean:
	@rm -rf packages/*/lib ui/dist

## reset-data: wipe CompanAI runtime data (SQLite, artefacts, agent sessions) — keeps profiles/settings
reset-data: stop
	@rm -rf $(DSH_HOME)/companai $(DSH_HOME)/sessions && echo ">> data wiped"
