/**
 * @lostgradient/backchannel/worker-testing
 *
 * Enrollment and dispatch conformance for a Worker host. A consumer implements
 * {@link WorkerConformanceSubject} over its own host and control plane and runs every scenario
 * against it. The entry imports no test runner, engine, database or Node or Bun API.
 */

import {
  bounded,
  check,
  checkRedacted,
  ConformanceFailure,
  createWorld,
  withoutMarkers,
  type WorkerConformanceEnvironment,
  type WorkerConformanceSubject,
} from './worker-testing-harness.ts';
import { scenarioDefinitions, type WorkerConformanceScenario } from './worker-testing-scenarios.ts';
import { createSession } from './worker-testing-session.ts';

export type {
  WorkerConformanceCaller,
  WorkerConformanceEnvironment,
  WorkerConformanceInstallation,
  WorkerConformancePairingResult,
  WorkerConformancePublicRecord,
  WorkerConformanceSubject,
} from './worker-testing-harness.ts';
export type { WorkerConformanceScenario } from './worker-testing-scenarios.ts';
export { workerConformanceVectors } from './worker-testing-vectors.ts';

/** Every scenario's name and expectations. */
export const workerConformanceScenarios: readonly WorkerConformanceScenario[] =
  scenarioDefinitions.map(({ run: _run, ...scenario }) => scenario);

/** How one scenario ended. */
export type WorkerConformanceResult =
  | Readonly<{
      /** The scenario's name. */
      scenario: string;
      /** Every check held and the effect count matched. */
      passed: true;
    }>
  | Readonly<{
      /** The scenario's name. */
      scenario: string;
      /** A check did not hold, or a call failed or never settled. */
      passed: false;
      /** The stable name of the check that did not hold. */
      step: string;
      /** What was seen instead. It never holds a planted secret. */
      detail: string;
    }>;

/** Which scenarios run and who bounds them. */
export type WorkerConformanceOptions = Readonly<{
  /** Names to run, in this order. Omitted means every scenario in listed order. */
  scenarios?: readonly string[];
  /**
   * The consumer's limit. The kit keeps no deadline, so a call that never settles is reported only
   * once this aborts. Without it, the consumer's test runner is the only limit.
   */
  signal?: AbortSignal;
}>;

/** Makes a fresh subject for one scenario. */
export type WorkerConformanceSubjectFactory = (
  environment: WorkerConformanceEnvironment,
) => WorkerConformanceSubject | Promise<WorkerConformanceSubject>;

async function runScenario(
  create: WorkerConformanceSubjectFactory,
  definition: (typeof scenarioDefinitions)[number],
  signal: AbortSignal | undefined,
): Promise<WorkerConformanceResult> {
  const { name: scenario, effectCount } = definition;
  const world = createWorld();
  // Kept apart from the awaited result, so a subject that arrives after an abort is still disposed.
  let creation: Promise<WorkerConformanceSubject> | undefined;
  let disposal: Promise<void> | undefined;
  // Once per subject, and a `dispose` that throws or returns no promise becomes this promise.
  const disposeOnce = (made: WorkerConformanceSubject): Promise<void> =>
    (disposal ??= (async () => made.dispose())());
  const startCreation = () => (creation = (async () => create(world.environment))());
  // Counted again after each later call, which can start work that was refused.
  const countEffects = (step: string) => {
    const starts = world.starts();
    check(step, starts === effectCount, starts);
    check('started-work-matches-dispatch', world.startedOnlyDispatched());
  };
  try {
    const made = await bounded('subject-created', startCreation, signal);
    await definition.run(createSession(made, world, signal));
    countEffects('effect-count');
    const record = await bounded('public-record-read', () => made.publicRecord(), signal);
    checkRedacted('proof-redacted', record);
    countEffects('effect-count-after-record');
    await bounded('subject-disposed', () => disposeOnce(made), signal);
    countEffects('effect-count-after-disposal');
    return { scenario, passed: true };
  } catch (error) {
    world.releaseAll();
    // The scenario has already failed, so this is not awaited and its failure is not reported.
    void creation?.then(disposeOnce).catch(() => undefined);
    if (error instanceof ConformanceFailure) {
      return { scenario, passed: false, step: error.step, detail: error.detail };
    }
    const detail = withoutMarkers(String(error));
    return { scenario, passed: false, step: 'subject-threw', detail };
  }
}

/**
 * Runs scenarios one after another, each against its own subject, clock and engine, and reports
 * every outcome. It never throws for a failing subject, so any test runner can assert on the result.
 */
export async function runWorkerConformance(
  create: WorkerConformanceSubjectFactory,
  options: WorkerConformanceOptions = {},
): Promise<WorkerConformanceResult[]> {
  const names = options.scenarios ?? workerConformanceScenarios.map(({ name }) => name);
  const selected = names.map((name) => {
    const definition = scenarioDefinitions.find((entry) => entry.name === name);
    if (!definition) throw new Error(`Unknown Worker conformance scenario: ${name}`);
    return definition;
  });
  const { signal } = options;
  const results: WorkerConformanceResult[] = [];
  for (const definition of selected) {
    results.push(await runScenario(create, definition, signal));
  }
  return results;
}
