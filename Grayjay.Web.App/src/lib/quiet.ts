import type { Resource } from "solid-js";

/**
 * Reading a Solid resource whose request failed throws, which (without an error boundary) freezes whatever was reading
 * it: an endless spinner, a half-empty page. With this the value is just undefined then; show `.error` and offer Retry.
 *   const [x, { refetch }] = quiet(createResource(...))
 */
export function quiet<T, A>([r, actions]: [Resource<T>, A]): [Resource<T>, A] {
  const read = () => (r.error ? undefined : r());
  Object.defineProperties(read, {
    loading: { get: () => r.loading },
    error: { get: () => r.error },
    state: { get: () => r.state },
    latest: { get: read },
  });
  return [read as Resource<T>, actions];
}
