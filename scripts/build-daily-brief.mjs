#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * 오늘의 참고 지표 수집 스크립트 (런타임 서버 0 · 0원)
 *   GitHub Actions에서 하루 2회 실행 → daily-brief.json + history/YYYY-MM-DD.json 커밋 → CDN(GitHub Pages).
 *
 * 수집 항목
 *   · 날씨       기상청 단기예보 (공공데이터포털 15084084) — 17개 시/도 대표 격자, KMA_SERVICE_KEY
 *   · 기준금리   한국은행 ECOS 722Y001 — ECOS_API_KEY
 *   · 소비자물가 KOSIS 소비자물가 전년동월비 + 한국은행 ECOS 901Y009 교차확인 — KOSIS_API_KEY / ECOS_API_KEY
 *   · 원/달러    한국수출입은행 AP01 — KEXIM_AUTH_KEY (실패 시 Frankfurter(ECB) 백업)
 *   · (선택) 소식 기업마당 BIZINFO_KEY · 정책브리핑 KCULTURE_KEY — 제목·기관·날짜·원문 링크만
 *
 * 원칙
 *   · 키는 환경변수(Secrets)로만 주입한다. 앱 번들에 절대 넣지 않는다.
 *   · 실패한 섹션은 omit. 전체 실패 시 이전 JSON을 유지한다(파일을 덮어쓰지 않음).
 *   · ECOS 731Y001(원/달러, 서울외국환중개 작성)은 상업 이용 승인이 필요해 쓰지 않는다.
 *
 * v3.2.5 (2026-12-25)
 *   · HTTP 요청은 1s → 3s 지수 백오프로 최대 2회 재시도한다(getJson · fetchKosisTable).
 *   · 실패 로그에 e.cause(UND_ERR_CONNECT_TIMEOUT 등)·타임아웃 여부·HTTP 상태를 함께 남긴다.
 *   · 날씨는 연속 3개 지역이 실패하면(성공 0) 연결 이상으로 판단해 남은 지역을 건너뛴다(러너 IP 문제로 3분 소모 방지).
 *   · 검증 실패·예기치 못한 오류는 종료 코드 1로 끝나 워크플로가 조기에 실패를 감지한다(이전 JSON은 유지).
 *   · 워크플로는 KST 07:10 재시도 슬롯 + check-daily-brief.mjs 로 부분 누락까지 감지한다.
 *
 * 사용: node scripts/build-daily-brief.mjs [--dry-run] [--out <dir>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const outIdx = args.indexOf('--out');
const OUT_DIR = path.resolve(ROOT, outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1] : process.env.BRIEF_OUT_DIR || 'daily-brief');

const KEYS = {
  kma: (process.env.KMA_SERVICE_KEY || '').trim(),
  ecos: (process.env.ECOS_API_KEY || '').trim(),
  kexim: (process.env.KEXIM_AUTH_KEY || '').trim(),
  kosis: (process.env.KOSIS_API_KEY || '').trim(),
  bizinfo: (process.env.BIZINFO_KEY || '').trim(),
  kculture: (process.env.KCULTURE_KEY || '').trim(),
};

/** 시/도 17개 대표 격자 (기상청 단기예보 nx, ny). src/lib/regions.ts 와 동일하게 유지한다. */
export const REGIONS = [
  { code: 'seoul', label: '서울', nx: 60, ny: 127 },
  { code: 'busan', label: '부산', nx: 98, ny: 76 },
  { code: 'daegu', label: '대구', nx: 89, ny: 90 },
  { code: 'incheon', label: '인천', nx: 55, ny: 124 },
  { code: 'gwangju', label: '광주', nx: 58, ny: 74 },
  { code: 'daejeon', label: '대전', nx: 67, ny: 100 },
  { code: 'ulsan', label: '울산', nx: 102, ny: 84 },
  { code: 'sejong', label: '세종', nx: 66, ny: 103 },
  { code: 'gyeonggi', label: '경기', nx: 60, ny: 121 },
  { code: 'gangwon', label: '강원', nx: 73, ny: 134 },
  { code: 'chungbuk', label: '충북', nx: 69, ny: 106 },
  { code: 'chungnam', label: '충남', nx: 68, ny: 100 },
  { code: 'jeonbuk', label: '전북', nx: 63, ny: 89 },
  { code: 'jeonnam', label: '전남', nx: 51, ny: 71 },
  { code: 'gyeongbuk', label: '경북', nx: 87, ny: 106 },
  { code: 'gyeongnam', label: '경남', nx: 91, ny: 77 },
  { code: 'jeju', label: '제주', nx: 52, ny: 38 },
];

