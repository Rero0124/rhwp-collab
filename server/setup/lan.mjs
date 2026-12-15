// 12단계 T2: 이 PC 의 내부망 주소(내부 연결 방식이 보여 줄 주소와 인증서 SAN).
//
// PC 에는 가상 망(가상 머신·도커의 bridge, VPN 의 utun·tun 등)이 여럿 붙어 있기도 해서, 다른 기기가 들어올 주소를 앞에 둔다:
//   1. 기본 경로의 주소(운영체제가 바깥으로 나갈 때 쓰는 주소 — UDP 소켓을 문서용 주소 192.0.2.1 에 connect 해 알아낸다.
//      UDP connect 는 패킷을 보내지 않는다)
//   2. 가상 망이 아닌 사설망 주소(10·172.16~31·192.168), 3. 가상 망이 아닌 그 밖의 주소, 4. 가상 망의 주소
import dgram from 'node:dgram';
import os from 'node:os';
import { isDnsName } from './cert.mjs';

const isPrivate = (ip) => /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
/** 가상 망으로 보이는 이름(macOS·Linux·Windows) */
export const isVirtualInterface = (name) => /^(bridge|utun|vmnet|vboxnet|docker|br-|veth|virbr|tun|tap|tailscale|zt|wg|llw|awdl|anpi|ham|vEthernet|VirtualBox|VMware|Hyper-V)/i.test(String(name));

/** 기본 경로의 IPv4 주소 → 문자열 | null(망이 없음 등) */
export function primaryAddress({ timeoutMs = 1000 } = {}) {
  return new Promise((resolve) => {
    let socket;
    const done = (value) => { clearTimeout(timer); try { socket?.close(); } catch { /* 이미 닫힘 */ } resolve(value); };
    const timer = setTimeout(() => done(null), timeoutMs);
    try {
      socket = dgram.createSocket('udp4');
      socket.on('error', () => done(null));
      socket.connect(9, '192.0.2.1', () => {
        try { done(socket.address().address); } catch { done(null); }
      });
    } catch {
      done(null);
    }
  });
}

/**
 * 루프백·링크 로컬(169.254 — 망에 붙지 못했을 때 스스로 잡는 주소)을 뺀 IPv4 주소들을 위의 차례로.
 * @param {ReturnType<typeof os.networkInterfaces>} [ifaces]
 * @param {string|null} [primary] 기본 경로의 주소
 */
export function lanAddresses(ifaces = os.networkInterfaces(), primary = null) {
  const found = [];
  for (const [name, list] of Object.entries(ifaces ?? {})) {
    for (const a of list ?? []) {
      const v4 = a.family === 'IPv4' || a.family === 4;
      if (!v4 || a.internal || a.address.startsWith('127.') || a.address.startsWith('169.254.')) continue;
      if (!found.some((f) => f.address === a.address)) found.push({ address: a.address, virtual: isVirtualInterface(name) });
    }
  }
  const rank = (f) => (f.address === primary ? 0 : f.virtual ? 3 : isPrivate(f.address) ? 1 : 2);
  return found.map((f, i) => ({ ...f, i })).sort((a, b) => rank(a) - rank(b) || a.i - b.i).map((f) => f.address);
}

/** 지금 이 PC 의 주소들(위의 차례) */
export async function currentLanAddresses() {
  return lanAddresses(os.networkInterfaces(), await primaryAddress());
}

/** 인증서 SAN 에 넣을 이름: 호스트 이름(ASCII 인 것만), 점이 없으면 .local 도, 그리고 localhost */
export function lanNames(hostname = os.hostname()) {
  const h = String(hostname ?? '').toLowerCase();
  const names = [];
  if (isDnsName(h)) {
    names.push(h);
    if (!h.includes('.')) names.push(`${h}.local`);
  }
  names.push('localhost');
  return names;
}
