#!/usr/bin/env bash
# Vendor Matt Pocock's engineering skills (https://github.com/mattpocock/skills) into skills/mattpocock/ for the
# software engineer persona. The harness's skill-filesystem provider (companai.dev.patch.yml: `customSkillDirs`)
# serves that folder to every agent whose role lists the `skill` tool.
#
# Two edits on the way in, both on purpose:
#   - `disable-model-invocation: true` is dropped. Upstream marks its orchestrating skills (grill-with-docs, to-spec,
#     to-tickets, implement, setup, ask-matt) as human-only slash commands. In CompanAI there is no human at the
#     keyboard: the persona *is* the user of these skills and loads them through the `skill` tool.
#   - `agents/openai.yaml` (Codex picker metadata) is not copied.
# Usage: scripts/skills-sync.sh [ref]   (default: upstream default branch)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="$ROOT/skills/mattpocock"
REF="${1:-}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
git clone -q --depth 1 ${REF:+--branch "$REF"} https://github.com/mattpocock/skills "$TMP/src"
SHA="$(git -C "$TMP/src" rev-parse --short HEAD)"
VERSION="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$TMP/src/.claude-plugin/plugin.json" | head -1)"
rm -rf "$DEST"; mkdir -p "$DEST"
for skill in "$TMP"/src/skills/engineering/*/ "$TMP"/src/skills/productivity/*/; do
  name="$(basename "$skill")"
  cp -r "$skill" "$DEST/$name"
  rm -rf "$DEST/$name/agents"
  sed -i '/^disable-model-invocation: *true *$/d' "$DEST/$name/SKILL.md"
done
cp "$TMP/src/LICENSE" "$DEST/LICENSE"
cat > "$DEST/UPSTREAM.md" <<EOF
# Vendored from mattpocock/skills

- Source: https://github.com/mattpocock/skills
- Plugin version: ${VERSION:-unknown}, commit ${SHA}, synced $(date -u +%Y-%m-%d) by \`scripts/skills-sync.sh\`
- Edits: \`disable-model-invocation: true\` removed from every SKILL.md (the persona is the user), Codex \`agents/openai.yaml\` dropped.
- Do not edit these files by hand; change the sync script or pin a ref and re-run it.
EOF
echo "synced $(ls -d "$DEST"/*/ | wc -l) skills at $SHA into skills/mattpocock"
