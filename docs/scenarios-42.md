# Issue #42 - read-only scenario foundation

Owner accepted the supplied preliminary desktop/mobile light/dark mockup and the task-specific STANDARD design fallback in ChatGPT on 2026-12-01. No claim of ALL_THREE native design engine execution.

Scenarios are memory-only, using the existing revision-consistent #36 source, #37 goal planner and #39 daily loan calculation. No commands, database migration, persistence, synchronization or backup format change. A daily loan model is explicitly entered as a hypothetical forward basis; both compared forecasts use that same basis and must not be presented as the existing bank schedule or bank-verified parity. Existing overdue installments or linked advance payments prevent that substitution. Ordinary reserve-backed obligations are not independently editable because their release schedules must stay consistent; independent additional earmarks are modeled as planned allocations, not cash expenses.

This commit is a domain foundation, not a completed release. UI integration, browser regression, exact-HEAD CI, review, production smoke and owner acceptance remain required before Issue #42 closure.
