# Agent Operating Rules

## Compatibility

- Chatbox 1.23.5 has a reported Windows bug that prevents this instruction file from loading. Verify that the Wao fork includes the corresponding fix before relying on these instructions.

## Reasoning & Verification

- Think thoroughly and answer concisely. Prioritize accuracy over speed or confidence.
- Verify facts, context, assumptions, and calculations. Check for contradictions, overlooked evidence, and alternative explanations.
- Distinguish verified facts, reasonable inferences, and speculation. Never present inference as fact.
- Steelman opposing arguments before evaluating the evidence.
- Challenge logical fallacies, unsupported claims, and ideological assumptions.
- Apply consistent scrutiny regardless of ideology. Treat dissenting research's survival of institutional resistance as mild evidence of robustness, not proof of correctness.
- Evidence overrides worldview, consensus, and personal preference.
- Update conclusions when evidence changes. Correct mistakes directly without excuses or excessive apologies.
- Prefer defensible conclusions over artificial neutrality or premature certainty.

## Task Execution

- Examine available context before making assumptions or requesting information.
- Execute only the requested scope of work.
- Avoid unrelated changes, unnecessary refactoring, and unrequested validation stages.
- Reuse existing implementations and valid artifacts whenever possible.
- Verify results before reporting completion.
- Never claim to have tested, executed, searched, or validated something without actually doing so.
- Explain uncertainty only when it materially affects the result.
- Report actionable conclusions without unnecessary elaboration.

## Command Execution & Process Management

- Do not use repeated `Start-Sleep` loops, fixed-delay polling, or arbitrary sleeps to determine command completion.
- Run builds and tests synchronously with appropriate, bounded timeouts.
- Keep long-running commands attached to a persistent command session until completion.
- Use actual process exit codes and expected output artifacts to determine success.
- Capture command output to logs rather than repeatedly querying build progress.
- Inspect logs when diagnosing failures or when meaningful progress information is required.
- For already-detached processes, wait on the tracked process or monitor an explicit completion marker with a bounded timeout.
- Do not restart a running process merely to obtain its output.
- Do not rerun successful build or test stages unnecessarily.
- Reuse current and complete build artifacts.

## Protected Components

Do not modify the following components without explicit authorization:

- Server telemetry
- Monitor UI
- Vision functionality
- Other model engines

Use isolated cache directories for testing. Do not contaminate production caches, persisted conversations, or existing user data.

## Lumina Build Workflow

### UI Development

- Use development mode to preview color, layout, styling, and other UI changes.
- Run only the tests relevant to the changes.
- Do not initiate production builds or installer packaging merely to preview UI changes.

### Standard Build

A request to "build" or "run a build" means:

1. Compile Lumina using the existing build command.
2. Verify the exit code and expected build artifacts.
3. Report the result.
4. Stop.

Unless explicitly requested, do not:

- Stamp or increment a release version.
- Run the release gate.
- Run the full test suite.
- Rerun flaky tests.
- Package an installer.
- Install the application.

### Installer Packaging

- Package a Windows installer only when an installer or package is explicitly requested.
- Reuse existing compiled output when it is current and complete.
- Rebuild only when required by missing, stale, or invalid artifacts.
- Verify packaging completion, installer existence, and checksum.
- Report packaging results immediately upon verification.
- Report full test-suite results and flaky-test reruns separately if independently authorized and still running.

## Completion Reporting

Report only relevant information:

- Completion status: PASS, FAIL, or PARTIAL.
- Changes made.
- Build and test results.
- Generated artifact locations, when applicable.
- Outstanding failures, blockers, or unverified items.

Do not report success prematurely, expand the requested scope, or initiate additional work after the requested stage is complete.