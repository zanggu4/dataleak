#!/usr/bin/env node
// 구글 뉴스 RSS에서 개인정보 유출/해킹 뉴스를 모아 data/news.json 에 병합한다.
//   node scripts/fetch.mjs            최근 2일치만 (시간별 갱신용)
//   node scripts/fetch.mjs --backfill 올해 1월 1일부터 주 단위로 전부
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import assert from 'node:assert';

const OUT = new URL('../data/news.json', import.meta.url);
const YEAR = new Date().getFullYear();

const KO = ['개인정보 유출', '고객정보 유출', '정보유출 사고', '해킹', '해킹 사고', '해킹 피해', '랜섬웨어',
  '침해사고', '사이버 공격', '디도스 공격', '계정 탈취', '크리덴셜 스터핑', '유심 해킹', '개인정보위 과징금',
  '악성코드 유포', '스미싱', '보안 취약점', '다크웹 유출'];
const EN = ['data breach', 'ransomware attack', 'hackers stole data', 'cyberattack'];

// 제목 기준 분류. 어느 것에도 안 걸리면 관련 없는 기사로 보고 버린다.
const CATS = [
  ['유출', /유출|탈취|털렸|털린|breach|leak|stolen|stole|exposed/i],
  ['랜섬웨어', /랜섬|ransom/i],
  ['해킹·침해', /해킹|해커|침해|사이버\s?공격|hack|cyber\s?attack|intrusion/i],
  ['피싱·스미싱', /피싱|스미싱|phishing|smishing/i],
  ['디도스', /디도스|DDoS/i],
  ['악성코드·취약점', /악성코드|취약점|제로데이|멀웨어|malware|vulnerabilit|zero-day|exploit/i],
  ['제재·소송', /과징금|과태료|제재|소송|배상|집단소송|처분|fine[sd]?\b|lawsuit|settlement/i],
];
export const classify = (title) => CATS.filter(([, re]) => re.test(title)).map(([name]) => name);

assert.deepEqual(classify('쿠팡 개인정보 유출에 과징금 부과'), ['유출', '제재·소송']);
assert.deepEqual(classify('오늘의 날씨'), []);

const decode = (s) => s.replace(/<!\[CDATA\[(.*?)\]\]>/gs, '$1')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
const tag = (xml, name) => decode(xml.match(new RegExp(`<${name}[^>]*>(.*?)</${name}>`, 's'))?.[1] ?? '').trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function search(q, lang) {
  const loc = lang === 'ko' ? 'hl=ko&gl=KR&ceid=KR:ko' : 'hl=en-US&gl=US&ceid=US:en';
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&${loc}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (news-reader)' } }).catch(() => null);
    if (res?.ok) {
      const xml = await res.text();
      return [...xml.matchAll(/<item>(.*?)<\/item>/gs)].map(([, it]) => {
        const s = tag(it, 'source');
        const t = tag(it, 'title');
        return {
          t: s && t.endsWith(` - ${s}`) ? t.slice(0, -s.length - 3) : t,
          u: tag(it, 'link'), // 구글 뉴스 리다이렉트 링크 (클릭하면 원문으로 이동)
          s, d: new Date(tag(it, 'pubDate')).toISOString(), g: lang,
        };
      });
    }
    await sleep(5000 * (attempt + 1)); // 429/5xx 는 잠깐 쉬고 재시도
  }
  console.error('실패:', q);
  return [];
}

const day = (d) => d.toISOString().slice(0, 10);
function windows(backfill) {
  if (!backfill) return [' when:2d'];
  const out = [];
  const end = new Date(Date.now() + 864e5);
  for (let a = new Date(Date.UTC(YEAR, 0, 1)); a < end; a = new Date(+a + 7 * 864e5)) {
    out.push(` after:${day(new Date(+a - 864e5))} before:${day(new Date(+a + 7 * 864e5))}`);
  }
  return out;
}

const backfill = process.argv.includes('--backfill');
const jobs = windows(backfill).flatMap((w) => [...KO.map((q) => [q + w, 'ko']), ...EN.map((q) => [q + w, 'en'])]);

const old = JSON.parse(await readFile(OUT, 'utf8').catch(() => '{"items":[]}')).items;
const key = (i) => i.t.replace(/[\s\p{P}]/gu, '').toLowerCase();
const seen = new Map(old.map((i) => [key(i), i]));
const before = seen.size;

let next = 0;
await Promise.all(Array.from({ length: 4 }, async () => {
  while (next < jobs.length) {
    const n = next++;
    const [q, lang] = jobs[n];
    for (const it of await search(q, lang)) {
      it.c = classify(it.t);
      if (!it.c.length || !it.d.startsWith(String(YEAR)) || seen.has(key(it))) continue;
      seen.set(key(it), it);
    }
    if (n % 50 === 0) console.log(`${n}/${jobs.length} 쿼리, 누적 ${seen.size}건`);
    await sleep(300);
  }
}));

const items = [...seen.values()].sort((a, b) => b.d.localeCompare(a.d));
await mkdir(new URL('.', OUT), { recursive: true });
// 새 기사가 없으면 파일을 건드리지 않아 불필요한 커밋이 생기지 않는다.
if (items.length !== before) await writeFile(OUT, JSON.stringify({ updated: new Date().toISOString(), items }));
console.log(`완료: 신규 ${items.length - before}건, 전체 ${items.length}건`);