const SOURCE_URLS = {
  kma: 'https://www.weather.go.kr/',
  ecos: 'https://ecos.bok.or.kr/',
  kexim: 'https://www.koreaexim.go.kr/',
  kosis: 'https://kosis.kr/',
  bizinfo: 'https://www.bizinfo.go.kr/',
  kculture: 'https://www.korea.kr/',
};

/* ───────────────────────── KST 날짜 유틸 ───────────────────────── */

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

function kstParts(date = new Date()) {
  const k = new Date(date.getTime() + KST_OFFSET_MS);
  return {
    y: k.getUTCFullYear(),
    m: k.getUTCMonth() + 1,
    d: k.getUTCDate(),
    hh: k.getUTCHours(),
    mm: k.getUTCMinutes(),
    dow: k.getUTCDay(),
  };
}

const pad2 = (n) => (n < 10 ? `0${n}` : String(n));

function ymdOf(p) {
  return `${p.y}${pad2(p.m)}${pad2(p.d)}`;
}
function isoDateOf(p) {
  return `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;
}
function addDays(date, delta) {
  return new Date(date.getTime() + delta * 24 * 60 * 60 * 1000);
}

/* ───────────────────────── HTTP 유틸 ───────────────────────── */

/** 오류 상세 — e.cause(undici UND_ERR_*, ECONNRESET 등)·타임아웃·HTTP 상태까지 한 줄로 남긴다(v3.2.5). */
function errorDetail(e) {
  if (!e) return 'unknown';
  const out = [e.name === 'AbortError' ? `timeout(${e.message || 'aborted'})` : e.message || String(e)];
  let cause = e.cause;
  let depth = 0;
  while (cause && depth < 2) {
    const code = cause.code || cause.errno || '';
    const msg = cause.message || '';
    out.push(`cause=${[code, msg].filter(Boolean).join(' ') || String(cause)}`);
    cause = cause.cause;
    depth += 1;
  }
  if (e.status) out.push(`http=${e.status}`);
  return out.join(' | ');
}

const RETRY_DELAYS_MS = [1000, 3000];

async function getJson(url, timeoutMs = 12000) {
  const attempts = 1 + RETRY_DELAYS_MS.length;
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal, headers: { 'user-agent': 'jangsa-fortune-brief/1.0' } });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch {
        const err = new Error(`JSON 파싱 실패 (${text.slice(0, 80)})`);
        err.noRetry = true;
        throw err;
      }
    } catch (e) {
      lastError = e;
      const retryable = !e.noRetry && !(e.status && e.status >= 400 && e.status < 500);
      if (!retryable || attempt === attempts - 1) break;
      const delay = RETRY_DELAYS_MS[attempt] ?? 3000;
      console.warn(`[http] 재시도 ${attempt + 1}/${attempts - 1} (${delay}ms 후): ${errorDetail(e)}`);
      await sleep(delay);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ───────────────────────── 날씨: 기상청 단기예보 ───────────────────────── */

const KMA_BASE_TIMES = ['0200', '0500', '0800', '1100', '1400', '1700', '2000', '2300'];

function kmaBaseDateTime(now) {
  const p = kstParts(now);
  // 발표 +10분 뒤 제공 → 현재 시각보다 10분 이상 지난 가장 최근 발표 시각
  const nowMinutes = p.hh * 60 + p.mm - 10;
  let chosen = null;
  for (const bt of KMA_BASE_TIMES) {
    const hm = Number(bt.slice(0, 2)) * 60 + Number(bt.slice(2));
    if (hm <= nowMinutes) chosen = bt;
  }
  if (chosen) return { baseDate: ymdOf(p), baseTime: chosen };
  const y = kstParts(addDays(now, -1));
  return { baseDate: ymdOf(y), baseTime: '2300' };
}

const SKY_LABEL = { '1': '맑음', '3': '구름많음', '4': '흐림' };
const PTY_LABEL = { '1': '비', '2': '비/눈', '3': '눈', '4': '소나기' };

async function fetchKmaRegion(region, baseDate, baseTime) {
  const key = encodeURIComponent(KEYS.kma);
  const url =
    `https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/getVilageFcst` +
    `?serviceKey=${key}&pageNo=1&numOfRows=1000&dataType=JSON&base_date=${baseDate}&base_time=${baseTime}` +
    `&nx=${region.nx}&ny=${region.ny}`;
  const json = await getJson(url);
  const items = json?.response?.body?.items?.item;
  if (!Array.isArray(items) || items.length === 0) throw new Error('기상청 응답에 item 없음');
  const today = baseDate;
  const todayItems = items.filter((it) => String(it.fcstDate) === today);
  const pick = (cat) => todayItems.filter((it) => it.category === cat).sort((a, b) => String(a.fcstTime).localeCompare(String(b.fcstTime)));
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };

  const nowHour = kstParts().hh;
  const temps = pick('TMP')
    .map((it) => ({ hm: String(it.fcstTime), v: num(it.fcstValue) }))
    .filter((x) => x.v !== null);
  let tempNow = null;
  if (temps.length) {
    const next = temps.find((x) => Number(x.hm.slice(0, 2)) >= nowHour) ?? temps[temps.length - 1];
    tempNow = next.v;
  }
  const tmn = num(pick('TMN')[0]?.fcstValue);
  const tmx = num(pick('TMX')[0]?.fcstValue);
  const sky = String(pick('SKY')[0]?.fcstValue ?? ''),
    pty = String(pick('PTY')[0]?.fcstValue ?? '0');
  const pop = pick('POP').map((it) => num(it.fcstValue)).filter((n) => n !== null);

  if (tempNow === null) throw new Error('기상청 기온 값 없음');
  const skyText = pty !== '0' && PTY_LABEL[pty] ? PTY_LABEL[pty] : SKY_LABEL[sky] ?? '맑음';
  return {
    label: region.label,
    sky: skyText,
    tempNow: Math.round(tempNow),
    tempMin: Math.round(tmn ?? tempNow),
    tempMax: Math.round(tmx ?? tempNow),
    rainProb: pop.length ? Math.round(Math.max(...pop)) : 0,
  };
}

async function buildWeather(now) {
  if (!KEYS.kma) {
    console.log('[weather] KMA_SERVICE_KEY 없음 — 섹션 생략');
    return null;
  }
  const { baseDate, baseTime } = kmaBaseDateTime(now);
  const regions = {};
  let consecutiveFailures = 0;
  let skipped = 0;
  for (let i = 0; i < REGIONS.length; i += 1) {
    const r = REGIONS[i];
    try {
      regions[r.code] = await fetchKmaRegion(r, baseDate, baseTime);
      consecutiveFailures = 0;
    } catch (e) {
      consecutiveFailures += 1;
      console.warn(`[weather] ${r.label} 실패: ${errorDetail(e)}`);
      // 조기 감지(v3.2.5): 첫 지역부터 연속 3개 실패 = 러너 연결 이상. 남은 지역을 기다리지 않고 빠져나온다.
      if (Object.keys(regions).length === 0 && consecutiveFailures >= 3) {
        skipped = REGIONS.length - i - 1;
        console.warn(`[weather] 연속 ${consecutiveFailures}개 지역 실패 — 연결 이상으로 판단해 남은 ${skipped}개 지역 건너뜀`);
        break;
      }
    }
    await sleep(120);
  }
  console.log(`[weather] ${Object.keys(regions).length}/${REGIONS.length}개 지역 수집${skipped ? ` (건너뜀 ${skipped})` : ''}`);
  if (Object.keys(regions).length === 0) return null;
  return {
    source: '기상청 단기예보',
    sourceUrl: SOURCE_URLS.kma,
    asOf: `${baseDate.slice(0, 4)}-${baseDate.slice(4, 6)}-${baseDate.slice(6, 8)}T${baseTime.slice(0, 2)}:${baseTime.slice(2, 4)}:00+09:00`,
    issuedAtText: `${Number(baseTime.slice(0, 2))}시 발표`,
    regions,
  };
}

/* ───────────────────────── 한국은행 ECOS ───────────────────────── */

async function fetchEcosSeries(statCode, cycle, start, end, itemCode) {
  if (!KEYS.ecos) return null;
  const key = encodeURIComponent(KEYS.ecos);
  const item = itemCode ? `/${itemCode}` : '';
  const url = `https://ecos.bok.or.kr/api/StatisticSearch/${key}/json/kr/1/200/${statCode}/${cycle}/${start}/${end}${item}`;
  const json = await getJson(url);
  const rows = json?.StatisticSearch?.row;
  if (!json?.StatisticSearch || json.RESULT) {
    throw new Error(json?.RESULT?.MESSAGE || 'ECOS 응답 오류');
  }
  return Array.isArray(rows) ? rows : [];
}

