import type { Icon, Detail } from './ui.js';

export type ModuleContext = { task: Detail; seen: number };
export type Card = {
  badge?: string;
  actions?: HTMLElement;
  summary: HTMLElement;
  more?: string;
  history?: () => HTMLElement;
};

// Bind the selector to its renderer here so modules can use different data shapes.
export function defineModule<T>(spec: {
  id: string;
  title: string;
  icon: Icon;
  select(ctx: ModuleContext): T;
  render(data: T): Card;
}) {
  return {
    id: spec.id, title: spec.title, icon: spec.icon,
    card: (ctx: ModuleContext) => spec.render(spec.select(ctx)),
  };
}
