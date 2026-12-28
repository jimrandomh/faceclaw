const MINUTE_MS = 60_000;

/** Run `callback` each time the clock's minute changes. Returns a function that ends it. */
export function onEachMinute(callback: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    timer = setTimeout(() => {
      schedule();
      callback();
    }, MINUTE_MS - (Date.now() % MINUTE_MS));
  };
  schedule();
  return () => clearTimeout(timer);
}
