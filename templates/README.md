# Templates — company-wide and project adaptations

Each `*.md` is a **template**: YAML front matter (`id`, `version`, `title`, `kind`, `artefact_kinds`, `processes`,
`stages`, `steps`, `purpose`) and the template body with `<placeholders>`. Files seed the company-wide templates; the
secretary changes them through `template-change` (management + chairman jury) and adapts them per project through
`project-template-change` (the project's management jury). A project adaptation inherits from the company template
and overrides it for that project only. Agents see the templates that apply to their step in the prompt and read them
in full with `companai_read_template`; `companai_publish_artefact` records which template an artefact followed.
