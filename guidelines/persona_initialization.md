---
id: persona-initialization
version: 1.0.0
title: Persona initialization at project start
roles: [management, chairman]
processes: [project-start]
stages: []
---
# Persona initialization at project start

Read before staffing a project (`companai_staff_team`).

1. Derive the team from the processes the project will run: every stage owner and step role needs a persona; add a
   role only when a stage or step requires it. Management is always on the team; the budget controller joins when
   spend or model tiers matter (almost always).
2. One persona per role per project by default. A second character of the same role is justified only by clearly
   separate workstreams (say which).
3. Model tiers are the budget controller's decision, not yours: do not request tiers, describe the load.
4. Give every persona a personal workspace `Personas/<role>--<character>/` and say what it is for.
5. Cross-project personas (reusing a persona from a similar project) are the exception: name the project and the
   knowledge you expect to transfer.
6. Write the team plan (who, why, expected load, open questions) as the stage's artefact and into `PM/team.md`.
