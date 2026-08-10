import { describe, expect, it } from 'vitest';
import { AsyncQueue } from './async-queue.js';

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const v of iterable) out.push(v);
  return out;
}

describe('AsyncQueue', () => {
  it('delivers values pushed before iteration (buffering)', async () => {
    const q = new AsyncQueue<number>();
    q.push(1);
    q.push(2);
    q.close();
    expect(await collect(q)).toEqual([1, 2]);
  });

  it('delivers values pushed after the consumer is waiting', async () => {
    const q = new AsyncQueue<string>();
    const collected = collect(q);
    q.push('a');
    q.push('b');
    q.close();
    expect(await collected).toEqual(['a', 'b']);
  });

  it('ignores pushes after close', async () => {
    const q = new AsyncQueue<number>();
    q.push(1);
    q.close();
    q.push(2);
    expect(await collect(q)).toEqual([1]);
  });

  it('throws on the consumer side when failed', async () => {
    const q = new AsyncQueue<number>();
    const boom = new Error('boom');
    const collected = collect(q);
    q.fail(boom);
    await expect(collected).rejects.toThrow('boom');
  });

  it('drains buffered values before reporting closed', async () => {
    const q = new AsyncQueue<number>();
    q.push(10);
    const iter = q[Symbol.asyncIterator]();
    q.close();
    expect(await iter.next()).toEqual({ value: 10, done: false });
    expect(await iter.next()).toEqual({ value: undefined, done: true });
  });
});
