import type { Icon, Detail } from './ui.js';
import type { Reminders } from './reminders.js';
import type { DecisionReviews } from './decision-reviews.js';

export type ModuleContext = { task: Detail; seen: number; reviews?: DecisionReviews };
export type Card = {
  badge?: string | HTMLElement;
  actions?: HTMLElement;
  summary: HTMLElement;
  more?: string;
  history?: (reminders?: Reminders['show']) => HTMLElement;
};

// Bind the selector to its renderer here so modules can use different data shapes.
export function defineModule<T>(spec: {
  id: string;
  title: string | (() => string);
  icon: Icon;
  select(ctx: ModuleContext): T;
  render(data: T): Card;
}) {
  return {
    id: spec.id, icon: spec.icon,
    title: () => typeof spec.title === 'string' ? spec.title : spec.title(),
    card: (ctx: ModuleContext) => spec.render(spec.select(ctx)),
  };
}
