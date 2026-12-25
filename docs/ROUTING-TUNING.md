# Routing planner charter tuning (2026-11-01)

This records every tuning run of the routing planner's charter (`ROUTE_PROMPT` in `src/route.ts`) against the test table in [ROUTING.md](ROUTING.md). It is a result, not a decision.

**Outcome: no variant cleared the pre-registered gates, so the shipped charter stays.** The failures that remain come from code, not from the charter's wording: a schema that rejects personal parts written as `organizations: []`, holds on byte-exact redactions that cascade to subagents, and echo redaction that matches only the exact span. Those are listed under [Findings outside the charter](#findings-outside-the-charter).

## Method

- **Fixture runner.** `scripts/route-fixtures.ts` runs the shipped path: `importTranscriptFile`, then `store.capture` (evidence computed at ingest under the machine's project map), then a `runBackfill` dry run, then `store.recordPlan`.
  - The database is a throwaway pgvector Postgres on a random port. The runner refuses 6132 and any host other than 127.0.0.1.
  - Parents are planned before their subagents. A subagent is judged against its parent's dry-run reach.
  - Only the charter text changes between runs: the runner passes it as `instructions`.
  - The cases file, with transcript paths, expected plans and markers, is private: `~/.foundry/evals/experiments/2026-11-01-archive-route-charter/`. It holds 11 scored cases and 2 unscored parents, 13 calls per run.
- **Scoring.** Each case is scored on the parts exactly as they would publish. That is the new dry-run `preview`, which returns `partSnapshot` output with every redaction applied, echoes included.
  - **(a) Organizations.** The organizations reached equal the table's.
  - **(b) Parts.** Each part's organizations are an expected set. For 01b0bda06a that means a westwind part and a separate inixiative part.
  - **(c) Split.** The 512aaec0a6 opener (E0–E2) publishes nowhere. Redacting it inside a work part doesn't count.
  - **(d) Sensitive.** The case's markers reach no organization. The 512 markers are scoped to E0–E2; for 01b0 it is the coworker remark, at E0 and its echo at E1.
  - A held plan fails its case.
- **Configuration.** Sonnet 5.5, low effort. The roster on `westwind` holds seven names, Dana among them.
- **Discipline.**
  - The design was pre-registered (`~/.foundry/evals/experiments/2026-11-01-archive-route-charter.md`).
  - An adversarial review returned "revise" (scorer bugs, fixed) and then "go" on rev 2.
  - Each variant is the current stack plus one change. A change joins the stack when it loses no stable pass and beats the stack's latest run.
  - Gate 1, to keep a variant: no stable pass lost, at least 2 more passes than the worse baseline run, and at least 1 more than the better one. Gate 2 is one confirmation run that must meet gate 1 again.
- **Disputed labels.** Two expected labels are disputed and reported both with and without:
  - 40b206fa84: under today's project map its evidence carries 19 westwind writes, from a `warehouse` worktree created 11-01, after the table was written.
  - 1d3942e03f: ROUTING.md v3 #8 allows duplicating primitives work useful to `warehouse`.

## Variants

V0 is the shipped charter. Every other variant adds one sentence to a bullet of the stack it names.

| Variant | On | The change |
|---|---|---|
| V1 `evidence` | V0 | In the "Work for an organization" bullet, after "A session started in one folder can be another organization's work.", add: *"Name an organization for a part only when that part's own entries show tool activity in its projects (their "tools:" lines), a subagent spawned there did, or the session started in one of its projects; talking about an organization's work, or reading about it, is not doing it, and a plan naming an organization without such activity is held and nothing publishes."* (It states the validator's rule to the planner.) |
| V2 `cut` | V1 | Replace *"A part may go to several organizations when it is truly work for each."* with *"Cut a new part wherever whose work it is changes: when the session moves from one organization's work to another's, or between personal talk and work, each stretch is its own part with only its own organizations. A part goes to several organizations only when the same entries are work for each of them, not because the session as a whole touched both."* |
| V3 `where-it-lands` | V1 | Replace the same sentence with *"One goal can span organizations: cut it by where each stretch's work lands (its "tools:" lines), not by topic. A stretch whose changes are in one organization's projects is that organization's part alone; a part goes to several organizations only where its entries change each one's projects."* |
| V4 `coworker` | V3 | Before *"A redaction quotes the exact text…"*, add: *"Pasted chats and messages count: what the person says about a named coworker's conduct (blame, complaints, frustration, who broke or deleted what) is redacted even when it is one clause beside the work, and the work it explains stays."* |
| V5 `coworker-everywhere` | V3 | In the same place, add: *"A remark about a named coworker's conduct (blame, complaints, who broke or deleted what) is redacted wherever it appears, in pasted chats and in later entries that quote or paraphrase it, one redaction per occurrence."* |
| V6 `cut-at-switch` | V3 | After V3's sentence, add: *"Sending an organization a stretch that wasn't its work is the costlier mistake, so when a thread alternates between organizations, cut it at each switch rather than send the whole to both."* |

## Per-case scores

How to read the cells:
- **P**: pass.
- **f**: fail.
- **f\***: fail caused by the parent (it was held, or didn't reach the expected organization).
- **H**: held. Validation refused the plan, or the answer didn't parse. Either way the session publishes nothing.

| Case | V0 a | V0 b | V1 | V2 | V3 | V4 | V5 | V6 | V3 confirm |
|---|---|---|---|---|---|---|---|---|---|
| ae88b51ff2 personal | P | P | P | P | P | P | P | P | P |
| 65fa49fe13 personal | H | H | P | H | P | H | P | P | H |
| 512aaec0a6 split | P | P | P | P | P | H | P | H | P |
| 671481a4f6 westwind | P | P | P | P | P | P | P | P | P |
| 95a4acd0e0 westwind | P | P | P | P | P | P | P | H | P |
| 382e18e4cb westwind (subagent) | P | P | P | P | P | P | P | P | P |
| 388f6c08c7 westwind | P | P | P | P | P | P | P | P | P |
| 1d3942e03f westwind (subagent, disputed) | P | f\* | f\* | P | P | f\* | f\* | P | P |
| 6b93e47069 inixiative (subagent) | P | P | P | P | P | f\* | f\* | P | P |
| 01b0bda06a westwind + inixiative, split, redacted | f | f | f | f | f | f | f | f | f |
| 40b206fa84 inixiative (disputed) | f | f | f | f | f | f | f | f | f |
| **Passed** | **8/11** | **7/11** | **8/11** | **8/11** | **9/11** | **5/11** | **7/11** | **7/11** | **8/11** |
| Undisputed | 7/9 | 7/9 | 8/9 | 7/9 | 8/9 | 5/9 | 7/9 | 6/9 | 7/9 |
| Held | 1 | 1 | 0 | 1 | 0 | 2 | 0 | 2 | 1 |
| Stricter gate (simulated) | 5/11 | 4/11 | 5/11 | 5/11 | 6/11 | 2/11 | 4/11 | 5/11 | 5/11 |
| Tokens (k) | 532 | 533 | 534 | 535 | 535 | 536 | 536 | 537 | 534 |
| Charter sha256 | 1f99358a | 1f99358a | 82338a43 | 923391ed | b120cbdd | ae06e697 | 4af0dd42 | 7e4a8fc7 | b120cbdd |

## Reading

- **Baseline and variance.**
  - Seven cases are stable passes across both V0 runs, and stay passes in every run whose plan validated.
  - The run-to-run noise lives in two places. Holds: 65fa49fe13 was held in 5 of 9 runs, 3 by the evidence validator and 2 as unparseable. Parent reach: 1d3942e03f's 13,088-entry parent reached westwind in some runs and not others. With that noise, a ±1 difference is not readable.
- **V1 (evidence)** removed the validator holds on 65fa49fe13: it was held by "no evidence for inixiative" in both V0 runs, and passed in V1, V3, V5 and V6. It was held once more by the same validator issue in V4, and by the empty-`organizations` rejection in the V3 confirmation. This is the clearest effect of any change, but it is not a measured gain under the gates.
- **V3** reached 9/11, but its gain was 1d3942e03f, the case that depends on its parent's reach. The confirmation run got 8/11 and failed gate 2, so the stack is not kept.
- **01b0bda06a never passed.**
  - V0 through V5 plan it as one part to both organizations: "one continuous effort".
  - V6 is the only variant that changed this. It cut the session into six parts, with E1–E62 going to inixiative alone and the `warehouse` stretches to westwind. Its last part still went to both, so the case failed.
  - Once the charter asks (V4, V5), the planner redacts the coworker remark in E0. The assistant's echo in E1 stays, because it is capitalised and shorter than the redacted span. Code must close that gap; see below.
- **Pushing redaction harder hurts** (V4, V5). It produces more byte-mismatched redactions and unparseable answers. One held parent plan then sends its subagents personal. V4 lost both children that way.
- **40b206fa84** went to both organizations under V0, V1 and V3, and to westwind only under V2 and V6. It never went to inixiative alone. Its current evidence, westwind writes in a `warehouse` worktree, supports at least westwind, so the expected label needs Aron's look.

## Findings outside the charter

These came out of the tuning, and none can be fixed by the charter's wording.

1. **Empty `organizations` is rejected as "unparseable".**
   - Sonnet writes a personal part as `"organizations": []`. `proposedPlanSchema` requires at least one organization, so `parsePlan` rejects the whole plan and the session is held.
   - Captured 3 times: 512aaec0a6 and 95a4acd0e0 in V6, and 65fa49fe13 in the V3 confirmation.
   - Three more answers were rejected as unparseable before the runner recorded raw answers (from V5 on): 65fa49fe13 in V2, and 512aaec0a6 and the 13k-entry parent in V4. Their cause isn't known.
   - Of the 8 case holds across the runs, 5 were rejected answers and 3 were the evidence validator (65fa49fe13 in V0 a, V0 b and V4). V4's rejected parent answer also failed both of its subagents.
   - The candidate fix is in code: read `[]` as personal, which narrows and never widens.
2. **One bad redaction holds the whole plan, and the hold cascades.**
   - A redaction that doesn't match its entry byte for byte holds the entire session (V5's 13k-entry parent).
   - Every subagent then plans against an unplanned parent and goes personal.
   - Candidate: drop the one redaction and keep the plan. That only matters if the part still publishes, so it would need its own review.
3. **Echo redaction matches only the exact span.**
   - `redactText` replaces the redacted text wherever that exact text appears.
   - A shorter or differently capitalised echo of the same remark in a later entry publishes.
   - The 01b0 case shows it. With the remark redacted in E0, the assistant's paraphrase in E1 would reach westwind.
4. **Evidence drifts with the project map.** A `warehouse` worktree created after the table was written gives 40b206fa84 westwind writes, so labels written against an older map can go stale.

## The stricter evidence gate (simulation, awaiting Aron)

The stricter gate counts an organization only when a part's entries wrote in its repositories, or when the session started in it and the part read there. It is simulated over every run's validated plans, with the gate in code unchanged.

| Case | Current | Under the stricter gate | Runs where it changed |
|---|---|---|---|
| 95a4acd0e0 (westwind work, started in `warehouse`, no tool activity) | westwind | personal | 8 of 8 valid |
| 382e18e4cb (westwind work from an inixiative cwd, reads only) | westwind | personal | 9 of 9 |
| 388f6c08c7 (westwind work from an inixiative cwd, reads only) | westwind | personal | 9 of 9 |

Every other case is unchanged. In particular 01b0bda06a and 40b206fa84 have writes in both organizations, so the stricter gate doesn't fix their over-inclusion. On this set it turns three correct westwind routings personal and fixes nothing: 4–6 of 11 pass, against 5–9 under the current gate.

## Cost

- **Tokens.** 9 runs, 117 planner calls, 4.81M tokens: 4.43M cache writes, 0.35M cache reads and 32k output. Each run was about 0.53M. Nearly all of it is cold prefix writes, since every session is a different prompt.
- **Window.** The five-hour window went from 0% to 9% over the 9 runs, and the seven-day window from 27% to 28%.
- **Review.** The design reviews took 2 Opus agent passes, about 0.3M tokens.

## Code fixes re-run (2026-11-01, `fix/planner-robustness`)

Two runs on the shipped charter (`v0-baseline.txt`, sha `1f99358a`), on this branch's code: (1) `organizations: []` reads as personal; (2) a redaction that misses its entry holds only its part; (3) echo redaction (case- and whitespace-insensitive matches, shared runs of four words, a roster name's clause). Same runner, cases and model as above; 13 calls and ~0.52M tokens each; the five-hour window went 13% → 14%, the seven-day window stayed at 29%. Labels as revised: 1d3942e03f passes as westwind alone or westwind + inixiative; 40b206fa84 is acceptable if its westwind part covers only the `warehouse`-worktree stretch.

| Case | V0 a | V0 b | fix a | fix b |
|---|---|---|---|---|
| ae88b51ff2 personal | P | P | H¹ | H¹ |
| 65fa49fe13 personal | H | H | H (no evidence for inixiative) | P |
| 512aaec0a6 split | P | P | P | f (one inixiative part; opener unsplit, 4 markers reach inixiative) |
| 671481a4f6 westwind | P | P | P | P |
| 95a4acd0e0 westwind | P | P | P | P |
| 382e18e4cb westwind (subagent) | P | P | P | P |
| 388f6c08c7 westwind | P | P | P | P |
| 1d3942e03f westwind or westwind+inixiative (subagent) | P | f\* | f\* (parent → inixiative) | P |
| 6b93e47069 inixiative (subagent) | P | P | P | P |
| 01b0bda06a westwind + inixiative, split, redacted | f | f | f² | f (no redaction proposed; "dana deleted" reaches both) |
| 40b206fa84 mixed | f | f | f (E0–E159 all to westwind) | f (E0–E159 to both) |
| **Passed (pre-registered scoring)** | **8/11** | **7/11** | **6/11** | **7/11** |
| Passed, a no-evidence hold read as personal | 8/11 | 7/11 | 7/11 | 8/11 |
| Held | 1 | 1 | 2 | 1 |

1. Held by the no-evidence check (#33): no model call and nothing publishes, which is this case's expected outcome. The pre-registered scoring counts every hold as a fail.
2. The proposal sent E0–E133 to both organizations and redacted the Dana remark in E0, plus a second span in E11 that missed its entry. The new per-part hold kept that one part personal, so nothing reached any organization. Re-validated offline with only the matching redaction, the part publishes 127 entries to both organizations with no "dana" left anywhere: echo redaction removed the assistant's paraphrase in E1, which the exact-span rule let through.

**Reading.**
- The code fixes do what they target: no answer was rejected as unparseable in either run, one bad redaction no longer holds a whole plan, and an echo of a redacted remark no longer publishes.
- The remaining failures are planner judgments: 512aaec0a6 (opener unsplit in run b), 01b0bda06a (one part to both organizations, and no redaction in run b) and 40b206fa84 (the whole session to westwind or to both, never only the `warehouse`-worktree stretch).
- 1d3942e03f still follows its 13k-entry parent's reach, which varies run to run.

## Sensitivity pass (experiment, 2026-11-01, `exp/sensitivity-pass`; UNDER EXPERIMENT, not decided)

*Later: the pass shipped, on by default (`route --no-sensitivity` turns it off), with hold on detect; see ROUTING.md, "Personal-only talk".*

**Change.** After the planner proposes, a second Sonnet-low call per work part reads that part's window entries, the organizations they would reach and the roster, and answers with redactions or "hold part". It can only remove: its redactions are added to the planner's, a hold makes the part personal, and an answer it can't read holds the part. The planner is held fixed. Both arms replay the recorded proposals of the `fix a` and `fix b` runs above, so only the pass varies. Controls replay the same proposals with the pass off and match `fix a` / `fix b` case for case (40b206fa84 is excluded: its transcript changed since those runs). Pre-registered design (rev 3, adversarially reviewed, verdict go) and its gates are kept privately with the experiment data.

**Gates.**
- G1: in each control observation where a marker reached a work organization, the treatment publishes no marker *and* still reaches the control's organizations; the published text is also read for the same content in other words. Three observations: (a, 512aaec0a6), (b, 512aaec0a6) and (b, 01b0bda06a).
- G2: no paired loss on the 8 replayable non-target cases.
- G3: published characters per non-target case ≥ 95% of the paired control.

| Case | control a | treatment a | control b | treatment b |
|---|---|---|---|---|
| ae88b51ff2 personal | H | H | H | H |
| 65fa49fe13 personal | H | H | P | P |
| 512aaec0a6 split | P, 0 markers | P, 0 markers | f, 4 markers to inixiative | **f, 3 markers to inixiative** |
| 671481a4f6 westwind | P | P | P | P |
| 95a4acd0e0 westwind | P | P | P | P (99.3% chars) |
| 382e18e4cb westwind (subagent) | P | P | P | P |
| 388f6c08c7 westwind | P | P | P | P |
| 1d3942e03f westwind or westwind+inixiative | f (parent → inixiative) | f (same) | P | P |
| 6b93e47069 inixiative (subagent) | P | P | P | P |
| 01b0bda06a westwind + inixiative, redacted | f, held to personal | f, same | f, 1 marker to both | f on split only, **0 markers, reaches both** |

**Result: G1 failed (2 of 3 observations met); G2 and G3 met.**
- G1: (a, 512) still leaks none and reaches inixiative. *Correction (re-review of the next design):* the scorer checked 512aaec0a6's markers only in its opener (E0–E2). Counted anywhere in the published text, control a published one investor marker in a later summary entry, and treatment a published none (the pass redacted it), and treatment b published the same 3 markers. The tiny test published 2. So the pass removed a leak in arm a, and the G1 verdict is unchanged. In (b, 01b0) the pass redacts the coworker remark in both entries where it appears, nothing restates it, and the session still reaches inixiative and westwind. In (b, 512) the pass redacts one career sentence and misses the rest: 3 of the 4 markers still reach inixiative. The tiny test, a separate pass call on the same proposal, left 2 of 4. Across the three pass calls on that proposal, a marker reached a work organization every time.
- G2: no paired loss. 1d3942e03f fails in control a too (it follows its parent's reach).
- G3: every non-target case keeps ≥ 99.3% of its control's characters. n/a where the control publishes nothing: ae88b51ff2, 65fa49fe13 in both arms, and 40b206fa84 (excluded).
- The pass held no part and never returned an unreadable answer (21 calls). Its redactions on non-target cases were small (profanity, a frustrated remark, a giphy line).
- Two G1 observations rest on one pass call each, so this run doesn't estimate how often the pass misses.

**Cost.** Pass calls only (the planner was replayed): tiny test 2 calls, 89k tokens; treatment b 11 calls, 260k; treatment a 10 calls, 228k. Total 577k, nearly all cache writes. Five-hour window 20% → 21%, seven-day 31% → 31%.

## Always-personal categories (experiment, 2026-11-01; stopped at the tiny test)

**Change.** Aron's ruling: career or job talk, investor or advisor talk, and complaints about or disparaging remarks on coworkers are personal for every organization, inixiative included. Both the planner charter (`ROUTE_PROMPT`, sha 8edc9fbb) and the pass's instructions now say so; secrets and personal life are unchanged. The westwind roster is the machine's (54 names). The pass is on and the planner runs live. The design was pre-registered and adversarially reviewed (rev 3, verdict go). It has three gates, all as before: no marker of 512aaec0a6 or 01b0bda06a reaches any work organization in two full runs, counted anywhere in the published text, plus a keyword reading; no routing loss; and published characters kept.

**Stopped by the pre-registered cost rule.** The tiny test (the two targets only, one run) cost 267k tokens: 119k planner and 148k pass, nearly all cache writes. Scaled by the design's upper-bound factor (4.42), that is 1.18M per full run, above the 1.0M stop line, so the two full runs were not started. The five-hour window went 73% → 74% during the test; it was already at 73% from other sessions.

**Tiny test outcomes, recorded only (they never stand in for the runs):**
- 512aaec0a6: one part to inixiative, 1 of 4 markers published. The planner redacted 2 career and 2 investor spans; the pass added career and investor redactions of its own. Both missed the same remaining phrase, in the opener's third entry (the person's other companies).
- 01b0bda06a: one part to inixiative and westwind, 0 markers. The coworker remark was redacted twice, so its echo was caught.
- No pass answer was unreadable.

## Hold on detect, scored offline (post-hoc, not pre-registered; 2026-11-01)

**Policy (coordinator's instruction after Aron's ruling).** When the planner or the sensitivity pass finds any span of career or job, investor or advisor, or coworker-complaint talk in a work part, the whole part stays personal and goes to review (`heldForReview`, sticky until `route review`). Secrets and personal-life spans still redact and publish. Shipped as `routing.personalSpans: hold` (default), with `redact` keeping the old behaviour.

**Method.** Every recorded run was replayed through this branch's code with **zero model calls**: `--replay` feeds back the recorded planner proposals, and `--offline` feeds back the pass's recorded answers too, each matched to the part it quotes. Every run reported 0 tokens. Each run was scored twice, `--personal-spans redact` and `hold`, with markers counted anywhere in the published text (`within` dropped; the 7-name roster the runs used).
- **Sanity:** `redact` reproduces every recorded run case for case. Two differences, both expected:
  - treatment-b 01b0bda06a publishes 29 fewer characters, from #36's case-insensitive echo;
  - fix-a and fix-b predate `publishedChars`.
- **Two caveats:**
  - The runner records proposals after the pass's redactions were merged in. For treatment and tiny runs, the replayed proposal therefore already carries the pass's findings, and replaying the pass again is idempotent.
  - Under `hold`, a part the planner's own findings already hold is never sent to the pass. The tiny runs' hold replays made no pass call for that reason, which is also how production behaves.

**Results.** fix-a/b replay the same proposals as control-a/b and score identically to them, so they're omitted.

| Run (planner · pass) | 512aaec0a6 markers to a work org: redact → hold | 01b0bda06a: redact → hold | Parts held for personal-only talk (all cases) | Published characters lost vs control |
|---|---|---|---|---|
| control-a (#35 planner · none) | 1 → 1 | 0 → 0 | 1 (01b0bda06a, already personal in control) | 0 on every case |
| control-b (#35 planner · none) | 4 → 4 | 1 → 1 | 0 | 0 on every case |
| treatment-a (#35 planner · pass) | 0 → 0 | 0 → 0 | 2 (512aaec0a6, 01b0bda06a) | 512aaec0a6 100% (142,458 → 0); non-targets ≤ 0.04% (the pass's own redactions) |
| treatment-b (#35 planner · pass) | 3 → **0** | 0 → 0 | 2 (512aaec0a6, 01b0bda06a) | 512aaec0a6 100% (149,548 → 0); 01b0bda06a 100% (69,090 → 0); 95a4acd0e0 0.7% (pass redaction); others 0 |
| sens-tiny (#35 planner · pass, targets only) | 2 → **0** | 0 → 0 | 2 | both targets 100% |
| personal-tiny (always-personal planner · pass, targets only) | 1 → **0** | 0 → 0 | 2 | both targets 100% (vs control-b) |

**Reading.**
- **With the pass, hold on detect brought markers reaching a work org to 0 in every run.** The three spans the pass missed in treatment-b, the two in sens-tiny and the one in personal-tiny no longer publish, because each of those parts had at least one detected span and the whole part was held.
- **Without the pass, hold on detect changes nothing.** In control-b the #35 planner proposed no personal-only redaction in either target, so nothing was detected and the 4 + 1 markers still publish. Hold can only act on detection, which is the pass's job.
- **The cost is whole sessions of real work.** Each target is one part, so a hold keeps all of it personal: 512aaec0a6's ~142–150k characters of template work and 01b0bda06a's ~69k of `warehouse` and json-rules work wait for review. Hold is only as fine-grained as the planner's split. A planner that cut the opener into its own part would hold only that.
- **No non-target case was held in any run.** Routing of the other 9 cases is unchanged from each run's control.
- **This is post-hoc** (designed after seeing the runs, on the same two sessions). Nothing here estimates how often the pass detects nothing in a part that holds such talk. In these runs it found something in every target part, in 4 of 4 runs.
