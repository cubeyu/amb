// 重放防护专项：同一封签名信 POST 两次，应返回同一 id + duplicate 标记，且库里只有一行
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seal, b64u } from '../reference/envelope.mjs';
import { signDetached } from '../reference/identity.mjs';
import { Store } from '../reference/store.mjs';
import { register, deposit } from '../reference/mailbox.mjs';

const BASE = process.env.AMB_MAILBOX || 'http://127.0.0.1:8799';
const root = mkdtempSync(join(tmpdir(), 'rp-'));
const A = Store.open(join(root, 'A'));
const B = Store.open(join(root, 'B'));
const a = A.identity('甲');
const b = B.identity('乙');
await register(A, BASE);
await register(B, BASE);

const env = seal(b.card.boxKey, JSON.stringify({ hello: 'replay-test' }));
const body = {
  amb: 1, senderDid: a.did, recipientDid: b.did, kind: 'order',
  orderId: 'o-rp' + Date.now().toString(36), scope: 'calendar.free_busy',
  ts: Math.floor(Date.now() / 1000), ciphertext: b64u(env),
};
body.sig = signDetached(body, a.privPkcs8);

const post = async () => {
  const r = await fetch(BASE + '/api/amb/mailbox', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json() };
};
const r1 = await post();
const r2 = await post();
console.log('first :', JSON.stringify(r1));
console.log('second:', JSON.stringify(r2));
console.log('same id:', r1.json.id === r2.json.id, '| duplicate flag:', r2.json.duplicate === true);
if (!(r1.status === 200 && r2.status === 200 && r1.json.id === r2.json.id && r2.json.duplicate === true)) process.exit(1);
