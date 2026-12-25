// 端到端：完全走 CLI 子进程 + 本地 wrangler dev 的密文信箱，两个独立 AMB_HOME 扮演小布(A)与豆包(B)。
// 需先起 `wrangler dev --port 8799 --local`；服务器没起时 skip。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../cli/amb.mjs', import.meta.url));
const REPO = fileURLToPath(new URL('..', import.meta.url));
const RUNTIME = fileURLToPath(new URL('../fixtures/free-busy-runtime.mjs', import.meta.url));
const BASE = process.env.AMB_MAILBOX || 'http://127.0.0.1:8799';
const reachable = await fetch(`${BASE}/api/amb/witness`).then(() => true).catch(() => false);

test('远程信箱端到端：B 发单 → A 取信执行 → A 投回执 → B 结算；重复 sync 不重投', { skip: !reachable }, () => {
  const root = mkdtempSync(join(tmpdir(), 'amb-mailbox-e2e-'));
  try {
    const homeA = join(root, 'A'), homeB = join(root, 'B');
    const run = (home, args) => {
      const out = execFileSync(process.execPath, [CLI, ...args], {
        env: { ...process.env, AMB_HOME: home, AMB_MAILBOX: BASE }, cwd: REPO, encoding: 'utf8', timeout: 60000,
      });
      try { return JSON.parse(out); } catch { throw new Error(`CLI 输出不是 JSON（amb ${args.slice(0, 2).join(' ')}）：${out.slice(0, 300)}`); }
    };

    const cardA = run(homeA, ['init', '--name', '小布']);
    const cardB = run(homeB, ['init', '--name', '豆包']);
    assert.ok(cardA.boxKey && cardB.boxKey, '新身份自带 X25519 信箱公钥');
    const fileA = join(root, 'cardA.json'), fileB = join(root, 'cardB.json');
    writeFileSync(fileA, JSON.stringify(cardA)); writeFileSync(fileB, JSON.stringify(cardB));
    run(homeB, ['pair', fileA]); run(homeA, ['pair', fileB]);
    run(homeA, ['relate', cardB.did, 'colleague']);
    run(homeA, ['grant', cardB.did, 'calendar.free_busy']);

    const order = run(homeB, ['send', cardA.did, 'calendar.free_busy', JSON.stringify({ kind: 'free_busy', range: ['周六', '周日'] })]);
    assert.match(order.order, /^o-/);

    assert.equal(run(homeA, ['register']).ok, true);
    assert.equal(run(homeB, ['register']).ok, true);

    // B：投出 outbox 的单
    const push1 = run(homeB, ['sync']);
    assert.deepEqual(push1.errors, []);
    assert.equal(push1.pushedOrders, 1);
    assert.equal(push1.pushedReceipts, 0);

    // A：取信、解封、验签、判权、ack；没有给 runtime 时只收单不执行
    const pullA = run(homeA, ['sync']);
    assert.deepEqual(pullA.errors, []);
    assert.equal(pullA.fetched, 1);
    assert.equal(pullA.opened, 1);
    assert.deepEqual(pullA.accepted, [order.order]);
    assert.equal(pullA.acked, 1);
    assert.deepEqual(pullA.executed, []);
    assert.equal(run(homeA, ['inbox']).length, 1);

    // A：已授权的单交给 Runtime 执行，产出签名回执
    const receipt = run(homeA, ['run', order.order, '--', process.execPath, RUNTIME]);
    assert.equal(receipt.ok, true);
    assert.equal(receipt.by, cardA.did);
    assert.deepEqual(receipt.answer.free, ['周六 09:00-12:00', '周日 10:00-17:00']);

    // A：投回执给 B
    const push2 = run(homeA, ['sync']);
    assert.deepEqual(push2.errors, []);
    assert.equal(push2.pushedReceipts, 1);
    assert.equal(push2.pushedOrders, 0);

    // B：取回执、验签、按版本规则结算；outbox 清空
    const pullB = run(homeB, ['sync']);
    assert.deepEqual(pullB.errors, []);
    assert.equal(pullB.opened, 1);
    assert.deepEqual(pullB.receipts, [order.order]);
    assert.equal(pullB.acked, 1);
    assert.equal(run(homeB, ['outbox']).length, 0);

    // 幂等：双方再 sync 一次，不重投、不重复结算
    const againB = run(homeB, ['sync']); assert.deepEqual(againB.errors, []); assert.equal(againB.pushedOrders, 0); assert.equal(againB.pushedReceipts, 0); assert.equal(againB.fetched, 0);
    const againA = run(homeA, ['sync']); assert.deepEqual(againA.errors, []); assert.equal(againA.pushedReceipts, 0); assert.equal(againA.fetched, 0);

    // 哈希见证链：投单、取单、投回执、取回执
    const w = run(homeA, ['witness', order.order]);
    assert.equal(w.ok, true);
    assert.deepEqual(w.events.map((e) => e.event), ['deposited', 'fetched', 'deposited', 'fetched']);
    assert.equal(w.events[0].bodyHash, w.events[1].bodyHash, '同一封密文的投递与取走哈希一致');
    assert.equal(w.events[2].bodyHash, w.events[3].bodyHash);
    assert.notEqual(w.events[0].bodyHash, w.events[2].bodyHash);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
