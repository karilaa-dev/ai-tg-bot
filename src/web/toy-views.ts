// The launcher, history and sign-in return paths must recognize the same toy URLs.
export const toyViews = ["kashka", "minecraft"] as const;
export type ToyView = typeof toyViews[number];
export function isToyView(view: string | null): view is ToyView {
  return toyViews.some(toy => toy === view);
}
