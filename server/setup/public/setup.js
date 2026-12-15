// rhwp-collab 설정 화면 (12단계 T2). 일회용 열쇠는 주소 조각(#key=)으로 받아 이 탭에만 두고 주소에서 지운다.
// 서버가 준 값은 textContent·속성으로만 넣는다(innerHTML 을 쓰지 않는다).
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const KEY_STORE = 'rhwp-collab-setup-key';
  const MODE_NAMES = { local: '나만 쓰기', lan: '내부 연결 (학교·회사 안)', quick: '외부 연결', domain: '내 도메인' };
  const BUSY = ['starting', 'downloading', 'tunnel'];

  let key = null;
  {
    const hash = new URLSearchParams(location.hash.slice(1));
    try {
      if (hash.get('key')) sessionStorage.setItem(KEY_STORE, hash.get('key'));
      key = sessionStorage.getItem(KEY_STORE);
    } catch {
      key = hash.get('key');
    }
    if (location.hash) history.replaceState(null, '', location.pathname);
  }

  const el = (tag, props = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    for (const c of children) node.append(c);
    return node;
  };

  function showNoKey() {
    $('no-key').hidden = false;
    for (const b of document.querySelectorAll('button, input')) b.disabled = true;
  }

  async function api(path, body) {
    const init = { method: body === undefined ? 'GET' : 'POST', cache: 'no-store', headers: { 'x-setup-key': key ?? '' } };
    if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
    let res;
    try {
      res = await fetch(path, init);
    } catch {
      $('offline').hidden = false;
      throw new Error('offline');
    }
    $('offline').hidden = true;
    if (res.status === 401) { showNoKey(); throw new Error('key'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || `오류(${res.status})`);
    return data;
  }

  async function copy(text, button) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const area = el('textarea', { readonly: '' });
      area.value = text;
      document.body.append(area);
      area.select();
      try { document.execCommand('copy'); } catch { /* 고를 수만 있게 */ }
      area.remove();
    }
    const before = button.textContent;
    button.textContent = '복사했습니다';
    setTimeout(() => { button.textContent = before; }, 1500);
  }

  // ── 상태 ──
  const TITLES = {
    idle: '아직 시작하지 않았습니다',
    starting: '시작하는 중입니다',
    downloading: '터널 프로그램을 받는 중입니다',
    tunnel: '터널을 연결하는 중입니다',
    running: '열려 있습니다',
    failed: '시작하지 못했습니다',
    stopped: '멈춰 있습니다',
  };

  function renderStatus(s) {
    const modeName = s.mode ? `${MODE_NAMES[s.mode]} — ` : '';
    $('status-title').textContent = `${modeName}${TITLES[s.phase] ?? s.phase}`;
    $('status-message').textContent = s.phase === 'running' ? '' : (s.message || '');
    $('status-dot').className = `dot ${s.phase === 'running' ? 'ok' : s.phase === 'failed' ? 'err' : BUSY.includes(s.phase) ? 'busy' : ''}`;
    const p = $('progress');
    if (s.phase === 'downloading' && s.progress) {
      p.hidden = false;
      if (s.progress.total) { p.max = s.progress.total; p.value = s.progress.received; } else p.removeAttribute('value');
      const mb = (n) => (n / 1048576).toFixed(1);
      $('status-message').textContent = `${s.message} (${mb(s.progress.received)}${s.progress.total ? ` / ${mb(s.progress.total)}` : ''}MB)`;
    } else p.hidden = true;
    $('restart').hidden = !s.config || BUSY.includes(s.phase);
    $('stop').hidden = !['running', 'failed', ...BUSY].includes(s.phase);
    $('data-dir').textContent = s.dataDir || '';
    $('log').textContent = (s.log || []).join('\n');
  }

  function urlRow(label, url, { open = true, hint = null } = {}) {
    const copyBtn = el('button', { type: 'button', class: 'secondary small', text: '복사' });
    copyBtn.addEventListener('click', () => copy(url, copyBtn));
    return el('div', {},
      el('b', { text: label }),
      el('div', { class: 'url' },
        el('code', { text: url }),
        copyBtn,
        ...(open ? [el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', text: '열기' })] : [])),
      ...(hint ? [el('p', { class: 'hint', text: hint })] : []));
  }

  function adminRow(upload, local, expiresAt) {
    const copyBtn = el('button', { type: 'button', class: 'secondary small', text: local ? '링크 복사' : '관리자 링크 복사' });
    copyBtn.addEventListener('click', () => copy(upload, copyBtn));
    const until = expiresAt ? new Date(expiresAt).toLocaleString('ko-KR', { dateStyle: 'short', timeStyle: 'short' }) : null;
    return el('div', {},
      el('b', { text: '방 만들기' }),
      el('div', { class: 'url' },
        el('a', { href: upload, target: '_blank', rel: 'noopener noreferrer', text: '방 만들기 페이지 열기' }),
        copyBtn),
      el('p', { class: 'hint', text: local
        ? '한글 파일을 올려 방을 만들면 편집 링크가 나옵니다.'
        : `한글 파일을 올려 방을 만들면 편집·보기 등 권한별 링크가 나옵니다. 그 링크를 함께 편집할 사람에게 주세요. 관리자 링크는 방을 만들 수 있으므로 다른 사람에게 주지 마세요${until ? `(${until}까지 쓸 수 있고, 이 화면을 열어 두면 새로 만듭니다)` : ''}.` }));
  }

  const list = (...items) => el('ul', {}, ...items.map((t) => el('li', { text: t })));

  function notesFor(s) {
    const port = s.config?.port ?? 8787;
    switch (s.mode) {
      case 'local': return [
        el('p', { class: 'hint', text: '이 PC 에서만 열립니다. 이 방식에서는 방을 메모리에만 두므로, 프로그램을 닫으면 방이 사라집니다. 편집한 문서는 편집기에서 파일로 저장해 두세요.' }),
      ];
      case 'lan': return [
        el('h3', { text: '처음 들어올 때 보이는 경고 넘기기' }),
        el('p', { class: 'hint', text: '이 PC 가 스스로 만든 인증서를 쓰기 때문에 브라우저가 경고를 띄웁니다. 이 주소가 맞으면 넘어가도 됩니다. 기기마다 한 번씩 넘깁니다.' }),
        list(
          '크롬·엣지: "연결이 비공개로 설정되어 있지 않습니다" 화면에서 [고급] → "(주소)(으)로 이동(안전하지 않음)"을 누릅니다.',
          '사파리(맥·아이폰·아이패드): "이 연결은 비공개 연결이 아닙니다" 화면에서 [세부사항 보기] → "이 웹 사이트 방문"을 누르고, 한 번 더 [웹 사이트 방문]을 누릅니다.',
          '파이어폭스: [고급...] → [위험을 감수하고 계속]을 누릅니다.',
        ),
        ...(s.certCreated ? [el('p', { class: 'hint', text: '인증서를 방금 새로 만들었습니다(처음이거나 이 PC 의 주소가 바뀜). 전에 경고를 넘긴 기기도 한 번 더 넘겨야 합니다.' })] : []),
        el('h3', { text: '다른 기기에서 열리지 않으면' }),
        list(
          '그 기기가 이 PC 와 같은 와이파이(같은 망)에 있는지 확인하세요. 손님용 와이파이는 기기끼리 막혀 있기도 합니다.',
          'Windows 에서 처음 시작할 때 방화벽 창이 뜨면 [액세스 허용]을 눌러야 합니다. 맥은 "들어오는 연결을 허용"을 고릅니다.',
          `주소가 여럿이면 그 기기와 같은 망의 주소를 쓰세요. 포트는 ${port} 입니다.`,
        ),
      ];
      case 'quick': return [
        el('h3', { text: '알아 둘 것' }),
        list(
          '새 주소가 인터넷에 알려지기까지 몇 분 걸릴 수 있습니다. 바로 열리지 않으면 잠시 뒤 다시 여세요.',
          '이 주소는 프로그램을 다시 켜거나 다시 시작할 때마다 바뀝니다. 바뀌면 전에 나눠 준 링크가 열리지 않으므로, 방 만들기 페이지에서 링크를 다시 만들어 주세요.',
          '오래 쓸 주소가 필요하면 "내 도메인"을 고르세요.',
          'Cloudflare 의 빠른 터널은 시험용으로 제공되어 가끔 느리거나 끊길 수 있습니다.',
        ),
      ];
      case 'domain': return [
        el('p', { class: 'hint', text: `Cloudflare 터널의 Published application(Public Hostname)이 http://127.0.0.1:${port} 를 가리켜야 합니다. 주소가 열리지 않으면 그 설정을 확인하세요.` }),
      ];
      default: return [];
    }
  }

  let lastShown = '';
  function renderResult(s) {
    const shown = JSON.stringify([s.phase, s.mode, s.addresses, s.certCreated, s.adminExpiresAt]);
    if (shown === lastShown) return;
    lastShown = shown;
    const box = $('addresses');
    box.replaceChildren();
    $('notes').replaceChildren();
    $('result').hidden = s.phase !== 'running' || !s.addresses?.length;
    if ($('result').hidden) return;
    const local = s.mode === 'local';
    const entry = (a) => el('div', { class: 'addr' },
      urlRow(local ? '편집기 주소' : '들어갈 주소', a.url, { hint: local ? '이 PC 의 브라우저에서 여세요.' : null }),
      adminRow(a.upload, local, s.adminExpiresAt));
    const [first, ...rest] = s.addresses;
    box.append(entry(first));
    // 내부 연결: 이 PC 에 망이 여럿이면(가상 머신·VPN 등) 주소가 더 있다 — 첫 주소가 다른 기기가 들어올 가능성이 가장 큰 것
    if (rest.length) {
      box.append(el('details', {},
        el('summary', { text: `다른 주소 ${rest.length}개` }),
        el('p', { class: 'hint', text: '이 PC 에 망이 여럿이라 주소가 더 있습니다. 위 주소로 들어오지 못하는 기기는 그 기기와 같은 망의 주소를 쓰세요.' }),
        ...rest.map(entry)));
    }
    if (s.staticMissing) box.append(el('p', { class: 'hint', text: '편집기 파일(target/studio)이 없어 편집기 주소는 열리지 않습니다. 꾸러미를 다시 받으세요.' }));
    $('notes').append(el('div', { class: 'notes' }, ...notesFor(s)));
  }

  // ── 고르기 ──
  let formFilled = false;
  function fillForm(s) {
    const c = s.config;
    if (!formFilled) {
      formFilled = true;
      if (c?.mode) document.querySelector(`input[name=mode][value=${c.mode}]`).checked = true;
      if (c?.port) $('port').value = c.port;
      if (c?.domain) $('domain').value = c.domain;
      syncDomainBox();
    }
    $('token').placeholder = s.hasTunnelToken
      ? '저장된 토큰을 씁니다 — 바꿀 때만 넣으세요'
      : 'eyJ 로 시작하는 글자 — 설치 명령을 통째로 붙여 넣어도 됩니다';
    $('origin-hint').textContent = `http://127.0.0.1:${$('port').value || c?.port || 8787}`;
  }
  function syncDomainBox() {
    $('domain-box').hidden = document.querySelector('input[name=mode]:checked')?.value !== 'domain';
  }
  for (const r of document.querySelectorAll('input[name=mode]')) r.addEventListener('change', syncDomainBox);
  $('port').addEventListener('input', () => { $('origin-hint').textContent = `http://127.0.0.1:${$('port').value || 8787}`; });

  $('form').addEventListener('submit', async (event) => {
    event.preventDefault();
    $('form-error').textContent = '';
    const mode = document.querySelector('input[name=mode]:checked')?.value;
    if (!mode) { $('form-error').textContent = '방식을 고르세요'; return; }
    const body = { mode };
    if ($('port').value) body.port = Number($('port').value);
    if (mode === 'domain') {
      body.domain = $('domain').value.trim();
      if ($('token').value.trim()) body.token = $('token').value;
    }
    $('apply').disabled = true;
    try {
      const s = await api('/setup/api/apply', body);
      $('token').value = '';
      update(s);
    } catch (error) {
      if (error.message !== 'key' && error.message !== 'offline') $('form-error').textContent = error.message;
    } finally {
      $('apply').disabled = false;
    }
  });
  $('restart').addEventListener('click', async () => {
    try { update(await api('/setup/api/restart', {})); } catch (error) { $('form-error').textContent = error.message; }
  });
  $('stop').addEventListener('click', async () => {
    try { update(await api('/setup/api/stop', {})); } catch (error) { $('form-error').textContent = error.message; }
  });

  let current = null;
  function update(s) {
    current = s;
    fillForm(s);
    renderStatus(s);
    renderResult(s);
  }

  async function poll() {
    try { update(await api('/setup/api/state')); } catch (error) { if (error.message === 'key') return; }
    setTimeout(poll, current && BUSY.includes(current.phase) ? 1000 : 3000);
  }

  if (!key) showNoKey();
  else poll();
})();
