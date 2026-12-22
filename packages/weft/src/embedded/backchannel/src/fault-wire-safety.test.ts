import { expect, spyOn, test } from 'bun:test';

import { wireSafeFault } from './fault-wire-safety.ts';

test('the masked non-finite fault is logged as a readable sentence', () => {
  const logged = spyOn(console, 'error').mockImplementation(() => {});
  try {
    wireSafeFault({
      code: 'StaleRevision',
      message: 'stale',
      data: { currentRevision: Number.NaN, expectedRevision: 1 },
    });
    expect(logged).toHaveBeenCalledWith(
      "The StaleRevision fault's data.currentRevision is not a finite number (NaN); answering with an internal error instead.",
    );
  } finally {
    logged.mockRestore();
  }
});
