#!/usr/bin/env node
// data/news.json 의 기사를 "같은 사건"끼리 묶어 사이트가 읽는 파일을 만든다.
//   data/incidents.json       사건 목록 (첫 화면용, 가벼움)
//   data/articles/YYYY-MM.json 사건별 기사 링크 (펼칠 때만 불러옴)
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import assert from 'node:assert';
import { pathToFileURL } from 'node:url';

const THRESHOLD = 0.3; // 사건 중심과의 코사인 유사도가 이 이상이면 같은 사건
const WINDOW = 4 * 864e5; // 마지막 기사 후 이 기간 안에 나온 기사만 같은 사건에 붙인다
const KST = 9 * 36e5;

const NOISE = new Set(['단독', '속보', '종합', '종합2보', '1보', '2보', '상보', '영상', '포토', '사설', '칼럼', '기자수첩', 'the', 'and', 'for', 'after', 'that', 'with', 'from', 'says', 'said']);
// 조사를 떼어 "쿠팡이/쿠팡은/쿠팡" 을 같은 단어로 본다 (형태소 분석기 없이 쓰는 근사).
const PARTICLE = /(에서|으로|에게|까지|부터|이라|라고|은|는|이|가|을|를|의|에|로|와|과|도|만|서)$/;
export function tokens(title) {
  const out = new Set();
  for (let w of title.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (/[가-힣]/.test(w) && w.length >= 3) w = w.replace(PARTICLE, '');
    if (w.length >= 2 && !NOISE.has(w) && !/^\d+$/.test(w)) out.add(w);
  }
  return [...out];
}

export function cluster(items) {
  const docs = items.map((it, i) => ({ i, time: Date.parse(it.d), toks: tokens(it.t) })).sort((a, b) => a.time - b.time);
  const df = new Map();
  for (const d of docs) for (const t of d.toks) df.set(t, (df.get(t) || 0) + 1);
  const idf = (t) => Math.log(1 + docs.length / df.get(t));

  const clusters = []; // { members, vec: Map<token, weight합>, last }
  const index = new Map(); // token -> 그 단어를 가진 사건 번호들
  for (const d of docs) {
    const w = d.toks.map((t) => [t, idf(t)]);
    const norm = Math.hypot(...w.map(([, x]) => x)) || 1;
    const dots = new Map();
    for (const [t, x] of w) {
      for (const c of index.get(t) || []) {
        if (d.time - clusters[c].last <= WINDOW) dots.set(c, (dots.get(c) || 0) + x * clusters[c].vec.get(t));
      }
    }
    let best = -1, bestSim = THRESHOLD;
    for (const [c, dot] of dots) {
      const sim = dot / (norm * Math.hypot(...clusters[c].vec.values()));
      if (sim >= bestSim) { best = c; bestSim = sim; }
    }
    if (best < 0) { best = clusters.length; clusters.push({ members: [], vec: new Map(), last: 0 }); }
    const c = clusters[best];
    c.members.push(d.i);
    c.last = d.time;
    for (const [t, x] of w) {
      if (!c.vec.has(t)) { if (!index.has(t)) index.set(t, []); index.get(t).push(best); }
      c.vec.set(t, (c.vec.get(t) || 0) + x);
    }
  }

  // 대표 제목: 사건 중심과 가장 비슷한 기사.
  return clusters.map((c) => {
    const cn = Math.hypot(...c.vec.values()) || 1;
    let lead = c.members[0], top = -1;
    for (const i of c.members) {
      const toks = tokens(items[i].t);
      const n = Math.hypot(...toks.map(idf)) || 1;
      const sim = toks.reduce((s, t) => s + idf(t) * c.vec.get(t), 0) / (n * cn);
      if (sim > top) { top = sim; lead = i; }
    }
    return { lead, members: c.members };
  });
}

// 제목에 실제로 적힌 피해 규모만 뽑는다 (지어내지 않도록 정규식만 사용).
const VICTIMS = /(\d[\d,.]*\s?(?:만|억|천)?\s?\d*\s?(?:여\s?)?[명건]|\d[\d,.]*\s?(?:million|billion|k)?\s(?:people|customers|users|patients|records))/i;
// 영어 표기를 한국어 표기로 맞춘다: "3 million people" → "300만명"
function korean(m) {
  const e = m.match(/^([\d,.]+)\s?(million|billion|k)?\s(people|customers|users|patients|records)$/i);
  if (!e) return m.replace(/[\s,]/g, ''); // 쉼표도 떼어 "7,159명" 과 "7159명" 을 같게 본다
  const n = Math.round(parseFloat(e[1].replace(/,/g, '')) * ({ k: 1e3, million: 1e6, billion: 1e9 }[e[2]?.toLowerCase()] || 1));
  const eok = Math.floor(n / 1e8), man = Math.floor(n % 1e8 / 1e4), rest = n % 1e4;
  return (eok ? eok + '억' : '') + (man ? man + '만' : '') + (rest || !(eok || man) ? rest : '') + (/records/i.test(e[3]) ? '건' : '명');
}
export function victims(titles) {
  const n = {};
  for (const t of titles) { const m = t.match(VICTIMS)?.[1]; if (m) n[korean(m)] = (n[korean(m)] || 0) + 1; }
  return Object.entries(n).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
}

