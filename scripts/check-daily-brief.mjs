#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * daily-brief.json 완전성 조기 감지 (v3.2.5 · 2026-12-25)
 *
 *   GitHub Actions 에서 build-daily-brief.mjs 다음에 실행된다.
 *   · 오늘(KST) 날짜인지, 날씨 17개 시/도가 모두 있는지, 기준금리·환율·CPI 가 있는지 확인한다.
 *   · $GITHUB_OUTPUT 에 complete / missing / date / weather / sections 를 남긴다.
 *   · 누락이 있으면 ::warning 주석과 잡 요약(GITHUB_STEP_SUMMARY)을 남긴다.
 *   · 종료 코드 0 (실패 여부는 워크플로의 'Fail on missing sections' 단계가 판단한다).
 *
 * 사용: node scripts/check-daily-brief.mjs [--file daily-brief.json] [--min-regions 17]
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const fileIdx = args.indexOf('--file');
const minIdx = args.indexOf('--min-regions');
const FILE = path.resolve(fileIdx >= 0 && args[fileIdx + 1] ? args[fileIdx + 1] : 'daily-brief.json');
const EXPECTED_REGIONS = minIdx >= 0 && args[minIdx + 1] ? Number(args[minIdx + 1]) : 17;

const pad2 = (n) => (n < 10 ? `0${n}` : String(n));
const kst = new Date(Date.now() + 9 * 60 * 60 * 1000);
const today = `${kst.getUTCFullYear()}-${pad2(kst.getUTCMonth() + 1)}-${pad2(kst.getUTCDate())}`;

let data = null;
let readError = null;
try {
  data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
} catch (e) {
  readError = e.message;
}

const missing = [];
let weatherCount = 0;
let sections = 0;

if (!data) {
  missing.push(`파일 없음/파싱 실패(${path.basename(FILE)}: ${readError})`);
} else {
  if (data.date !== today) missing.push(`date=${data.date ?? '없음'} (오늘 ${today})`);
  const regions = data.weather && data.weather.regions ? Object.keys(data.weather.regions) : [];
  weatherCount = regions.length;
  if (weatherCount < EXPECTED_REGIONS) missing.push(`weather=${weatherCount}/${EXPECTED_REGIONS}`);
  if (!data.baseRate) missing.push('baseRate 없음');
  if (!data.exchangeRate) missing.push('exchangeRate 없음');
  if (!data.cpi) missing.push('cpi 없음');
  sections = [Boolean(data.weather && weatherCount > 0), Boolean(data.baseRate), Boolean(data.exchangeRate), Boolean(data.cpi)].filter(Boolean).length;
  if (data.exchangeRate && data.exchangeRate.source) console.log(`[check] exchangeRate 출처: ${data.exchangeRate.source}`);
  if (data.cpi && data.cpi.source) console.log(`[check] cpi 출처: ${data.cpi.source}`);
  if (!data.cpiCrossCheck) console.log('[check] 참고: cpiCrossCheck 없음(KOSIS 실패로 ECOS 대체값일 수 있음)');
  if (!data.weather && data.date === today) console.log('[check] 참고: weather 섹션 없음');
}

const complete = missing.length === 0;
const missingText = missing.join('; ');

console.log(
  `[check] ${complete ? 'COMPLETE' : 'PARTIAL'} — date=${data?.date ?? '없음'} (오늘 ${today}) weather=${weatherCount}/${EXPECTED_REGIONS} sections=${sections}/4` +
    (missing.length ? ` 누락: ${missingText}` : ''),
);

const outputs = {
  complete: complete ? 'true' : 'false',
  missing: missingText.replace(/[\r\n]+/g, ' '),
  date: String(data?.date ?? ''),
  weather: String(weatherCount),
  sections: String(sections),
};
if (process.env.GITHUB_OUTPUT) {
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${v}`);
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`, 'utf8');
}

if (process.env.GITHUB_STEP_SUMMARY) {
  const md = [
    '### daily-brief 수집 결과',
    '',
    `- 상태: ${complete ? 'COMPLETE' : '**PARTIAL**'}`,
    `- 날짜: ${data?.date ?? '없음'} (오늘 ${today})`,
    `- 날씨: ${weatherCount}/${EXPECTED_REGIONS}개 시/도`,
    `- 섹션: ${sections}/4`,
    `- 누락: ${missing.length ? missingText : '없음'}`,
    '',
  ].join('\n');
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md, 'utf8');
}

if (!complete) {
  console.log(`::warning title=참고 지표 부분 누락::${missingText}`);
}