async function buildBaseRate(now) {
  if (!KEYS.ecos) {
    console.log('[baseRate] ECOS_API_KEY 없음 — 섹션 생략');
    return null;
  }
  try {
    const today = kstParts(now);
    const from = kstParts(addDays(now, -90));
    const rows = await fetchEcosSeries('722Y001', 'D', ymdOf(from), ymdOf(today), '0101000');
    const vals = (rows || [])
      .map((r) => ({ time: String(r.TIME || ''), value: Number(r.DATA_VALUE) }))
      .filter((r) => Number.isFinite(r.value) && /^\d{8}$/.test(r.time))
      .sort((a, b) => a.time.localeCompare(b.time));
    if (vals.length === 0) return null;
    const last = vals[vals.length - 1];
    return {
      value: last.value,
      unit: '%',
      asOf: `${last.time.slice(0, 4)}-${last.time.slice(4, 6)}-${last.time.slice(6, 8)}`,
      source: '한국은행 ECOS',
      sourceUrl: SOURCE_URLS.ecos,
    };
  } catch (e) {
    console.warn(`[baseRate] 실패: ${errorDetail(e)}`);
    return null;
  }
}

/** ECOS 901Y009(소비자물가지수, 월) — KOSIS 실패 시 교차확인·대체용. */
async function buildCpiFromEcos(now) {
  if (!KEYS.ecos) return null;
  try {
    const p = kstParts(now);
    const end = `${p.y}${pad2(p.m)}`;
    const startDate = addDays(now, -31 * 15);
    const sp = kstParts(startDate);
    const start = `${sp.y}${pad2(sp.m)}`;
    const rows = await fetchEcosSeries('901Y009', 'M', start, end, '0');
    const vals = (rows || [])
      .map((r) => ({ time: String(r.TIME || ''), name: String(r.ITEM_NAME1 || ''), value: Number(r.DATA_VALUE) }))
      .filter((r) => Number.isFinite(r.value) && /^\d{6}$/.test(r.time));
    if (vals.length === 0) return null;
    // 전년동월비 항목이 직접 있으면 그대로 쓴다.
    const yoy = vals.filter((r) => /전년\s*동월/.test(r.name)).sort((a, b) => a.time.localeCompare(b.time));
    if (yoy.length > 0) {
      const last = yoy[yoy.length - 1];
      return { value: last.value, asOf: `${last.time.slice(0, 4)}-${last.time.slice(4, 6)}`, source: '한국은행 ECOS', sourceUrl: SOURCE_URLS.ecos };
    }
    // 지수만 있으면 전년 동월 대비로 계산한다.
    const byTime = new Map(vals.map((r) => [r.time, r.value]));
    const latest = vals.sort((a, b) => a.time.localeCompare(b.time)).pop();
    if (!latest) return null;
    const prevTime = `${Number(latest.time.slice(0, 4)) - 1}${latest.time.slice(4)}`;
    const prev = byTime.get(prevTime);
    if (prev === undefined || prev === 0) return null;
    const yoyPct = Math.round(((latest.value / prev - 1) * 100 + Number.EPSILON) * 10) / 10;
    return { value: yoyPct, asOf: `${latest.time.slice(0, 4)}-${latest.time.slice(4, 6)}`, source: '한국은행 ECOS', sourceUrl: SOURCE_URLS.ecos };
  } catch (e) {
    console.warn(`[cpi/ECOS] 실패: ${errorDetail(e)}`);
    return null;
  }
}

