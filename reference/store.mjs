// amb/1 落盘层：~/.amb/ 目录布局（SPEC §6），不跑 daemon，全部是文件。
//   agent-card.json   自签名的 Agent Card
//   private.key       ed25519 私钥（pkcs8 DER），mode 0600
//   peers/<did>.json  已配对对端的 Agent Card（信任来源：本人 pair 时亲手核对）
//   grants.jsonl      关系账本，只追加，一行一条
//   inbox/            收到但未终态的单据 <order>.json
//   outbox/           发出但未终态的单据 <order>.json
//   receipts/         回执 <order>.json
//   rev/<resource>.txt 各资源的当前版本号 rev-N
import { mkdirSync, readFileSync, writeFileSync, existsSync, appendFileSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { newIdentity, verifyCard, unb64u, pubFromCard } from './identity.mjs';
import { boxPrivFromPkcs8, boxPrivToPkcs8 } from './envelope.mjs';
import { emptyLedger } from './relation.mjs';

export const RESOURCES = ['calendar', 'todo', 'plan', 'message', 'presence'];

export class Store {
  constructor(home) {
    this.home = home;
    this.dir = join(home, '.amb');
  }

  static open(home) {
    const s = new Store(home);
    for (const d of ['peers', 'inbox', 'outbox', 'receipts', 'rev', 'invites', 'friendRequests', 'friendOutgoing', 'friendOutbox']) mkdirSync(join(s.dir, d), { recursive: true });
    if (!existsSync(join(s.dir, 'grants.jsonl'))) writeFileSync(join(s.dir, 'grants.jsonl'), '');
    for (const r of RESOURCES) if (!existsSync(join(s.dir, 'rev', `${r}.txt`))) writeFileSync(join(s.dir, 'rev', `${r}.txt`), 'rev-0');
    return s;
  }

  get cardPath() { return join(this.dir, 'agent-card.json'); }
  get keyPath() { return join(this.dir, 'private.key'); }
  get boxKeyPath() { return join(this.dir, 'box.key'); }

  /** 身份：已有则读，没有则新建。boxKey 是信箱加密钥匙（card.boxKey 放公钥，box.key 存 PKCS8 DER 私钥）。 */
  identity(name = 'me') {
    if (existsSync(this.cardPath)) {
      const card = JSON.parse(readFileSync(this.cardPath, 'utf8'));
      if (!verifyCard(card)) throw new Error('agent-card.json 自签名无效，文件可能被改动');
      if (!card.boxKey || !existsSync(this.boxKeyPath)) throw new Error('agent-card.json 缺少 boxKey 或 box.key，请用新版重新 amb init 并重新交换卡片');
      const privPkcs8 = readFileSync(this.keyPath);
      const boxPriv = boxPrivFromPkcs8(readFileSync(this.boxKeyPath));
      return { card, did: card.did, pubRaw: pubFromCard(card), privPkcs8, boxPriv, name: card.name };
    }
    const id = newIdentity(name);
    writeFileSync(this.cardPath, JSON.stringify(id.card, null, 2));
    writeFileSync(this.keyPath, id.privPkcs8, { mode: 0o600 });
    writeFileSync(this.boxKeyPath, boxPrivToPkcs8(id.boxKey.privateKey), { mode: 0o600 });
    return { ...id, name, boxPriv: id.boxKey.privateKey };
  }

  /** 配对：把对端 Agent Card 存到 peers/，返回 did。信任来自本人亲手核对，不来自网络。
   *  did 里的冒号在 Windows 文件名里非法，落盘时按 base64url 编码，读出时还原。 */
  addPeer(card) {
    if (!verifyCard(card)) throw new Error('对端 Agent Card 自签名无效');
    const did = card.did;
    writeFileSync(join(this.dir, 'peers', `${didFile(did)}.json`), JSON.stringify(card, null, 2));
    return did;
  }

  peer(did) {
    const p = join(this.dir, 'peers', `${didFile(did)}.json`);
    if (!existsSync(p)) return null;
    const card = JSON.parse(readFileSync(p, 'utf8'));
    if (!verifyCard(card)) throw new Error(`peers/${didFile(did)}.json 自签名无效`);
    return { card, did, pubRaw: pubFromCard(card), name: card.name };
  }

  peers() {
    return readdirSync(join(this.dir, 'peers')).filter((f) => f.endsWith('.json')).map((f) => this.peer(fileDid(f.slice(0, -5)))).filter(Boolean);
  }

  /** 账本：grants.jsonl 只追加；fold 时逐行读。坏行跳过并计数，不让一行损坏拖垮整本账。 */
  ledger() {
    const text = readFileSync(join(this.dir, 'grants.jsonl'), 'utf8');
    const ledger = emptyLedger();
    let bad = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (e && typeof e === 'object' && e.amb === 1) ledger.entries.push(e);
        else bad++;
      } catch { bad++; }
    }
    ledger.bad = bad;
    return ledger;
  }

  appendLedger(peerDid, act, fields) {
    const cur = this.ledger();
    const seq = cur.entries.length ? cur.entries[cur.entries.length - 1].seq + 1 : 1;
    const e = { amb: 1, seq, at: new Date().toISOString(), peer: peerDid, act, ...fields };
    appendFileSync(join(this.dir, 'grants.jsonl'), JSON.stringify(e) + '\n');
    return e;
  }

  rev(resource) {
    return readFileSync(join(this.dir, 'rev', `${resource}.txt`), 'utf8').trim();
  }

  /** 版本只能前进；写入旧值直接报错（乐观并发的根）。 */
  bump(resource, next) {
    const cur = this.rev(resource);
    if (!(num(next) > num(cur))) throw new Error(`版本不能回退：${resource} 当前 ${cur}，试图写入 ${next}`);
    writeFileSync(join(this.dir, 'rev', `${resource}.txt`), next);
    return next;
  }

  put(kind, name, obj) {
    const tmp = join(this.dir, kind, `.${name}.tmp`);
    writeFileSync(tmp, JSON.stringify(obj, null, 2));
    renameSync(tmp, join(this.dir, kind, `${name}.json`)); // 原子落盘，避免半截文件
  }

  get(kind, name) {
    const p = join(this.dir, kind, `${name}.json`);
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
  }

  list(kind) {
    return readdirSync(join(this.dir, kind)).filter((f) => f.endsWith('.json') && !f.startsWith('.')).map((f) => this.get(kind, f.slice(0, -5))).filter(Boolean);
  }

  /** 单据终态后从 inbox/outbox 移除（回执留在 receipts/）。 */
  settle(kind, name) {
    const p = join(this.dir, kind, `${name}.json`);
    if (existsSync(p)) unlinkSync(p);
  }
}

function num(s) { return Number(String(s).slice(4)); }

/** did ↔ 文件名（did 里的冒号在 Windows 非法）。 */
function didFile(did) { return Buffer.from(did, 'utf8').toString('base64url'); }
function fileDid(f) { return Buffer.from(f, 'base64url').toString('utf8'); }

export function resourceOf(scope) {
  return String(scope).split('.')[0];
}
