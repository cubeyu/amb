// 测试用 Runtime：stdin 收一段 ask JSON，stdout 回一段 answer JSON。不感知 amb 协议，也不碰任何密钥。
import { readFileSync } from 'node:fs';

const ask = JSON.parse(readFileSync(0, 'utf8'));
let answer;
if (ask.kind === 'free_busy') {
  const cal = JSON.parse(readFileSync(new URL('./xiaobu/calendar.json', import.meta.url), 'utf8'));
  const free = [];
  for (const day of cal.weekend) {
    for (const s of day.slots) if (s.status === 'free') free.push(`${day.day} ${s.from}-${s.to}`);
  }
  answer = { free, range: ask.range };
} else if (ask.kind === 'confirm') {
  answer = { confirmed: true, plan: ask.plan };
} else {
  answer = { acknowledged: true, kind: ask.kind ?? 'unknown' };
}
process.stdout.write(JSON.stringify(answer));
