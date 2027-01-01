import { useLayoutEffect, useState, useSyncExternalStore } from 'react';
const key = 'fh:hide-money:v1';
function initial() {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return true;
  }
}
export function maskMoney(value: string) {
  return value.replace(
    /[+−-]?[0-9][0-9 .,'’\u00a0\u202f]*(?:тыс\.?|млн|млрд)?\s*(?:₽|руб\.?|RUB)/gi,
    '••••',
  );
}
const attrs = ['title', 'aria-label', 'aria-valuetext', 'placeholder', 'alt'];
export function protectAmounts(root: HTMLElement) {
  const originals = new WeakMap<Node, Map<string, [string, string]>>();
  function update(node: Node, attr: string, restore: boolean) {
    const value = attr ? (node as Element).getAttribute(attr) : node.nodeValue;
    if (value == null) return;
    const saved = originals.get(node) ?? new Map();
    const pair = saved.get(attr);
    const next = restore ? (pair && pair[1] === value ? pair[0] : value) : maskMoney(value);
    if (next === value) return;
    if (!restore) {
      saved.set(attr, [value, next]);
      originals.set(node, saved);
    }
    if (attr) (node as Element).setAttribute(attr, next);
    else node.nodeValue = next;
  }
  function inspect(node: Node, restore = false) {
    if (node.nodeType === Node.TEXT_NODE) {
      update(node, '', restore);
      return;
    }
    if (!(node instanceof Element) || node.matches('script,style,textarea')) return;
    for (const attr of attrs) update(node, attr, restore);
    for (const child of Array.from(node.childNodes)) inspect(child, restore);
  }
  root.dataset.privateMoney = 'true';
  const preventHiddenWrite = (event: Event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const form = target.closest('form');
    if (!form?.querySelector('input[inputmode=decimal],input[type=number],input[name=amount]'))
      return;
    if (
      event.type === 'click' &&
      !target.closest('button:not([type]),button[type=submit],input[type=submit]')
    )
      return;
    event.preventDefault();
    event.stopImmediatePropagation();
    window.alert('Для редактирования сначала покажите суммы.');
  };
  root.addEventListener('submit', preventHiddenWrite, true);
  root.addEventListener('click', preventHiddenWrite, true);
  inspect(root);
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'childList') r.addedNodes.forEach((n) => inspect(n));
      else update(r.target, r.attributeName ?? '', false);
    }
  });
  observer.observe(root, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: attrs,
  });
  return () => {
    observer.disconnect();
    root.removeEventListener('submit', preventHiddenWrite, true);
    root.removeEventListener('click', preventHiddenWrite, true);
    inspect(root, true);
    delete root.dataset.privateMoney;
  };
}
function subscribePrivacy(notify: () => void) {
  window.addEventListener('fh-privacy-change', notify);
  return () => window.removeEventListener('fh-privacy-change', notify);
}

// Reports contain names, notes and accessible descriptions that maskMoney cannot redact.
export function useMoneyHidden() {
  return useSyncExternalStore(
    subscribePrivacy,
    () => document.body.dataset.privateMoney === 'true',
  );
}

export function Privacy() {
  const [hidden, setHidden] = useState(initial);
  useLayoutEffect(() => {
    function privacy(event: MessageEvent) {
      if (
        event.data?.type === 'fh-push-privacy' &&
        event.source === navigator.serviceWorker?.controller
      )
        event.ports[0]?.postMessage(!hidden && !initial());
    }
    navigator.serviceWorker?.addEventListener('message', privacy);
    return () => navigator.serviceWorker?.removeEventListener('message', privacy);
  }, [hidden]);
  useLayoutEffect(() => {
    const cleanup = hidden ? protectAmounts(document.body) : undefined;
    window.dispatchEvent(new Event('fh-privacy-change'));
    return cleanup;
  }, [hidden]);
  useLayoutEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === key || event.key === null) setHidden(initial());
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  const label = hidden ? 'Показать суммы' : 'Скрыть суммы';
  return (
    <button
      type="button"
      className="tool-icon"
      aria-label={label}
      title={label}
      aria-pressed={hidden}
      onClick={() => {
        try {
          localStorage.setItem(key, hidden ? '0' : '1');
        } catch {
          /* Keep the current tab usable. */
        }
        setHidden(!hidden);
      }}
    >
      <svg aria-hidden="true" viewBox="0 0 24 24">
        <path d="M2 12Q12 -3 22 12Q12 27 2 12Z" />
        <circle cx="12" cy="12" r="3" />
        {hidden && <path d="M3 3L21 21" />}
      </svg>
    </button>
  );
}
export function exportBlocked() {
  if (document.body.dataset.privateMoney !== 'true') return false;
  window.alert('Для выгрузки сначала покажите суммы. Файл содержит полные данные.');
  return true;
}
