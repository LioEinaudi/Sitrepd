export type Language = 'zh' | 'en';

// Shared formatters also run in Node. Only the browser bootstraps a preference.
let language: Language = typeof document === 'undefined' ? 'zh' : 'en';

export function t(zh: string, en: string): string {
  return language === 'zh' ? zh : en;
}

// Capture only annotated shell labels, never text supplied by an agent.
export function bindShell() {
  const translations: (() => void)[] = [];
  for (const node of document.querySelectorAll('[data-zh]')) {
    const en = node.textContent!;
    const zh = node.getAttribute('data-zh')!;
    translations.push(() => { node.textContent = t(zh, en); });
  }
  for (const node of document.querySelectorAll('[data-label-zh], [data-title-zh]')) {
    const label = node.getAttribute('data-label-zh');
    for (const attr of ['aria-label', 'title']) {
      const en = node.getAttribute(attr);
      const zh = attr === 'title' ? node.getAttribute('data-title-zh') ?? label : label;
      if (en !== null && zh !== null) translations.push(() => node.setAttribute(attr, t(zh, en)));
    }
  }
  return (next: Language) => {
    language = next;
    document.documentElement.lang = t('zh-CN', 'en');
    for (const translate of translations) translate();
  };
}
