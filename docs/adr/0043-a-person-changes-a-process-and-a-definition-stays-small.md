# A person changes a process, and a definition stays small

Personas no longer start process changes. A reflection is not offered `companai_propose_process_change` unless `processChanges.fromPersonas` is set, so a process definition changes only when a person asks for it through `processes.request_change`. Any change, from whoever asked, may install at most `processChanges.maxDefinitionChars` characters of YAML (24,000 by default; the largest seed serialises to 17,400).

The self-improving loop was the obvious design and it ate the work it was meant to improve. In the Drone Detection company, up to 2026-12-19, the personas ran 194 process changes and 1,319 reflections beside 125 experiment series. Every gate started a reflection, and a reflection that blamed the process started a change. Each change added clauses: receipts, checksum rules, dispatch bounds and other guards against the last failure. None of them removed one. Experiment-series grew from 5,700 characters at version 1.2.1 to about 98,000 at 1.50.0. Every stage turn read that text, so turns ran out of context, answers ran into their token ceiling, and the drafting persona asked again and again for a larger tier, so that it could write a larger process. The questions that reached the human were about the framework, not the experiment.

A size limit alone would have stopped the growth without stopping the loop, which still spent a run on every gate. Turning the loop off without a limit would have left one person's change free to grow the same way.

## Consequences

- The box patch also turns off reflection after every gate (`memory.reflect: false`) and the dream cycle (`dream.auto: false`), and it gives housekeeping one lane. Memory review stays on its Timetable, and with no reflections writing memories it is rarely due.
- The repo seeds are version 3.0.0, so the boot after this change makes the lean seed text current again, because at boot a seed file with a higher version outranks a registered one (`engine.loadProcessDir`). The versions the personas registered stay as older rows.
- A lesson that should change a process reaches a person as a question, not as a new version.