{ // 자체 점검
  const d = '2026-03-01T00:00:00.000Z';
  const got = cluster([
    { t: 'NH투자증권, 외부 해킹에 5102명 정보 유출', d }, { t: 'NH투자증권 해킹으로 고객 5100여명 정보 유출', d },
    { t: '병원 랜섬웨어 감염으로 진료 차질', d },
  ]);
  assert.deepEqual(got.map((c) => c.members.length).sort(), [1, 2]);
  assert.equal(victims(['A사 130만 명 유출', 'A사 130만명 털렸다', 'B']), '130만명');
  assert.equal(victims(['고객 개인정보 15만9000건 유출']), '15만9000건');
  assert.equal(victims(['Breach hits 3 million people', 'FBI: 3 Million People exposed']), '300만명');
  assert.equal(victims(['275 million users affected']), '2억7500만명');
  assert.equal(victims(['1,234 records leaked']), '1234건');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const data = new URL('../data/', import.meta.url);
  const { updated, items } = JSON.parse(await readFile(new URL('news.json', data), 'utf8'));
  const year = updated.slice(0, 4);
  const dayOfYear = (iso) => Math.floor((Date.parse(iso) + KST - Date.UTC(+year, 0, 1)) / 864e5); // 한국 날짜 기준

  // 이미 뽑아 둔 업체명 (scripts/entities.mjs 가 채운다). 열쇠는 사건의 첫 기사 제목.
  const orgs = JSON.parse(await readFile(new URL('entities.json', data), 'utf8').catch(() => '{}'));
  // 같은 업체의 다른 표기를 하나로 합치고, 업체가 아닌 이름은 "" 로 지운다 (손으로 관리하는 표).
  const alias = JSON.parse(await readFile(new URL('aliases.json', data), 'utf8').catch(() => '{}'));
  const incidents = [], files = {};
  for (const c of cluster(items)) {
    const arts = c.members.map((i) => items[i]).sort((a, b) => a.d.localeCompare(b.d));
    const days = {}, cats = {}, srcs = {};
    for (const a of arts) {
      days[dayOfYear(a.d)] = (days[dayOfYear(a.d)] || 0) + 1;
      for (const x of a.c) cats[x] = (cats[x] || 0) + 1;
      srcs[a.s] = (srcs[a.s] || 0) + 1;
    }
    const top = (o, k) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, k).map(([x]) => x);
    const id = incidents.length, m = new Date(Date.parse(arts[0].d) + KST).toISOString().slice(0, 7);
    incidents.push({
      id, m, t: items[c.lead].t, n: arts.length, g: arts[0].g,
      f: Date.parse(arts[0].d) / 1000, l: Date.parse(arts.at(-1).d) / 1000,
      c: top(cats, 3).filter((x) => cats[x] >= arts.length / 4), // 기사 넷 중 하나 이상에 붙은 분류만
      v: victims(arts.map((a) => a.t)), s: top(srcs, 6), sn: Object.keys(srcs).length,
      h: Object.entries(days).map(([d, n]) => [+d, n]),
      o: (alias[orgs[arts[0].t]] ?? orgs[arts[0].t]) || undefined,
    });
    // 링크는 공통 접두어를 뗀 구글 뉴스 기사 id 만 저장해 용량을 줄인다.
    (files[m] ||= {})[id] = arts.map((a) => [a.t, a.s, Date.parse(a.d) / 1000, a.u.replace('https://news.google.com/rss/articles/', '')]);
  }

  await rm(new URL('articles/', data), { recursive: true, force: true });
  await mkdir(new URL('articles/', data), { recursive: true });
  for (const [m, body] of Object.entries(files)) await writeFile(new URL(`articles/${m}.json`, data), JSON.stringify(body));
  await writeFile(new URL('incidents.json', data), JSON.stringify({ updated, year: +year, incidents }));
  console.log(`기사 ${items.length}건 → 사건 ${incidents.length}건 (2건 이상 ${incidents.filter((i) => i.n > 1).length}건)`);
}
