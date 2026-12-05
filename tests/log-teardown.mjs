import { LocalObserver } from '../dist/observability.js';

// Runtime close() waits at most LOG_LIMITS.closeTimeoutMs for its log writer and
// then returns; the writer may still append and rename its file afterwards. That
// bound is deliberate, so a test that deletes the project folder has to wait for
// the writers themselves: a file appearing during the removal fails it (ENOTEMPTY).
const closing = new Set();
const close = LocalObserver.prototype.close;
if (typeof close !== 'function') throw new Error('LocalObserver.close is required to await log writers in teardown');
LocalObserver.prototype.close = function () {
  const done = close.call(this);
  closing.add(done);
  done.catch(() => {}).finally(() => closing.delete(done));
  return done;
};

/** Resolves once every log writer closed so far in this test process has finished its file work. */
export async function logWritersClosed() {
  while (closing.size) await Promise.allSettled([...closing]);
}
