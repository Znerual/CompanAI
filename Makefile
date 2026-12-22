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
COMPANAI_PATCH ?=
export COMPANAI_PATCH
# Which machine to reach (REMOTE, an ssh destination) and the name the console is served under (HOSTNAME) belong to
# an installation, not to the repository: set both in local.mk (ignored by git, copy local.mk.example) or pass them on
# the command line. Targets that need one stop with a message if it is unset.
-include $(ROOT)/local.mk
require = $(if $(value $(1)),,$(error $(1) is not set. Set it in local.mk (see local.mk.example) or pass $(1)=... to make))
COMPOSE   ?= docker compose -f $(ROOT)/deploy/docker-compose.yml
# What a copy onto the box must never touch: its own build, its own data, and the secrets that live only there.
# The copy to the staging directory uses the same list: ui/dist is rebuilt on the box, and every local build gives
# it new hashed filenames, so shipping it is 4 MB per deploy that the box throws away — minutes on a lossy link.
KEEP      := --exclude node_modules --exclude dsh_home --exclude ui/dist --exclude deploy/local --exclude .git --exclude .serena --exclude local.mk
# How the box installs: through this machine. See remote-deploy.
PROXY_PORT  ?= 3128
BOX_INSTALL := corepack pnpm install --frozen-lockfile --prefer-offline --config.trust-lockfile=true
BOX_ENV     := env HOME=/var/lib/companai COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1 https_proxy=http://127.0.0.1:$(PROXY_PORT) HTTPS_PROXY=http://127.0.0.1:$(PROXY_PORT)
# The deploy's ssh sessions: a TTY for sudo, and the box's loopback port $(PROXY_PORT) led back to the proxy here.
BOX_SSH     := ssh -t -R 127.0.0.1:$(PROXY_PORT):127.0.0.1:$(PROXY_PORT) $(REMOTE)
# Runs the proxy for the rest of the recipe (.ONESHELL) and stops it on the way out, whichever way that is.
# A listener already on the port is not our proxy: a squid, or the proxy a killed deploy left behind. Installing
# through it would work or not for reasons this recipe cannot see, so it refuses. And it waits for OUR proxy to be
# both alive and answering; a proxy that died on start used to be waited for 5 s and then deployed past.
define WITH_PROXY
if (exec 3<>/dev/tcp/127.0.0.1/$(PROXY_PORT)) 2>/dev/null; then echo "!! something already listens on 127.0.0.1:$(PROXY_PORT); stop it or set PROXY_PORT" >&2; exit 1; fi
node scripts/registry-proxy.mjs $(PROXY_PORT) & proxy=$$!; trap 'kill $$proxy 2>/dev/null' EXIT
up=0; for i in $$(seq 1 50); do kill -0 $$proxy 2>/dev/null || break; (exec 3<>/dev/tcp/127.0.0.1/$(PROXY_PORT)) 2>/dev/null && { up=1; break; }; sleep 0.1; done
[ "$$up" = 1 ] || { echo "!! the registry proxy did not come up on 127.0.0.1:$(PROXY_PORT)" >&2; exit 1; }
endef
LOCAL     := $(ROOT)/deploy/local
LOG       := $(DSH_HOME)/dsh.log
PIDFILE   := $(DSH_HOME)/dsh.pid
export COMPANAI_HARNESS_DIR := $(HARNESS)
export DSH_HOME

.PHONY: start start-bg stop restart status logs setup harness sandbox deps ui build test typecheck dump-config clean reset-data check-env install-plugin start-installed start-installed-bg score-traces parquet rework-pairs stack stack-init stack-cookie stack-stop stack-status stack-logs stack-trust remote-provision remote-tailscale remote-start remote-stop remote-status remote-logs remote-deploy remote-sandbox remote-test remote-ip remote-console remote-drain remote-undrain remote-ui backup backup-check backup-install backup-uninstall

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
	@if [ ! -d node_modules/@deepseek-ai/cordis ] || [ ! -d node_modules/vitest ]; then echo ">> pnpm install (CompanAI)"; pnpm install && node scripts/link-harness.mjs; fi

