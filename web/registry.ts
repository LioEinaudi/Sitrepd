import { problems } from './problems.js';
import { requests } from './requests.js';
import { decisions } from './decisions.js';

// Default order and visibility. A reader can override these in this browser.
export const registry = [
  { ...problems, visible: true },
  { ...decisions, visible: true },
  { ...requests, visible: false },
];
