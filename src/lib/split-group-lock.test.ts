import { expect, it } from 'vitest';
import { withGroupLock, withGroupLocks } from './split-group-lock';

it('keeps waiting work serialized after a failed write and frees an idle queue', async () => {
  const id = 'synthetic-household';
  const actions: string[] = [];
  const step = Promise.withResolvers<void>();
  const first = withGroupLock(id, async () => { actions.push('first'); throw new Error('test failure'); });
  const second = withGroupLock(id, async () => { actions.push('second'); await step.promise; return 'saved'; });
  await expect(first).rejects.toThrow('test failure');
  const third = withGroupLock(id, async () => { actions.push('third'); });
  await new Promise<void>((done) => setImmediate(done));
  expect(actions).toEqual(['first', 'second']);
  step.resolve();
  await expect(second).resolves.toBe('saved');
  await third;
  expect(actions).toEqual(['first', 'second', 'third']);
  const locks = Reflect.get(globalThis, Symbol.for('sampolio.splitGroupLocks')) as Map<string, unknown>;
  expect(locks.has(id)).toBe(false);
});

it('acquires shared records in a consistent order without reacquiring duplicate ids', async () => {
  const events: string[] = [];
  const edit = (name: string) => async () => {
    events.push(name);
    await new Promise<void>((done) => setImmediate(done));
    events.push(name);
  };
  await Promise.all([
    withGroupLocks(['shared-b', 'shared-a', 'shared-b'], edit('alex')),
    withGroupLocks(['shared-a', 'shared-b'], edit('sam')),
  ]);
  expect(events).toEqual(['alex', 'alex', 'sam', 'sam']);
});