ui:
	@if [ ! -f ui/dist/index.html ] || [ -n "$$(find ui/src -newer ui/dist/index.html -type f 2>/dev/null | head -1)" ]; then echo ">> building console"; pnpm build:ui; fi

check-env:
	@if [ -z "$$AIT_INTERN_LLM_API_KEY" ] && ! grep -qE '^export AIT_INTERN_LLM_API_KEY=' "$$HOME/.bashrc" 2>/dev/null && ! grep -qE '^AIT_INTERN_LLM_API_KEY=.+' .env 2>/dev/null; then echo "warning: AIT_INTERN_LLM_API_KEY not found (env, ~/.bashrc or .env) — ait-internal is the first Candidate of every tier, and it is the endpoint 'make score-traces' asks for logprobs"; fi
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
	@eval "$$(grep -E '^export AIT_INTERN_LLM_API_KEY=' $$HOME/.bashrc 2>/dev/null | tail -1)"; [ -f .env ] && set -a && . ./.env && set +a; \
	  node scripts/score-traces.mjs $(if $(DRY),--dry-run,) $(if $(LIMIT),--limit $(LIMIT),) $(if $(MODEL),--model $(MODEL),)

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

need-remote:
	@: $(call require,REMOTE)

need-hostname:
	@: $(call require,HOSTNAME)

# ---- the authenticated console -------------------------------------------------------------------
# `make start` is the console with no login: identity is off, one unnamed seat, everything done by `human`.
# `make stack` is the console as people will actually meet it — Caddy terminating TLS, Authelia asking who you are,
# and the harness on loopback behind both (ADR 0017). Same three pieces here and on the always-on machine.

