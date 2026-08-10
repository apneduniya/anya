/**
 * A single-consumer async queue that is also an `AsyncIterable`.
 *
 * Producers call {@link push}; a consumer iterates with `for await`. Used by the
 * adapters to turn a backend's push-style output into a pull-style event stream.
 * Backpressure is unbounded (events are buffered) — fine for agent output rates.
 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<(r: IteratorResult<T>) => void> = [];
  private closed = false;
  private failure: unknown;

  push(value: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value, done: false });
    } else {
      this.values.push(value);
    }
  }

  /** Close the queue. Pending and future iterations end after buffered values drain. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    let waiter = this.waiters.shift();
    while (waiter) {
      waiter({ value: undefined, done: true });
      waiter = this.waiters.shift();
    }
  }

  /** Close the queue with an error that rejects the consumer's iteration. */
  fail(error: unknown): void {
    if (this.closed) return;
    this.failure = error;
    this.closed = true;
    // Wake every pending waiter; the generator loop re-checks `failure` and throws.
    let waiter = this.waiters.shift();
    while (waiter) {
      waiter({ value: undefined, done: true });
      waiter = this.waiters.shift();
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    for (;;) {
      if (this.values.length > 0) {
        yield this.values.shift() as T;
        continue;
      }
      if (this.failure !== undefined) {
        throw this.failure;
      }
      if (this.closed) {
        return;
      }
      const result = await new Promise<IteratorResult<T>>((resolve) => {
        this.waiters.push(resolve);
      });
      if (this.failure !== undefined) {
        throw this.failure;
      }
      if (result.done) {
        return;
      }
      yield result.value;
    }
  }
}
