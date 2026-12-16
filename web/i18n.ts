export type Language = 'zh' | 'en';

// Shared formatters also run in Node. Only the browser bootstraps a preference.
let language: Language = 'zh';

export function t(zh: string, en: string): string {
  return language === 'zh' ? zh : en;
}

// Capture only annotated shell labels, never text supplied by an agent.
export function bindShell() {
  const translations: (() => void)[] = [];
  for (const node of document.querySelectorAll('[data-en]')) {
    const zh = node.textContent!;
    const en = node.getAttribute('data-en')!;
    translations.push(() => { node.textContent = t(zh, en); });
  }
  for (const node of document.querySelectorAll('[data-label-en]')) {
    const en = node.getAttribute('data-label-en')!;
    for (const attr of ['aria-label', 'title']) {
      const zh = node.getAttribute(attr);
      if (zh !== null) translations.push(() => node.setAttribute(attr, t(zh, en)));
    }
  }
  return (next: Language) => {
    language = next;
    document.documentElement.lang = t('zh-CN', 'en');
    for (const translate of translations) translate();
  };
}
