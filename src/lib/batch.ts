/**
 * Groups calls made within waitMs of each other into one. `run` gets every input of
 * the group and returns the results in the same order.
 *
 * A call never joins a group that is already running, so it always sees data at
 * least as new as the moment it was made. If a group fails, all its calls fail.
 */
export function batch<I, O>(run: (inputs: I[]) => Promise<O[]>, waitMs: number): (input: I) => Promise<O> {
  type Call = { input: I; resolve: (output: O) => void; reject: (err: unknown) => void };
  let calls: Call[] = [];

  const flush = () => {
    const group = calls;
    calls = [];
    run(group.map((c) => c.input)).then(
      (outputs) => group.forEach((c, i) => c.resolve(outputs[i]!)),
      (err: unknown) => group.forEach((c) => c.reject(err)),
    );
  };

  return (input) =>
    new Promise((resolve, reject) => {
      if (calls.push({ input, resolve, reject }) === 1) setTimeout(flush, waitMs);
    });
}
