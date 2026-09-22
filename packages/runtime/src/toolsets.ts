/**
 * Company tool sets — named bundles of step tools a process asks for in its YAML (`tool_sets: [topology]` at process or
 * stage level). The names are the contract between definitions (versioned in the store) and code (registered here);
 * `processes.tool_sets` lists them with the processes that use each. Adding a set = one `registerToolSet` line + a name
 * in a YAML; the engine refuses to start a run whose definition names a set nobody registered.
 */
import type { Companai } from './core.ts'
import type { ProcessEngine } from './engine.ts'

export function registerCompanyToolSets(engine: ProcessEngine, core: Companai): void {
  engine.registerToolSet('topology', 'Propose and apply the project message topology (channels, who talks to whom).', ({ run, actor }) => core.collaboration.topologyTools(run, actor))
  engine.registerToolSet('project_templates', 'Review the company templates for a new project: adopt, adapt or set aside each one.', ({ run, actor }) => core.templates.projectStartTools(run, actor))
  engine.registerToolSet('reflection', 'Store memories and propose process changes after a decided gate.', ({ run, actor }) => core.memory.reflectionTools(run, actor))
  engine.registerToolSet('memory_review', 'List, keep, merge, re-scope or retire a cohort\'s memories; nominate global candidates.', ({ run, actor }) => core.memory.reviewTools(run, actor), ({ run }) => core.memory.reviewCheck(run))
  engine.registerToolSet('process_change', 'Read a process definition and submit a new version of it.', ({ run, actor }) => core.memory.processChangeTools(run, actor),
    // The gate's effect stores `run_context.proposed_process`; a draft step that published its memo but never called
    // companai_propose_process_version left the chairman approving nothing (`approved without a proposed process
    // version` on the box, run_10c347c419eb). The check sends the step back for the missing call instead.
    ({ run }) => run.run_context.proposed_process ? undefined : 'no new process version has been proposed yet: submit the full YAML with companai_propose_process_version (the memo alone is not the deliverable)')
  engine.registerToolSet('guidelines', 'Read the current guidelines and propose a new version or a retirement.', ({ run, actor }) => core.guidelines.tools(run, actor))
  engine.registerToolSet('triage', 'Answer, forward or escalate the questions a run has for the human.', ({ run, actor }) => engine.triageTools(run, actor))
  engine.registerToolSet('catalogue', 'Survey the charter roots of a Leitprojekt, annotate what was found and write the library index.', ({ run, actor, onPublished }) => core.catalogue.tools(run, actor, onPublished), ({ run, step }) => core.catalogue.unfinished(run, step))
  engine.registerToolSet('templates', 'Read the current templates and propose a company or project version.', ({ run, actor }) => core.templates.tools(run, actor))
  engine.registerToolSet('search', 'Record a search: open it, propose the candidates you are choosing between, signal what they produce, settle each one.', ({ run, actor }) => core.search.tools(run, actor))
  engine.registerToolSet('dream', 'Read the company\'s recorded searches, replay exploration policies over them, and propose the next one.', ({ run, actor }) => core.dream.tools(run, actor))
  engine.registerToolSet('workspace', 'Lay out the project folder, commit it, enter a protected part of it, decide a held write.', ({ run, actor }) => core.workspace.tools(run, actor))
}
