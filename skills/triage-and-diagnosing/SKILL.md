---
name: triage-and-diagnosing
description: Troubleshoot unexpected behavior, diagnose where it first appears, and test whether a diagnostic method transfers. Use for general debugging and authorized behavioral reverse engineering.
---

## Core

Work within the requested scope. If asked only to synthesize, stop with what the available evidence supports and what remains unknown. Treat permission to inspect, to run tests or replays, and to modify the system as separate where appropriate; don't assume one grants the others.

## Process A (diagnose and verify one case)

1. **Pin the exact symptom.** Specify what was observed, what was expected instead, and where and under what conditions to check. Keep that observation point fixed in comparisons. Resolving a similar symptom nearby does not resolve the reported one.
2. **Preserve the known baseline.** Keep the original unchanged. Identify the exact artifacts, resolved configuration, code revision, and runtime used in each comparison. A matching name or setting does not establish an exact replay if the relevant state differs or is missing.
3. **Follow boundaries in order.** Compare equivalent observations from raw or upstream inputs through intermediate stages to the final output. When a later stage may fail or discard evidence, save and verify the needed capture before proceeding so it survives either outcome. Distinguish raw, derived, and fallback results. Report the first stage where the symptom is observed and any gaps; that stage is not necessarily the cause. A plausible-looking output or an aggregate pass can still hide the exact failure.
4. **Isolate one factor.** Pair a baseline that reproduces the symptom with a comparison that changes only the factor being tested while holding relevant boundary inputs and state fixed. Use a faster proxy only if it reproduces the exact symptom at the same observation point. Otherwise, its results are not evidence about this case.
5. **Verify locally, if a change is warranted and authorized.** Make the smallest reversible intervention away from the preserved baseline. Recheck the original observation and nearby cases under comparable conditions; verify that the expected behavior was restored, not merely that the symptom was hidden. Diagnosis alone is a valid outcome. State what the evidence establishes and what is still unverified. If a trick helped, name the clue that made it work and when that clue would mislead.

## Process B (test whether the method transfers)

1. **Transfer the method, not the case-specific patch or snapshot.** Try the observation, check, or intervention independently on representative cases, each with its own baseline and expected behavior. Verify at intended fidelity before promoting anything learned from a proxy.
2. **Separate outcomes and limit the claim.** State which cases were evaluated and distinguish passes without manual review, cases that needed review, failures, and unknowns as applicable. When known, report the number of cases that needed manual review out of the total evaluated. A local success is not grounds for promotion: require representative evidence without regressions across the proposed scope. Don't trade overall consistency for one case; keep the method local or narrow its scope when the evidence warrants it.
