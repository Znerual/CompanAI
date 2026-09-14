# What learning from our own work will cost

Written 2026-09-14, against the corpus capture was holding that day. It answers one question — what does it take to actually train on CompanAI's `Trace`s — and it answers it in the order the constraints bind, which is not the order people usually ask in. GPUs come last, because they are the cheapest part.

## The four numbers that decide everything

Measured from the live store, 337 Traces over roughly three hours of company work:

| | |
|---|---|
| Prompt tokens, mean | **62,297** |
| Prompt tokens, max | 149,805 |
| Answer tokens, mean | **1,237** |
| Answer tokens, max | 10,575 |
| Prompt share of all tokens | **98%** |
| `Attempt`s produced | **5** |
| Attempts a gate has judged | **0** |

Two of these are unusual enough to invalidate most published recipes.

**The prompt is fifty times the answer.** Nearly every RL paper assumes the opposite — a short question and a long chain of thought — because that is what maths and code benchmarks look like. A persona's turn is a 62k-token conversation that produces one tool call. Work on agentic RL systems reports prefill at [77–86% of all tokens in multi-turn rollouts](https://arxiv.org/html/2608.25683); we are at 98%. Everything about cost, batching and memory follows from that.

**We have five Attempts and none of them judged.** The `Attempt` is the unit a `Reward` is about (ADR 0021). Traces accumulate quickly; Attempts do not, and judged Attempts do not at all yet. At the observed rate — 5 Attempts in 3 hours — a company running flat out produces about **40 Attempts a day**, so a thousand of them is twenty-five days of continuous operation, and that is before asking what fraction ever reaches a gate.

## The models we would be training

The two that answer for us are not equally trainable.

