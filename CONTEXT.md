# CompanAI

A process-native AI company OS: personas staffed on roles run defined processes, decide at gates, and meet, all inside one DeepSeek Harness plugin. This file is the glossary for the language the code and the console use. It holds no implementation detail.

## Language

### Model routing

**Endpoint**:
A named, reachable place a model can be called: one base URL, one credential, and the models served there. Two LM Studio machines are two Endpoints, not one.
_Avoid_: Backend, server, provider URL, instance

**Provider kind**:
The API dialect an Endpoint speaks (for example OpenAI-compatible chat completions). It says how to call, never where.
_Avoid_: Backend type, API type

**Tier**:
A named model size personas are staffed on, ordered small to large. A persona's Tier is a statement about how much capability its work needs, not about which machine answers.
_Avoid_: Size, level, model class

**Candidate**:
One `Endpoint` plus one model name, listed in a Tier. A Tier holds Candidates in the order they should be tried.
_Avoid_: Fallback, alternative, route

**Precedence**:
The order in which a Tier's Candidates are tried. First healthy Candidate wins.
_Avoid_: Priority, ranking, weight

**Enabled**:
Whether an Endpoint may serve inference at all. A disabled Endpoint is skipped in every Tier without being removed from any.
_Avoid_: Active, on, available

**Free Endpoint**:
An Endpoint whose tokens cost nothing, because it runs on hardware the company already owns. Its usage is not metered against a run's budget and it may answer at full context width.
_Avoid_: Local provider, self-hosted

**Down**:
An Endpoint that has failed in a way a retry cannot fix: refused connection, unresolvable host, a server error, or a missing credential. A slow answer is not Down; a local model may think for minutes before its first token.
_Avoid_: Offline, unhealthy, unreachable

**Failover**:
Moving a turn to the next Candidate in its Tier after the current one is found Down. A turn restarts on the new Candidate; nothing is carried over from the failed attempt.
_Avoid_: Retry, fallback, degrade

**Probe**:
A cheap call to a Down Endpoint's model list, made to find out whether it has come back. Probes go only to Endpoints believed Down.
_Avoid_: Health check, ping, heartbeat

## Metering

**Usage**:
The tokens a provider reported for one model response — input, output, cache read, cache write — booked to the project that asked for the work, the `Endpoint` that served it and the model that answered. A response with no project behind it is Unattributed, never hidden.
_Avoid_: Consumption, traffic, load

**Spend**:
The list-price cost of `Usage`. A `Free Endpoint` produces Usage and no Spend, so Spend answers what the month costs and Usage answers what the company actually asked models to do.
_Avoid_: Cost, budget, burn

**Bucket**:
One slice of the time axis Usage is summed over — an hour, a day or a week — aligned to the reader's own calendar, not to UTC.
_Avoid_: Interval, window, period

## Retrieval

**Embedding mode**:
Where embeddings are computed: in this process, on an OpenAI-compatible server, or not at all (lexical scoring). Embeddings are not served by an Endpoint, and the two are configured separately on purpose.
_Avoid_: Embedding provider, embedding backend

