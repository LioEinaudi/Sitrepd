import { t } from './i18n.js';
import { icon } from './ui.js';

const byId = (id: string) => document.getElementById(id)!;
export function pairCommand(code: string, address: Pick<Location, 'port' | 'protocol'>) {
  const port = address.port || (address.protocol === 'https:' ? '443' : '80');
  return 'sitrepd pair ' + code + (port === '4317' ? '' : ' --port ' + port);
}

function proofHeaders(proof?: string): Record<string, string> {
  return proof ? { 'X-Sitrepd-Tab': proof } : {};
}

function post(action: 'start' | 'poll' | 'logout', signal: AbortSignal, proof?: string) {
  return fetch('/api/web-auth/' + action, {
    method: 'POST', body: '{}', mode: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-Sitrepd-Web-Auth': '1', ...proofHeaders(proof) },
    signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]),
  });
}

export function setupPairing(clear: () => void, resume: () => void) {
  const card = byId('pairing');
  const challenge = byId('pair-challenge');
  const command = byId('pair-command');
  const code = byId('pair-code');
  const time = byId('pair-time');
  const refresh = document.querySelector<HTMLButtonElement>('#pair-refresh')!;
  const logout = byId('lock');

  // The cookie is shared across ports. Keep its second factor in this tab only.
  let session: string | undefined;
  let attempt: AbortController | undefined;
  let timer: number;
  let status = () => '';
  const translate = () => { byId('pair-status').textContent = status(); };
  function reset(message = () => '') {
    attempt?.abort();
    window.clearTimeout(timer);
    challenge.hidden = true;
    code.textContent = command.textContent = time.textContent = '';
    status = message;
    translate();
  }

  async function start(revoke?: string) {
    reset(() => t('正在连接…', 'Connecting…'));
    refresh.disabled = true;
    attempt = new AbortController();
    const { signal } = attempt;
    try {
      if (revoke) {
        const response = await post('logout', signal, revoke);
        if (!response.ok && response.status !== 401) throw new Error();
      }
      const response = await post('start', signal);
      if (response.status === 429) {
        reset(() => t('请求过于频繁，请稍后重试。', 'Too many requests. Try again shortly.'));
        return;
      }
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (!/^[0-9A-HJKMNP-TV-Z]{3}-[0-9A-HJKMNP-TV-Z]{3}$/.test(data.code) ||
          !/^[a-f0-9]{64}$/.test(data.tab_proof) || data.expires_in !== 120) throw new Error();
      if (signal.aborted) return;
      const deadline = Date.now() + data.expires_in * 1000;
      code.textContent = data.code;
      command.textContent = pairCommand(data.code, location);
      challenge.hidden = false;
      status = () => '';
      translate();
      refresh.disabled = false;

      async function poll() {
        if (signal.aborted) return;
        const left = Math.ceil((deadline - Date.now()) / 1000);
        if (left <= 0) return reset(() => t('配对码已过期', 'Code expired'));
        time.textContent = Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0');
        try {
          const response = await post('poll', signal, data.tab_proof);
          if (!response.ok) throw new Error();
          const result = await response.json();
          if (signal.aborted) return;
          if (result.status === 'pending') {
            timer = window.setTimeout(poll, 1000);
          } else if (result.status === 'approved' && /^[a-f0-9]{64}$/.test(result.tab_proof) &&
                     result.tab_proof !== data.tab_proof) {
            reset();
            session = result.tab_proof;
            logout.hidden = false;
            card.hidden = true;
            document.body.classList.remove('locked');
            resume();
          } else throw new Error();
        } catch {
          if (!signal.aborted) reset(() => t('配对中断，请刷新配对码。', 'Pairing interrupted. Request a new code.'));
        }
      }
      void poll();
    } catch {
      if (!signal.aborted) reset(() => t('无法连接，请重试。', 'Could not connect. Try again.'));
    } finally {
      refresh.disabled = false;
    }
  }

  function lock(signOut = false) {
    const revoke = signOut ? session : undefined;
    session = undefined;
    logout.hidden = true;
    card.hidden = false;
    document.body.classList.add('locked');
    clear();
    void start(revoke);
  }

  logout.append(icon('lock'));
  logout.onclick = () => lock(true);
  refresh.onclick = () => void start();
  const copy = byId('pair-copy');
  copy.append(icon('copy'));
  copy.onclick = async () => {
    const current = attempt;
    try {
      await navigator.clipboard.writeText(command.textContent!);
      if (current?.signal.aborted) return;
      status = () => t('已复制', 'Copied');
    } catch {
      if (current?.signal.aborted) return;
      status = () => t('请手动复制', 'Copy manually');
    }
    translate();
  };
  return { lock, translate, locked: () => !card.hidden, headers: () => proofHeaders(session) };
}
