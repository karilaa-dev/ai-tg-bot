import { useEffect, useState, type ComponentType } from "react";

/**
 * A route loaded on demand. Loading is tracked in state rather than with
 * Suspense, so the route appears as soon as its code arrives. A failed
 * download can be requested again without reloading the page.
 */
export function routeChunk<P extends object>(load: () => Promise<ComponentType<P>>) {
  let loaded: ComponentType<P> | undefined;
  let pending: Promise<ComponentType<P>> | undefined;
  const fetch = () => pending ??= load().then(component => (loaded = component), error => { pending = undefined; throw error; });
  return {
    loaded: () => loaded,
    fetch,
    preload: () => { void fetch().catch(() => { /* Rendering reports the failure and offers a retry. */ }); },
  };
}

type RouteState<P> = { kind: "loading" } | { kind: "failed" } | { kind: "ready"; component: ComponentType<P> };

export function useRoute<P extends object>(route: ReturnType<typeof routeChunk<P>>): [RouteState<P>, () => void] {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<RouteState<P>>(() => {
    const component = route.loaded();
    return component ? { kind: "ready", component } : { kind: "loading" };
  });
  useEffect(() => {
    // The download may have finished between the first render and this effect.
    const component = route.loaded();
    if (component) { setState(current => current.kind === "ready" ? current : { kind: "ready", component }); return; }
    let live = true;
    setState({ kind: "loading" });
    route.fetch().then(component => { if (live) setState({ kind: "ready", component }); }, () => { if (live) setState({ kind: "failed" }); });
    return () => { live = false; };
  }, [route, attempt]);
  return [state, () => setAttempt(value => value + 1)];
}
