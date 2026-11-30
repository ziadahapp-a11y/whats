// Keeps one busy client from piling work onto a serverless instance.
//
// A dashboard that opens dozens of chats at once used to start dozens of store
// reads together; when the store was slow they all hung until Vercel killed the
// function. Now at most `max` run at once, the rest wait their turn for a short
// while, and every call has its own time limit, so the answer is a clear error
// instead of a 60 second timeout.

export class BusyError extends Error {
  constructor() {
    super("The server is busy with other requests. Try again in a few seconds.");
  }
}

export class TooSlowError extends Error {
  constructor(ms: number) {
    super(`The request took longer than ${Math.round(ms / 1000)} seconds and was stopped. Try again.`);
  }
}

export function makeLimiter(max: number, maxWaitMs: number) {
  let active = 0;
  const queue: { go: () => void; timer: ReturnType<typeof setTimeout> }[] = [];

  const release = () => {
    const next = queue.shift();
    if (next) {
      clearTimeout(next.timer);
      next.go(); // hands the slot straight to the next caller
    } else {
      active--;
    }
  };

  const acquire = () =>
    new Promise<void>((resolve, reject) => {
      if (active < max) {
        active++;
        return resolve();
      }
      const entry = {
        go: () => resolve(),
        timer: setTimeout(() => {
          const i = queue.indexOf(entry);
          if (i >= 0) queue.splice(i, 1);
          reject(new BusyError());
        }, maxWaitMs),
      };
      queue.push(entry);
    });

  return async function run<T>(task: () => Promise<T>, timeoutMs: number): Promise<T> {
    await acquire();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([task(), new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new TooSlowError(timeoutMs)), timeoutMs)))]);
    } finally {
      if (timer) clearTimeout(timer);
      release();
    }
  };
}