## stack: bring up Caddy + Authelia + the harness, and open the console at https://$(HOSTNAME)/companai/
stack: need-hostname stack-init build
	@$(MAKE) --no-print-directory start-bg OPEN=0 COMPANAI_PATCH=$(ROOT)/deploy/companai.lan.patch.yml
	@$(COMPOSE) up -d
	@echo ">> waiting for the proxy"
	@for i in $$(seq 1 60); do c=$$(curl -sk -o /dev/null -w '%{http_code}' https://$(HOSTNAME)/companai/ 2>/dev/null); case "$$c" in 200|302|303) break;; esac; sleep 1; done
	@if [ -s $(LOCAL)/caddy.env ]; then echo ">> console: https://$(HOSTNAME)/companai/   (sign in; the proxy carries the harness cookie)"; else
		echo ">> console: https://$(HOSTNAME)/companai/   (sign in, then open the harness token URL below once)"
		t=$$(grep -ao "token=[A-Za-z0-9_-]*" $(LOG) | head -1); echo ">> harness handshake: https://$(HOSTNAME)/?$$t"
		echo ">> to stop needing it:  make stack-cookie"
	fi
	@if [ "$(OPEN)" != "0" ]; then $(BROWSER) "https://$(HOSTNAME)/companai/" >/dev/null 2>&1 || true; fi

## stack-init: generate the secrets and the first account, once. Never overwrites what is already there.
stack-init: need-hostname
	@mkdir -p $(LOCAL)
	@if [ ! -f $(LOCAL)/secrets.env ]; then
		umask 077
		{ echo "AUTHELIA_SESSION_SECRET=$$(openssl rand -hex 32)"
		  echo "AUTHELIA_STORAGE_ENCRYPTION_KEY=$$(openssl rand -hex 32)"
		  echo "AUTHELIA_IDENTITY_VALIDATION_RESET_PASSWORD_JWT_SECRET=$$(openssl rand -hex 32)"; } > $(LOCAL)/secrets.env
		echo ">> generated $(LOCAL)/secrets.env"
	fi
	@if [ ! -f $(LOCAL)/users.yml ]; then
		umask 077
		pw=$$(openssl rand -base64 18 | tr -d '+/=' | cut -c1-20)
		hash=$$(docker run --rm authelia/authelia:4 authelia crypto hash generate argon2 --password "$$pw" | sed 's/^Digest: //')
		user=$${ADMIN:-$$USER}
		printf "users:\n  %s:\n    disabled: false\n    displayname: '%s'\n    password: '%s'\n    email: '%s@%s'\n    groups:\n      - 'companai-admins'\n" "$$user" "$$user" "$$hash" "$$user" "$(HOSTNAME)" > $(LOCAL)/users.yml
		echo ">> created the first admin in $(LOCAL)/users.yml"
		echo ">>   sign in as: $$user"
		echo ">>   password:   $$pw      (use it once, then enrol a passkey)"
	fi
	@touch $(LOCAL)/caddy.env; chmod 600 $(LOCAL)/caddy.env
	@grep -q " $(HOSTNAME)\b" /etc/hosts || { echo ">> $(HOSTNAME) does not resolve. Add it:"; echo "     echo '127.0.0.1 $(HOSTNAME)' | sudo tee -a /etc/hosts"; exit 1; }

## stack-cookie: hand the proxy the harness's own cookie, so signing in at the portal is all anyone does
stack-cookie: need-hostname
	@node $(ROOT)/deploy/mint-harness-cookie.mjs $(DSH_HOME)/.credentials.yaml $(HOSTNAME) 3650 \
	  | sed 's/^/DSH_COOKIE=/' > $(LOCAL)/caddy.env
	@chmod 600 $(LOCAL)/caddy.env
	@$(COMPOSE) up -d caddy
	@echo ">> done — https://$(HOSTNAME)/companai/ needs only the portal login now"

## stack-trust: install Caddy's internal CA root, so the browser stops warning (once per device)
stack-trust:
	@$(COMPOSE) cp caddy:/data/caddy/pki/authorities/local/root.crt $(LOCAL)/caddy-root.crt
	@echo ">> saved $(LOCAL)/caddy-root.crt — install it with:"
	@echo "     sudo cp $(LOCAL)/caddy-root.crt /usr/local/share/ca-certificates/companai-caddy.crt && sudo update-ca-certificates"
	@echo "   Firefox keeps its own store: Settings > Privacy > Certificates > View Certificates > Authorities > Import."

## stack-stop: stop the proxy and the harness
stack-stop:
	@$(COMPOSE) down
	@$(MAKE) --no-print-directory stop

stack-status:
	@$(COMPOSE) ps
	@$(MAKE) --no-print-directory status

stack-logs:
	@$(COMPOSE) logs -f --tail=50 &
	@tail -f $(LOG)

# ---- the always-on machine -----------------------------------------------------------------------
# REMOTE is the host to reach over SSH and HOSTNAME the name the console is served under (often the same); set both in
# local.mk, or per call:
#   make remote-start REMOTE=<user@box> HOSTNAME=<name>
#
# Over the LAN instead of the tailnet — the box on the same network as this machine, which is faster and does not
# relay — point both at its address and tell provisioning to leave Tailscale alone:
#   make remote-deploy    REMOTE=<user@address> HOSTNAME=<address>
#   make remote-provision REMOTE=<user@address> HOSTNAME=<address> TAILSCALE=0
# `make remote-ip` prints the box's LAN address if you can already reach it any other way. HOSTNAME is what the
# console is served under, so it must be a name or address the browser can resolve: over the tailnet that is
# the name the box's own dnsmasq answers; over the LAN it is the address, or that name again once the
# router's DNS points at it.

## remote-provision: copy both checkouts to the box and install everything there. Asks for the box's sudo password.
##   make remote-provision REMOTE=<user@box>
##   TAILSCALE=0 skips joining the tailnet — for a box reached over the LAN, where relaying through DERP is the
##   slow path rather than the only one.
remote-provision: need-remote need-hostname
	@echo ">> copying the checkouts to $(REMOTE)"
	@ssh $(REMOTE) 'sudo -n true 2>/dev/null || echo ">> you will be asked for your sudo password on the box"'
	@ssh $(REMOTE) 'mkdir -p ~/companai-stage/companai ~/companai-stage/deepseek-harness'
	@rsync -a --delete --info=progress2 $(KEEP) $(ROOT)/ $(REMOTE):companai-stage/companai/
	@rsync -a --delete --exclude node_modules --exclude .git --exclude packages/companai-bridge $(HARNESS)/ $(REMOTE):companai-stage/deepseek-harness/
	@commit=$$(git -C $(HARNESS) rev-parse HEAD 2>/dev/null || echo 0000000)
	ssh -t $(REMOTE) "sudo install -d /srv/companai /srv/deepseek-harness && sudo rsync -a --delete $(KEEP) ~/companai-stage/companai/ /srv/companai/ && sudo rsync -a --delete $(KEEP) ~/companai-stage/deepseek-harness/ /srv/deepseek-harness/ && sudo COMPANAI_HOSTNAME=$(HOSTNAME) COMPANAI_SKIP_TAILSCALE=$(if $(filter 0,$(TAILSCALE)),1,0) DSH_CLIENT_COMMIT_HASH=$$commit bash /srv/companai/deploy/provision.sh"

## remote-tailscale: install and configure remote access on the box — Tailscale, the DNS name, the firewall.
## Copies the current tree first, then runs deploy/tailscale/setup.sh there. `ssh -t` because joining the tailnet
## is interactive: it prints a URL and waits.
##   make remote-tailscale REMOTE=<user@box>
remote-tailscale: need-remote need-hostname
	@rsync -a --delete --info=progress2 $(KEEP) $(ROOT)/ $(REMOTE):companai-stage/companai/
	@ssh -t $(REMOTE) "sudo install -d /srv/companai && sudo rsync -a --delete $(KEEP) ~/companai-stage/companai/ /srv/companai/ && sudo COMPANAI_HOSTNAME=$(HOSTNAME) bash /srv/companai/deploy/tailscale/setup.sh"

## remote-drain: stop the box taking new work and wait for what is running. DRAIN_TIMEOUT seconds (default 180).
##   Restarting without this costs whatever was mid-flight, and three restarts in a row give up on the run entirely.
DRAIN_TIMEOUT ?= 180
remote-drain: need-remote
	@node scripts/remote-op.mjs system.drain '{"timeout_ms": $(shell expr $(DRAIN_TIMEOUT) \* 1000)}' --remote $(REMOTE)

## remote-undrain: take work again without restarting — for a deploy that was called off after draining.
remote-undrain: need-remote
	@node scripts/remote-op.mjs system.undrain --remote $(REMOTE)

## remote-deploy: copy the current working tree to the box, rebuild it, restart the harness there.
##   Drains first: `recoverAfterRestart` fails every in-flight job with "interrupted by restart", and a run caught
##   that way three times running is failed for good. NO_DRAIN=1 skips it when the box is already stopped.
##   NO_INSTALL=1 skips `pnpm install` and `build:ui` on the box. The service runs TypeScript from source through
##   tsx, so a change that touches no dependency and no console asset needs neither. Leave it off whenever
##   package.json, the lockfile or ui/ changed.
##   The harness ships with the same deploy whenever the local checkout's commit differs from the one recorded on
##   the box (/srv/deepseek-harness/.code-version), and is then installed and BUILT there: CompanAI resolves the
##   `@deepseek-ai/*` packages through their compiled lib/, so a harness copied without a build is a harness whose
##   new exports do not exist yet. Shipped once, harness code and CompanAI code restart together — the two deployed
##   apart booted into a crash loop (issue #21). The box records the harness commit only once it has BUILT: recorded
##   at copy time, a build that failed (a stale package left in the box's tree) read as done, and the next deploy
##   would have skipped it. A harness that does not build puts /srv/companai back from /srv/companai.prev, as a
##   failed import check does. SHIP_HARNESS=1 ships and builds it whatever the box has recorded.
##   Before the restart, deploy/import-check.sh loads the runtime's entry module on the box against the installed
##   harness. If it does not load, the deploy stops with the old service still running, and the code that was in
##   /srv/companai is put back from /srv/companai.prev (a copy taken just before, code only) so that the next restart
##   for any reason boots what runs now rather than what failed to load. NO_CHECK=1 skips the check.
##   Before anything is copied, scripts/deploy-preflight.mjs lists the stages a drain would interrupt, with the age
##   of the step each one is in, and asks. A parked stage loses its attempt, and a persona step can run 50 minutes;
##   whether to wait (DRAIN_TIMEOUT), to come back later, or to go ahead is the person's call (issue #20).
##   FORCE=1 skips the question; without a terminal the deploy stops rather than guess.
##   The box never talks to the registry itself: its link to registry.npmjs.org times out on metadata and on
##   tarballs alike. Instead this machine runs scripts/registry-proxy.mjs for the length of the deploy and the ssh
##   session leads the box's loopback port PROXY_PORT back to it, so pnpm on the box fetches through here — TLS end
##   to end, only the registry hosts allowed. What travels over the slow link is just the tarballs the box's store
##   lacks (shipping the whole store was measured: 910 MB at about 40 KB/s). pnpm 11 would also re-check every
##   lockfile entry's `minimumReleaseAge` against the registry, 500-odd requests; that check ran here when the
##   lockfile was written, so the box trusts it (`trustLockfile`), keeps it as it is (`--frozen-lockfile`) and takes
##   what its store holds without asking whether it is stale (`--prefer-offline`).
##   The sudo password is asked for first, then the drain runs — inside the same ssh session, through deploy/op.sh,
##   because sudo's grant is per terminal and would not carry over from one ssh to the next. Done the other way round
##   the prompt appeared only after the drain had waited on in-flight work, up to DRAIN_TIMEOUT, and a prompt
##   that appears three minutes in is one somebody has to sit and wait for.
HARNESS_REV := $(shell git -C $(HARNESS) rev-parse HEAD 2>/dev/null || echo unknown)
remote-deploy: need-remote
	@set -e; $(if $(FORCE)$(NO_DRAIN),true,node scripts/deploy-preflight.mjs --remote $(REMOTE) --timeout $(DRAIN_TIMEOUT))
	@rsync -a --delete --info=progress2 $(KEEP) $(ROOT)/ $(REMOTE):companai-stage/companai/
	@ssh $(REMOTE) "printf %s '$(shell git -C $(ROOT) rev-parse --short HEAD)$(if $(shell git -C $(ROOT) status --porcelain),-dirty,)' > companai-stage/companai/.code-version"
	@boxrev=$$(ssh $(REMOTE) 'cat /srv/deepseek-harness/.code-version 2>/dev/null || true'); ship=0
	if [ -n "$(SHIP_HARNESS)" ] || [ "$$boxrev" != "$(HARNESS_REV)" ]; then
	  echo ">> harness on the box is $${boxrev:-unrecorded}, here it is $(HARNESS_REV): the harness ships with this deploy and is built there"
	  rsync -a --delete --info=progress2 --exclude node_modules --exclude .git --exclude .code-version $(HARNESS)/ $(REMOTE):companai-stage/deepseek-harness/
	  ship=1
	fi
	@$(WITH_PROXY)
	@$(BOX_SSH) 'set -e; sudo -v && $(if $(NO_DRAIN),true,{ echo ">> draining (up to $(DRAIN_TIMEOUT)s)"; bash ~/companai-stage/companai/deploy/op.sh system.drain $(shell printf %s "{\"timeout_ms\": $$(expr $(DRAIN_TIMEOUT) \* 1000)}" | base64 -w0); echo; }) && sudo rsync -a --delete $(KEEP) /srv/companai/ /srv/companai.prev/ && sudo rsync -a --delete $(KEEP) ~/companai-stage/companai/ /srv/companai/ && sudo chown -R companai:companai /srv/companai && { [ '"$$ship"' = 0 ] || { echo ">> installing and building the harness"; sudo rsync -a --delete $(KEEP) --exclude .code-version ~/companai-stage/deepseek-harness/ /srv/deepseek-harness/ && sudo chown -R companai:companai /srv/deepseek-harness && sudo -u companai $(BOX_ENV) DSH_CLIENT_COMMIT_HASH=$(HARNESS_REV) bash -c "cd /srv/deepseek-harness && $(BOX_INSTALL) && corepack pnpm build && printf %s $(HARNESS_REV) > .code-version"; } || { echo ">> the harness did not build; putting the previous code back in /srv/companai"; sudo rsync -a --delete $(KEEP) /srv/companai.prev/ /srv/companai/ && sudo chown -R companai:companai /srv/companai; exit 1; }; } && $(if $(NO_INSTALL),echo ">> NO_INSTALL=1: leaving node_modules and ui/dist as they are",sudo -u companai $(BOX_ENV) bash -c "cd /srv/companai && $(BOX_INSTALL) && corepack pnpm build:ui") && $(if $(NO_CHECK),echo ">> NO_CHECK=1: not checking that the runtime loads against the harness",{ sudo -u companai env HOME=/var/lib/companai bash /srv/companai/deploy/import-check.sh /srv/companai /srv/deepseek-harness || { echo ">> putting the previous code back in /srv/companai so the next restart boots what runs now"; sudo rsync -a --delete $(KEEP) /srv/companai.prev/ /srv/companai/ && sudo chown -R companai:companai /srv/companai; exit 1; }; }) && sudo install -m 0644 /srv/companai/deploy/systemd/companai.service /etc/systemd/system/companai.service && sudo systemctl daemon-reload && sudo systemctl restart companai' \
	  || { echo ">> deploy failed after draining; taking work again so the company is not left parked"; $(if $(NO_DRAIN),,$(MAKE) --no-print-directory remote-undrain;) exit 1; }
	@$(MAKE) --no-print-directory remote-status
	@$(MAKE) --no-print-directory remote-sandbox || true

## remote-sandbox: prove on the box that a code Exploration policy cannot reach anything (ADR 0037).
##   Exit 2 means there is no sandbox there, so code policies are refused and the knobs keep working; exit 1 means
##   a probe got through, which is the one result that should stop a deploy being trusted.
##   `ssh -t` because the check runs as `companai` and sudo needs somewhere to ask for a password. Without the
##   TTY it dies with `sudo: A terminal is required to authenticate`, which is how it failed at the end of a
##   deploy: the deploy's own ssh had a TTY and this one did not.
remote-sandbox: need-remote
	@ssh -t $(REMOTE) 'sudo -u companai env HOME=/var/lib/companai COMPANAI_ROOT=/srv/companai bash /srv/companai/deploy/sandbox-check.sh'

## remote-test: run the suite on the box, where the sandbox tests are not skipped. Needs the dev dependencies,
##   which the deploy install already puts there.
remote-test: need-remote
	@ssh -t $(REMOTE) 'sudo -u companai env HOME=/var/lib/companai COREPACK_ENABLE_DOWNLOAD_PROMPT=0 bash -c "cd /srv/companai && corepack pnpm vitest run packages/runtime/tests/dream.spec.ts packages/runtime/tests/search.spec.ts"'

## remote-ui: rebuild only the console on the box. No restart: the API serves ui/dist from disk per request, so a
##   rebuilt index.html points at the new hashed assets immediately. Use this for UI-only changes.
remote-ui: need-remote
	@rsync -a --delete --info=progress2 $(KEEP) $(ROOT)/ $(REMOTE):companai-stage/companai/
	@$(WITH_PROXY)
	@$(BOX_SSH) 'set -e; sudo rsync -a --delete $(KEEP) ~/companai-stage/companai/ /srv/companai/ && sudo chown -R companai:companai /srv/companai && sudo -u companai $(BOX_ENV) bash -c "cd /srv/companai && $(BOX_INSTALL) && corepack pnpm build:ui"'
	@echo ">> console rebuilt; no restart needed. Reload the page."

## remote-start: bring the box up — the proxy pair in Docker, the harness under systemd
remote-start: need-remote need-hostname
	@ssh $(REMOTE) 'set -e; cd /srv/companai && docker compose -f deploy/docker-compose.yml up -d && sudo systemctl start companai'
	@$(MAKE) --no-print-directory remote-status
	@echo ">> console: https://$(HOSTNAME)/companai/"
	@if [ "$(OPEN)" != "0" ]; then $(BROWSER) "https://$(HOSTNAME)/companai/" >/dev/null 2>&1 || true; fi

## remote-stop: stop the harness and the proxy on the box
remote-stop: need-remote
	@ssh $(REMOTE) 'set -e; cd /srv/companai && sudo systemctl stop companai && docker compose -f deploy/docker-compose.yml down'

## backup: pull the box's company data onto this machine. The box has no backup of its own and cannot push.
##   The database travels as a `VACUUM INTO` snapshot, never as a file copy: rsyncing a live SQLite produces a
##   malformed image that still reads shallowly. BACKUP_DIR to put it somewhere else, BACKUP_KEEP for how many
##   snapshots to keep (KEEP is already the rsync exclude list for the deploy targets).
BACKUP_DIR  ?= $(HOME)/companai-backups
BACKUP_KEEP ?= 8
backup: need-remote
	@COMPANAI_BACKUP_DIR=$(BACKUP_DIR) node scripts/backup.mjs --remote $(REMOTE) --keep $(BACKUP_KEEP) $(if $(DRY),--dry-run,)

## backup-check: say whether the last backup is recent enough. Exits 2 when it is not, so a timer can shout.
backup-check: need-remote
	@COMPANAI_BACKUP_DIR=$(BACKUP_DIR) node scripts/backup.mjs --check --remote $(REMOTE)

## backup-install: install the weekly user timer on THIS machine (no root). `make backup-uninstall` removes it.
backup-install:
	@install -d $(HOME)/.config/systemd/user
	@sed 's|^ExecStart=.*|ExecStart=/usr/bin/node $(ROOT)/scripts/backup.mjs|' deploy/systemd/companai-backup.service > $(HOME)/.config/systemd/user/companai-backup.service
	@cp deploy/systemd/companai-backup.timer $(HOME)/.config/systemd/user/companai-backup.timer
	@systemctl --user daemon-reload && systemctl --user enable --now companai-backup.timer
	@systemctl --user list-timers companai-backup.timer --no-pager

backup-uninstall:
	@systemctl --user disable --now companai-backup.timer || true
	@rm -f $(HOME)/.config/systemd/user/companai-backup.{service,timer}
	@systemctl --user daemon-reload

## remote-ip: the box's own address on the network it is actually on — what to pass as REMOTE and HOSTNAME when
##   the tailnet is the slow way round. Prints the source address of its default route, not `hostname -I`, which
##   lists tailscale0's 100.x among the rest in an order nothing guarantees.
remote-ip: need-remote
	@ssh $(REMOTE) 'ip -4 route get 1.1.1.1 2>/dev/null | sed -n "s/.* src \\([0-9.]*\\).*/\\1/p" | head -1'

remote-status: need-remote need-hostname
	@ssh $(REMOTE) 'systemctl is-active companai; cd /srv/companai && docker compose -f deploy/docker-compose.yml ps; echo "clock synchronised: $$(timedatectl show -p NTPSynchronized --value)"; echo "front door: $$(curl -sk -o /dev/null -w %{http_code} --resolve $(HOSTNAME):443:127.0.0.1 https://$(HOSTNAME)/companai/) (302 or 200 is up; 502 means Authelia is down)"'

# No `sudo`: the deploying account is in `adm`, which already grants journal read, and asking for a password over a
# non-interactive ssh hangs with nowhere to prompt. `--no-pager` because a pager on the far end waits for a keypress
# nobody is there to give. And never run these targets under `sudo` locally — that makes `ssh` use root's identity
# here and try `root@$(REMOTE)`, a user the box does not have.
remote-logs: need-remote
	@ssh $(REMOTE) 'journalctl -u companai --no-pager -f -n 50'

## remote-console: the harness handshake URL for a new browser (once per device, see ADR 0017)
remote-console: need-remote need-hostname
	@t=$$(ssh $(REMOTE) 'journalctl -u companai --no-pager -n 5000 | grep -ao "token=[A-Za-z0-9_-]*" | tail -1'); \
	  if [ -z "$$t" ]; then echo "no launch token in the last 5000 journal lines — restart the unit to log a fresh one: make remote-deploy"; exit 1; fi; \
	  echo "https://$(HOSTNAME)/?$$t"