/* ───────────────────────── KOSIS 소비자물가 ───────────────────────── */

async function fetchKosisTable(tblId, startYM, endYM) {
  const key = encodeURIComponent(KEYS.kosis);
  const url =
    `https://kosis.kr/openapi/Param/statisticsParameterData.do?method=getList&apiKey=${key}` +
    `&itmId=ALL&objL1=ALL&prdSe=M&startPrdDe=${startYM}&endPrdDe=${endYM}&tblId=${tblId}&orgId=101&format=json&jsonVD=OK`;
  // KOSIS 응답은 키에 따옴표가 없는 JS 객체 표기({TBL_ID:"..."})라 JSON.parse로는 그대로 파싱되지 않는다.
  // 키만 따옴표로 감싸 정규 JSON으로 파싱한다. (오류 응답 {err:"30",...}도 같은 규칙으로 읽힌다)
  // KOSIS 응답은 비표준 JSON이라 getJson을 쓰지 않고, 같은 지수 백오프 재시도만 따로 적용한다(v3.2.5).
  const attempts = 1 + RETRY_DELAYS_MS.length;
  let text = '';
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetch(url, { signal: controller.signal, headers: { 'user-agent': 'jangsa-fortune-brief/1.0' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      text = await res.text();
      lastError = null;
      break;
    } catch (e) {
      lastError = e;
      if (attempt === attempts - 1) break;
      const delay = RETRY_DELAYS_MS[attempt] ?? 3000;
      console.warn(`[cpi/KOSIS] ${tblId} 재시도 ${attempt + 1}/${attempts - 1} (${delay}ms 후): ${errorDetail(e)}`);
      await sleep(delay);
    } finally {
      clearTimeout(timer);
    }
  }
  if (lastError) throw lastError;
  if (!text || !text.trim()) return [];
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = JSON.parse(text.replace(/([{,])\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":'));
  }
  if (Array.isArray(json)) return json;
  if (json && typeof json === 'object' && Array.isArray(json.row)) return json.row;
  return [];
}

async function buildCpiFromKosis(now) {
  if (!KEYS.kosis) return null;
  const p = kstParts(now);
  const endYM = `${p.y}${pad2(p.m)}`;
  const prevYear = p.y - 1;
  const startYM = `${prevYear}${pad2(Math.max(1, p.m - 2))}`;
  // 2025년 기준 개편으로 통계표 ID가 바뀌었다 — 신 ID 우선, 구 ID 대체.
  const candidates = ['DT_1M25041', 'DT_1J22042', 'DT_1M25003', 'DT_1J22003'];
  for (const tblId of candidates) {
    try {
      const rows = await fetchKosisTable(tblId, startYM, endYM);
      const parsed = rows
        .map((r) => ({
          time: String(r.PRD_DE || ''),
          itm: String(r.ITM_NM || ''),
          c1: String(r.C1_NM || ''),
          value: Number(String(r.DT ?? '').replace(/,/g, '')),
        }))
        .filter((r) => Number.isFinite(r.value) && /^\d{6}$/.test(r.time));
      if (parsed.length === 0) continue;

      // ① 전년동월비(등락률) 항목이 있으면 그대로 사용
      const yoyRows = parsed
        .filter((r) => /전년\s*동월/.test(r.itm) || /전년\s*동월/.test(r.c1))
        .sort((a, b) => a.time.localeCompare(b.time));
      if (yoyRows.length > 0) {
        const best =
          yoyRows.find((r) => /총지수|전국/.test(`${r.itm} ${r.c1}`) && r.time === yoyRows[yoyRows.length - 1].time) ??
          yoyRows[yoyRows.length - 1];
        return {
          value: Math.round(best.value * 10) / 10,
          asOf: `${best.time.slice(0, 4)}-${best.time.slice(4, 6)}`,
          source: '통계청 KOSIS',
          sourceUrl: SOURCE_URLS.kosis,
          tableId: tblId,
        };
      }

      // ② 지수 표만 있으면 전년 동월 대비로 계산
      const idxRows = parsed.filter((r) => /총지수|전국/.test(`${r.itm} ${r.c1}`));
      const pool = idxRows.length ? idxRows : parsed;
      const latest = pool.sort((a, b) => a.time.localeCompare(b.time)).pop();
      if (!latest) continue;
      const prevTime = `${Number(latest.time.slice(0, 4)) - 1}${latest.time.slice(4)}`;
      const prev = pool.find((r) => r.time === prevTime);
      if (!prev || prev.value === 0) continue;
      const yoyPct = Math.round(((latest.value / prev.value - 1) * 100 + Number.EPSILON) * 10) / 10;
      return {
        value: yoyPct,
        asOf: `${latest.time.slice(0, 4)}-${latest.time.slice(4, 6)}`,
        source: '통계청 KOSIS',
        sourceUrl: SOURCE_URLS.kosis,
        tableId: tblId,
      };
    } catch (e) {
      console.warn(`[cpi/KOSIS] ${tblId} 실패: ${errorDetail(e)}`);
    }
  }
  return null;
}

/* ───────────────────────── 원/달러 환율 ───────────────────────── */

function prevBusinessDay(p) {
  let d = addDays(new Date(Date.UTC(p.y, p.m - 1, p.d)), 0);
  for (let i = 0; i < 7; i += 1) {
    const k = kstParts(d);
    if (k.dow !== 0 && k.dow !== 6) return k;
    d = addDays(d, -1);
  }
  return p;
}

async function fetchKexim(now) {
  if (!KEYS.kexim) return null;
  const p = kstParts(now);
  // 당일 11시 전·주말이면 직전 영업일
  let cursor = p;
  const before11 = p.hh < 11;
  if (before11 || p.dow === 0 || p.dow === 6) cursor = prevBusinessDay(cursor);
  for (let i = 0; i < 8; i += 1) {
    try {
      const url = `https://oapi.koreaexim.go.kr/site/program/financial/exchangeJSON?authkey=${encodeURIComponent(KEYS.kexim)}&searchdate=${ymdOf(cursor)}&data=AP01`;
      const json = await getJson(url);
      if (Array.isArray(json) && json.length > 0) {
        const usd = json.find((r) => String(r.cur_unit || '').replace(/\s/g, '').toUpperCase() === 'USD');
        if (usd) {
          const value = Number(String(usd.deal_bas_r || '').replace(/,/g, ''));
          if (Number.isFinite(value)) {
            return {
              value,
              unit: '원',
              pair: 'USD/KRW',
              asOf: `${ymdOf(cursor).slice(0, 4)}-${ymdOf(cursor).slice(4, 6)}-${ymdOf(cursor).slice(6, 8)}`,
              source: '한국수출입은행',
              sourceUrl: SOURCE_URLS.kexim,
              fetchSource: 'kexim',
            };
          }
        }
      }
    } catch (e) {
      console.warn(`[fx] KEXIM ${ymdOf(cursor)} 실패: ${errorDetail(e)}`);
      break;
    }
    cursor = prevBusinessDay(kstParts(addDays(new Date(Date.UTC(cursor.y, cursor.m - 1, cursor.d)), -1)));
  }
  return null;
}

async function fetchFrankfurter() {
  try {
    const json = await getJson('https://api.frankfurter.dev/v1/latest?base=USD&symbols=KRW');
    const krw = Number(json?.rates?.KRW);
    if (!Number.isFinite(krw)) return null;
    return {
      value: Math.round(krw * 10) / 10,
      unit: '원',
      pair: 'USD/KRW',
      asOf: typeof json?.date === 'string' ? json.date : isoDateOf(kstParts()),
      source: 'Frankfurter(ECB)',
      sourceUrl: 'https://frankfurter.dev/',
      fetchSource: 'frankfurter',
    };
  } catch (e) {
    console.warn(`[fx] Frankfurter 백업 실패: ${errorDetail(e)}`);
    return null;
  }
}

/* ───────────────────────── (선택) 소상공인 소식 ───────────────────────── */

async function buildBizinfo() {
  if (!KEYS.bizinfo) return [];
  try {
    const url = `https://www.bizinfo.go.kr/uss/rss/bizinfoApi.do?crtfcKey=${encodeURIComponent(KEYS.bizinfo)}&dataType=json&searchCnt=3`;
    const json = await getJson(url);
    const items = json?.jsonArray ?? json?.items ?? [];
    return (Array.isArray(items) ? items : []).slice(0, 3).map((it) => ({
      kind: 'policy',
      title: String(it.titl || it.title || '').replace(/<[^>]+>/g, '').trim(),
      publisher: String(it.author || it.reqstInsttNm || '기업마당').trim(),
      date: String(it.pubDate || it.reqstBeginDe || '').slice(0, 10),
      url: String(it.link || it.detailUrl || SOURCE_URLS.bizinfo),
    }));
  } catch (e) {
    console.warn(`[bizinfo] 실패: ${errorDetail(e)}`);
    return [];
  }
}

async function buildKculture() {
  if (!KEYS.kculture) return [];
  try {
    const url = `https://apis.data.go.kr/1371000/policyNewsService/policyNewsList?serviceKey=${encodeURIComponent(KEYS.kculture)}&pageNo=1&numOfRows=2&type=json`;
    const json = await getJson(url);
    const items = json?.response?.body?.items?.item ?? json?.response?.body?.items ?? [];
    return (Array.isArray(items) ? items : [items]).filter(Boolean).slice(0, 2).map((it) => ({
      kind: 'policy',
      title: String(it.title || '').trim(),
      publisher: String(it.pressNm || it.deptNm || '정책브리핑').trim(),
      date: String(it.regDt || it.pubDt || '').slice(0, 10),
      url: String(it.originUrl || it.url || SOURCE_URLS.kculture),
    }));
  } catch (e) {
    console.warn(`[kculture] 실패: ${errorDetail(e)}`);
    return [];
  }
}

/* ───────────────────────── 스키마 검증 ───────────────────────── */

function isValidYmd(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function validateBrief(brief) {
  const errs = [];
  if (brief.schemaVersion !== 1) errs.push('schemaVersion');
  if (!isValidYmd(brief.date)) errs.push('date');
  if (typeof brief.generatedAt !== 'string') errs.push('generatedAt');
  if (brief.weather) {
    const regs = brief.weather.regions || {};
    if (Object.keys(regs).length === 0) errs.push('weather.regions empty');
    for (const [k, r] of Object.entries(regs)) {
      if (typeof r.sky !== 'string' || !Number.isFinite(r.tempNow)) errs.push(`weather.${k}`);
    }
  }
  for (const key of ['baseRate', 'exchangeRate', 'cpi']) {
    if (brief[key] && (!Number.isFinite(brief[key].value) || typeof brief[key].asOf !== 'string' || !brief[key].sourceUrl)) {
      errs.push(key);
    }
  }
  if (!brief.weather && !brief.baseRate && !brief.exchangeRate && !brief.cpi) errs.push('no sections');
  return errs;
}

/* ───────────────────────── 조립 ───────────────────────── */

async function main() {
  const now = new Date();
  const today = isoDateOf(kstParts(now));
  console.log(`[brief] 시작 ${today} (KST) — keys: kma=${!!KEYS.kma} ecos=${!!KEYS.ecos} kexim=${!!KEYS.kexim} kosis=${!!KEYS.kosis} bizinfo=${!!KEYS.bizinfo} kculture=${!!KEYS.kculture}`);

  const [weather, baseRate, cpiKosis, cpiEcos, fxKexim, fxBackup, biz, kc] = [
    await buildWeather(now),
    await buildBaseRate(now),
    await buildCpiFromKosis(now),
    await buildCpiFromEcos(now),
    await fetchKexim(now),
    null,
    await buildBizinfo(),
    await buildKculture(),
  ];
  // 환율: 수출입은행 우선, 실패 시 Frankfurter 백업
  let exchangeRate = fxKexim;
  if (!exchangeRate) exchangeRate = await fetchFrankfurter();
  // CPI: KOSIS 우선, 실패 시 ECOS 계산값
  let cpi = cpiKosis;
  if (!cpi) cpi = cpiEcos;

  const brief = {
    schemaVersion: 1,
    date: today,
    generatedAt: new Date().toISOString(),
    asOf: today,
    defaultRegion: 'seoul',
  };
  if (weather) brief.weather = weather;
  if (baseRate) brief.baseRate = baseRate;
  if (exchangeRate) {
    const { fetchSource, ...rest } = exchangeRate;
    brief.exchangeRate = rest;
    if (fetchSource === 'frankfurter') brief.exchangeRate.fetchSource = 'frankfurter';
  }
  if (cpi) {
    const { tableId, ...rest } = cpi;
    brief.cpi = { ...rest, ...(tableId ? { tableId } : {}) };
  }
  if (baseRate || cpi) brief.ecosChecked = true;
  const sources = [...biz, ...kc].filter((s) => s.title && s.url);
  if (sources.length) brief.sources = sources;
  if (cpiKosis && cpiEcos) brief.cpiCrossCheck = { kosis: cpiKosis.value, ecos: cpiEcos.value };

  const errs = validateBrief(brief);
  if (errs.length > 0) {
    console.error(`[brief] 검증 실패: ${errs.join(', ')} — 이전 파일을 유지합니다.`);
    process.exitCode = 1;
    return;
  }

  console.log(`[brief] 섹션: weather=${weather ? Object.keys(weather.regions).length + '개 지역' : '생략'} baseRate=${brief.baseRate?.value ?? '생략'} cpi=${brief.cpi?.value ?? '생략'} exchangeRate=${brief.exchangeRate?.value ?? '생략'} sources=${sources.length}`);
  const partial = !weather || Object.keys(weather.regions).length < REGIONS.length || !brief.baseRate || !brief.exchangeRate || !brief.cpi;
  console.log(`[brief] 상태: ${partial ? '부분 누락(PARTIAL)' : '완전(COMPLETE)'}${weather ? '' : ' — weather 없음'}${brief.cpi ? '' : ' — cpi 없음'}${brief.exchangeRate ? '' : ' — exchangeRate 없음'}${brief.baseRate ? '' : ' — baseRate 없음'}`);

  if (DRY_RUN) {
    console.log(JSON.stringify(brief, null, 2));
    return;
  }

  fs.mkdirSync(path.join(OUT_DIR, 'history'), { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'daily-brief.json'), JSON.stringify(brief, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, 'history', `${today}.json`), JSON.stringify(brief, null, 2) + '\n', 'utf8');

  // history는 최근 30일만 남긴다.
  const files = fs.readdirSync(path.join(OUT_DIR, 'history')).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  while (files.length > 30) {
    const drop = files.shift();
    if (drop) fs.unlinkSync(path.join(OUT_DIR, 'history', drop));
  }
  console.log(`[brief] 저장 완료 → ${path.join(OUT_DIR, 'daily-brief.json')}`);
}

main().catch((e) => {
  console.error(`[brief] 예기치 못한 오류 — 이전 파일 유지: ${errorDetail(e)}`);
  process.exitCode = 1;
});
