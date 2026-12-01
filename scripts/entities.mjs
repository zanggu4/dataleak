#!/usr/bin/env node
// 사건별 피해 업체명을 data/entities.json 에 쌓고 data/incidents.json 에 반영한다.
//   node scripts/entities.mjs              아직 업체명이 없는 사건을 AI 에 물어본다 (LLM_KEY 없으면 건너뜀)
//   node scripts/entities.mjs --dump FILE  물어볼 사건 목록을 파일로 내보낸다
//   node scripts/entities.mjs --load FILE  { "번호": "업체명" } 파일을 검증해 반영한다
// AI 는 OpenAI 호환 API 면 무엇이든 된다: LLM_URL, LLM_KEY, LLM_MODEL 환경변수.
import { readFile, writeFile, readdir } from 'node:fs/promises';
import assert from 'node:assert';

const data = new URL('../data/', import.meta.url);
const MIN_ARTICLES = 3; // 기사 수가 이보다 적은 사건은 업체명을 뽑지 않는다
const BATCH = 40, MAX_REQUESTS = +(process.env.LLM_MAX_REQUESTS || 5);

const squash = (s) => s.toLowerCase().replace(/\s+/g, '');
// AI 가 지어낸 이름을 막는다: 그 사건의 기사 제목에 실제로 나온 이름만 받는다.
export const valid = (org, titles) => typeof org === 'string' && org.trim().length >= 2 && org.length <= 30 && titles.some((t) => squash(t).includes(squash(org)));
assert(valid('NH투자증권', ['nh투자증권, 외부 해킹에 5102명 유출']));
assert(!valid('삼성전자', ['NH투자증권, 외부 해킹에 5102명 유출']));

const readJson = async (url, fallback) => JSON.parse(await readFile(url, 'utf8').catch(() => fallback));
const incidentsFile = await readJson(new URL('incidents.json', data), '{"incidents":[]}');
const cache = await readJson(new URL('entities.json', data), '{}');
const alias = await readJson(new URL('aliases.json', data), '{}'); // 표기 통일표 (cluster.mjs 와 같은 규칙)
const arts = {};
for (const f of await readdir(new URL('articles/', data)).catch(() => [])) Object.assign(arts, await readJson(new URL('articles/' + f, data), '{}'));

// 사건을 가리키는 열쇠는 첫 기사 제목 (사건 번호는 묶을 때마다 바뀐다).
const pending = incidentsFile.incidents
  .filter((i) => i.n >= MIN_ARTICLES && !(arts[i.id][0][0] in cache))
  .map((i) => ({ key: arts[i.id][0][0], all: arts[i.id].map((a) => a[0]), titles: [...new Set([i.t, ...arts[i.id].slice(0, 3).map((a) => a[0])])] }));

async function save(answers) { // answers: pending 의 번호 -> 업체명
  let named = 0;
  for (const [n, org] of Object.entries(answers)) {
    const p = pending[n];
    if (!p) continue;
    cache[p.key] = valid(org, p.all) ? org.trim() : '';
    if (cache[p.key]) named++;
  }
  for (const i of incidentsFile.incidents) { const c = cache[arts[i.id]?.[0][0]], o = alias[c] ?? c; if (o) i.o = o; }
  await writeFile(new URL('entities.json', data), JSON.stringify(cache, null, 0));
  await writeFile(new URL('incidents.json', data), JSON.stringify(incidentsFile));
  console.log(`업체명 ${named}건 반영 (답 ${Object.keys(answers).length}건 중)`);
}

const PROMPT = `다음은 개인정보 유출·해킹 뉴스 사건 목록입니다. 각 사건에서 정보가 유출되었거나 해킹·공격을 당한 "피해 업체/기관"의 이름을 제목에 적힌 표기 그대로 짧게 뽑으세요.
- 특정 피해 업체가 없는 사건(정책, 통계, 일반 경고, 여러 곳을 뭉뚱그린 기사, 보안업체 홍보)은 빈 문자열.
- 감독기관(금감원, 개인정보위 등)은 스스로 피해를 본 경우가 아니면 업체가 아닙니다. 과징금·소송 기사는 제재받은 업체를 적으세요.
- 게임·영화·소프트웨어 같은 작품이나 제품 이름은 업체가 아닙니다. 그것을 만든 회사가 제목에 없으면 빈 문자열.
- 답은 JSON 객체 하나만: {"번호": "업체명", ...}`;

async function ask(batch, offset) {
  const res = await fetch(process.env.LLM_URL || 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.LLM_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: process.env.LLM_MODEL || 'gemini-3.5-flash-lite', temperature: 0,
      messages: [{ role: 'user', content: PROMPT + '\n\n' + batch.map((p, n) => `${offset + n}: ${p.titles.join(' / ')}`).join('\n') }],
    }),
  });
  if (!res.ok) throw new Error(`AI 응답 ${res.status}`);
  const text = (await res.json()).choices[0].message.content;
  return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
}

const [mode, file] = process.argv.slice(2);
if (mode === '--dump') {
  await writeFile(file, pending.map((p, n) => `${n}: ${p.titles.join(' / ')}`).join('\n'));
  console.log(`물어볼 사건 ${pending.length}건`);
} else if (mode === '--load') {
  await save(JSON.parse(await readFile(file, 'utf8')));
} else if (!process.env.LLM_KEY) {
  console.log(`LLM_KEY 가 없어 건너뜀 (업체명 없는 사건 ${pending.length}건)`);
} else {
  const answers = {};
  for (let r = 0; r < MAX_REQUESTS && r * BATCH < pending.length; r++) {
    // 실패해도 갱신 전체를 멈추지 않는다: 못 뽑은 사건은 다음 실행 때 다시 묻는다.
    try { Object.assign(answers, await ask(pending.slice(r * BATCH, (r + 1) * BATCH), r * BATCH)); } catch (e) { console.error(String(e)); break; }
  }
  await save(answers);
}