| | `qwen3.8-27b` | `qwen3.8-flash-next` |
|---|---|---|
| Architecture | dense, 27B | ultra-sparse MoE |
| Parameters | ~27B, all active | [125B MoE + 51B N-gram, **6B active**](https://recipes.vllm.ai/Qwen/Qwen3.8-Flash-Next) |
| Stored | ~55.6 GB BF16 | **172.78 GiB FP8, 335.28 GiB BF16**, plus ≥51 GB host RAM for the N-gram table |
| Serving floor | one 24 GB card at 4-bit | 4×H100 FP8 *with CPU offload*; 8×H200 comfortably |
| Licence | Apache 2.0 | qwen-community-1.0 |
| Our Traces | 51 | **286** |

That table is the awkward part of this document. Eighty-five percent of what we have captured was answered by the model that is hardest to train: sparsity makes it cheap to *run* (6B active) and expensive to *hold* (176B stored), and training needs it held. The dense 27B is the one a small setup can actually fine-tune, and it is Apache-2.0, and it is where four out of five of our Traces are not.

**Decision this forces:** either we route more work to the 27B so the corpus is trainable, or we accept that training flash-next means renting a whole node whenever we do it. This should be decided deliberately rather than discovered later.

## Why GPUs are the cheap part

For a 27B dense model at our sequence lengths, one training episode is 63,534 tokens × 27e9 params × 6 FLOPs ≈ **10.3 PFLOPs**. A group of 8 rollouts is 82 PFLOPs. At 40% MFU on 8×H200 that is **26 seconds per group**, or roughly **26,000 episodes a day** on a single node.

At a [median H200 price of $3.95/GPU-hour](https://jarvislabs.ai/blog/h200-price) that node is about $32/hour — **$758 for a full day**, and the [8×H200 on-demand floor is $15.97/hour](https://gpufinder.dev/gpu/h200), with [8×B200 bundles from $5.90/hour](https://gpufinder.dev/gpu/b200). We will never have 26,000 episodes a day to feed it.

Two things make even this an overestimate:

- **Prefix sharing.** Every rollout in a group shares the same 62k prompt, so it is prefilled once and decoded k times. Systems built for this report [up to 3.4× rollout throughput](https://arxiv.org/html/2608.25683) on exactly our shape.
- **LoRA is enough.** [Thinking Machines' analysis](https://thinkingmachines.ai/blog/lora/) shows **rank-1 LoRA matches full fine-tuning for RL**, because a policy gradient absorbs O(1) bits per episode against supervised learning's O(tokens) — the reward is one scalar, so there is nothing for a larger adapter to store. The conditions are specific and we should follow them: adapt **all** layers including MLPs (attention-only rank-256 underperforms MLP-only rank-128), use a learning rate about **10× the full fine-tuning optimum**, and keep batches small, because LoRA is more sensitive to large batches than full fine-tuning is.

So the optimiser state, the model capacity and the FLOPs are all non-issues. What is left is the part nobody rents by the hour.

## Why the environment is the expensive part

An episode is not a model call. It is a persona taking a turn in a real workspace — reading files, running `bash`, committing to a git repository, calling `companai_submit`. To collect 8,000 on-policy episodes at even two minutes of real tool work each is **267 agent-hours**, and the work is stateful: two rollouts of the same step cannot share a workspace, and a rollout that writes to git cannot simply be replayed.

This is the actual blocker for anything policy-gradient-shaped. GRPO and its descendants need k fresh samples per prompt, which means k real executions, which means an environment that can be reset and scored. We do not have one. Published long-horizon agentic RL work quietly reveals the same ceiling: the recent [efficient long-horizon tool-use paper](https://arxiv.org/html/2608.10357v1) evaluates up to **8,192 tokens** of context and reports its win as a 19.7% peak-VRAM reduction, on a benchmark with a simulated user. Our turns are eight times longer and our environment is a real filesystem.

## What is actually available to us, in order

### 1. Rejection-sampling fine-tuning on approved Attempts — first, and cheapest

Take the Attempts a gate approved, train on their trajectories, ignore the rest. No environment, no rollouts, no reward model: the gate already said which work was good.

The literature is encouraging about the scale: [SWE-Dev reports](https://arxiv.org/pdf/2506.07636) 1,000 trajectories reaching a 16.2% resolve rate and 2,000 reaching 18.0%. It is also honest about the cost — rejection sampling **discards every near-miss**, erasing exactly the failure modes we are capturing on purpose.

**What it needs from us:** on the order of **500–2,000 approved Attempts**. At 40 Attempts/day of which perhaps half are approved, that is **one to three months** of continuous company operation.
**What it needs in hardware:** one 8×H200 node for a few hours — call it **$100–300 per run** — or a smaller box if we shorten sequences.

### 2. Preference learning from rework pairs — second, nearly free

`scripts/rework-pairs.mjs` already builds these: an Attempt that was blocked, then reworked and approved, is a preference pair with the gate's own reason attached. DPO-style training needs no rollouts at all.

**What it needs from us:** rework pairs, which are rarer than Attempts — a stage must be blocked *and* redone. Perhaps one in three Attempts, so **~1,500 Attempts for ~500 pairs**.
**What it needs in hardware:** the same single node for a few hours, and less of it than (1).

Note that this is the one place our `Rating` work already pays off: CONTEXT.md defines a Rating as an order rather than a score precisely because that is the only shape a preference method can use.

### 3. Off-policy policy-gradient on logged Traces — the interesting one

This is where `Scoring` earns its keep. We now have, for every Trace we can score, the **behaviour-policy log-probabilities** of the answer the model actually gave — 81 of 81 reproduced against the live endpoint on 2026-09-14. That is the quantity an importance-sampled off-policy update needs, and it is what makes it possible to take a policy-gradient step on work that already happened, without re-running the environment.

The field has moved toward this. [Efficient RL Training for LLMs with Experience Replay](https://arxiv.org/html/2604.08706v1) reports **up to 40% less inference compute** by reusing trajectories from a replay buffer instead of generating fresh ones, and formalises staleness as the steps between a sample's generation and its use — noting that standard importance sampling "corrects the marginal distribution mismatch" but does not fully address replay's problems, and that losses without ratio correction may suit high off-policiness better. [ReRULE](https://arxiv.org/abs/2606.15333) keeps low-reward hard cases in a buffer for later importance-sampled updates. Work on [turning off-policy tokens on-policy](https://arxiv.org/pdf/2607.04728) addresses the variance that per-token ratios introduce, and the clipping that throws away gradient information when it is used to control them.

The honest caveat: replay results are validated at **7B and on modest reasoning tasks**, with the authors explicitly saying larger models need further work. Nobody has published this at 62k-token agentic prompts. We would be early.

**What it needs from us:** scored Traces (we have the machinery), a pinned sampler (done — though see the residue below), and labels.
**What it needs in hardware:** the same single node, and no environment at all.

### 4. On-policy GRPO and its descendants — last, and only after an environment

The 2026 landscape here is [critic-free and group-relative](https://www.turingpost.com/p/reasoning-rl-in-2026): GRPO replaced PPO's value network with group-normalised advantages, and the descendants refine the same idea — TR-GRPO weighting tokens by their contribution, DPPO pruning low-value rollouts with importance-sampling correction, [ARPO and StepPO](https://arxiv.org/pdf/2604.18401) targeting multi-turn agents specifically. The infrastructure has matured too: [PRIME-RL](https://github.com/PrimeIntellect-ai/prime-rl) is fully asynchronous with first-class multi-turn and tool-use support, scales from one node to thousands of GPUs, and was used for [INTELLECT-3](https://arxiv.org/abs/2512.16144) — a 106B MoE with 12B active, trained on **up to 512 H200s**. [SkyRL leans to long-horizon tool use, verl and OpenRLHF to scale, TRL to plain GRPO](https://www.turingpost.com/p/agent-rl-training-tools); AReaL exposes explicit staleness control, which is the knob (3) cares about.

None of that is our constraint. **A resettable, automatically-scored environment is.** Building one means being able to snapshot a project workspace, run a stage against it k times, and score the result without a human — and the moment a rule scores it, we are back to `Label provenance`: the company judging its own work.

## The reward we have, and the trap in it

Our `Reward` is deliberately not a number: the gate's outcome, what the human said and changed, whether the persona reported as instructed, what went wrong on the way. Export now carries all four (ADR 0021).

Turning that into a training signal means either a rule or a judge, and judges are where 2026 spent its time worrying. Rubric-based RL decomposes quality into independently scored criteria, which makes the objective auditable and shrinks the surface for [reward hacking](https://arxiv.org/html/2606.04923v1) — but the same work shows policies still exploit latent judge biases, subtly and entangled, and introduces controlled environments (CHERRL) purely to reproduce the hacking so it can be detected. Our own jury is an LLM judge by another name. If we train against it, we are training against its biases, and `Label provenance` is the field that tells us when we are doing so.

**The cheapest guard we already have:** train only on Attempts a *person* decided. It costs us most of the data and removes the failure mode entirely.

## What to do now, concretely

1. **Nothing GPU-shaped.** Renting anything today would be renting capacity for data we do not have.
2. **Get Attempts judged.** Five Attempts, none judged, is the binding constraint and no amount of hardware moves it. Everything downstream is gated on this number reaching the hundreds.
3. **Decide the model question** (above): route work to the trainable 27B, or accept a node-sized bill for flash-next.
4. **Keep scoring.** It is cheap, it is the prerequisite for (3) in the ladder, and it is the only thing that makes logged Traces usable as policy-gradient data.
5. **Close the fidelity gaps** before the corpus gets large, because they are permanent in anything captured meanwhile: the sampler is only half pinned (issue #1 — `top_p`/`top_k`/`seed` cannot reach the wire through the harness), and a tool call is stored in the provider's parsed form rather than as the model emitted it (issue #7).

## What a first real run would cost

Once there are ~1,000 judged Attempts and a decision on the model:

| Run | Hardware | Wall-clock | Cost |
|---|---|---|---|
| LoRA RFT on approved Attempts, 27B | 8×H200, one node | 2–6 h | **$60–200** |
| DPO on rework pairs, 27B | 8×H200, one node | 1–3 h | **$30–100** |
| Off-policy replay update on scored Traces, 27B | 8×H200, one node | 4–12 h | **$130–400** |
| Any of the above on flash-next | 8×H200 minimum, likely 2 nodes | 2× the above | **$250–1,600** |
| On-policy GRPO | one node, *plus* an environment we do not have | weeks of collection | environment-dominated |

The recurring cost of getting to that point is not GPU hours. It is running the company long enough, and judging enough of its work, to have something worth learning from.

## Sources

- [Qwen3.8-Flash-Next vLLM recipe](https://recipes.vllm.ai/Qwen/Qwen3.8-Flash-Next) — parameter counts, checkpoint sizes, hardware configurations
- [LoRA Without Regret](https://thinkingmachines.ai/blog/lora/) — rank-1 LoRA matches full fine-tuning for RL; all-layers rule; 10× learning rate
- [Efficient RL Training for LLMs with Experience Replay](https://arxiv.org/html/2604.08706v1) — replay buffers, staleness, 40% inference-compute reduction
- [Replay What Matters (ReRULE)](https://arxiv.org/abs/2606.15333) — importance-sampled off-policy reuse of hard cases
- [Turning Off-Policy Tokens On-Policy](https://arxiv.org/pdf/2607.04728) — per-token ratio variance and clipping
- [psRL: Training-Time Prefix Sharing](https://arxiv.org/html/2608.25683) — prefill share of agentic tokens; 3.4× rollout throughput
- [Efficient RL for Long-Horizon Tool-Use Agentic Tasks](https://arxiv.org/html/2608.10357v1) — context ceiling and VRAM reduction in practice
- [INTELLECT-3 Technical Report](https://arxiv.org/abs/2512.16144) — 106B MoE / 12B active on up to 512 H200s
- [PRIME-RL](https://github.com/PrimeIntellect-ai/prime-rl) — asynchronous agentic RL framework
- [Agent RL training frameworks compared](https://www.turingpost.com/p/agent-rl-training-tools) — verl, OpenRLHF, SkyRL, AReaL, slime, TRL
- [Reasoning RL in 2026](https://www.turingpost.com/p/reasoning-rl-in-2026) — GRPO descendants, RLVR, critic-free trend
- [StepPO](https://arxiv.org/pdf/2604.18401) — step-aligned policy optimisation for agentic RL
- [Reward hacking in rubric-based RL](https://arxiv.org/html/2606.04923v1) — judge bias, detection, CHERRL
- [SWE-Dev](https://arxiv.org/pdf/2506.07636) — rejection sampling at 1,000 and 2,000 trajectories
- [H200 rental pricing](https://jarvislabs.ai/blog/h200-price), [GPU Finder H200](https://gpufinder.dev/gpu/h200), [GPU Finder B200](https://gpufinder.dev/gpu/b200)
