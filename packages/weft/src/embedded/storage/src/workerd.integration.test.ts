import { runSuiteInWorkerd } from '@lostgradient/workerd-testing';

await runSuiteInWorkerd({
  suite: new URL('./workerd.workerd-suite.ts', import.meta.url).pathname,
});
