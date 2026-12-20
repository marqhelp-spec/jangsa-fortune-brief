# jangsa-fortune-brief

**오늘의 장사운 v3.2.2 — 「오늘의 참고 지표」 정적 JSON 배포 전용 공개 저장소**

런타임 서버 0 · 0원 구조예요. GitHub Actions가 하루 2번 공공기관 데이터를 받아 정적 JSON으로 커밋하면, 앱은 GitHub Pages CDN에서 JSON 1회(GET)만 읽어요. 개인정보·시크릿(API 키)은 앱 번들에 들어가지 않고 GitHub Actions Secrets에만 존재해요.

## 배포 URL

| 용도 | URL |
|---|---|
| 앱 로더 (`VITE_DAILY_BRIEF_URL`) | `https://marqhelp-spec.github.io/jangsa-fortune-brief/daily-brief.json` |
| 일별 스냅샷 (최근 30일) | `https://marqhelp-spec.github.io/jangsa-fortune-brief/history/YYYY-MM-DD.json` |
| jsDelivr 미러 (선택) | `https://cdn.jsdelivr.net/gh/marqhelp-spec/jangsa-fortune-brief@main/daily-brief.json` |

- GitHub Pages Source: **`main` 브랜치 / `/ (root)`**
- 공개 파일이므로 `Access-Control-Allow-Origin: *`(GitHub Pages 기본)로 앱에서 쿠키 없이 GET 1회 요청 가능.

## 저장소 구조

```
daily-brief.json            오늘의 참고 지표 (앱이 읽는 파일)
history/YYYY-MM-DD.json     최근 30일 스냅샷 (자동 정리)
_headers                    Cloudflare Pages / Netlify용 캐시·CORS 헤더 템플릿 (GitHub Pages에서는 무시됨)
.nojekyll                   GitHub Pages Jekyll 처리 비활성화
.github/workflows/daily-brief.yml   수집·커밋 워크플로 (UTC 21:10 · UTC 02:40 · workflow_dispatch)
scripts/build-daily-brief.mjs       수집 스크립트 (Node 20, 의존성 0)
package.json                로컬 실행용 스크립트 정의
.env.example                필요한 Secrets 이름만 기록 (값 없음)
```

> 앱 소스의 `daily-brief/daily-brief.json` 경로와 달리, 이 저장소는 **루트에 `daily-brief.json`**을 둬서 Pages URL이 문서 기준 주소(`.../jangsa-fortune-brief/daily-brief.json`)와 정확히 일치하도록 했어요. 워크플로는 `node scripts/build-daily-brief.mjs --out .`로 실행하고 `daily-brief.json`·`history`를 커밋해요.

## 수집 항목

| 섹션 | 데이터 | 환경변수 (GitHub Secrets) | 비고 |
|---|---|---|---|
| `weather` | 기상청 단기예보 (17개 시/도) | `KMA_SERVICE_KEY` | 공공데이터포털 15084084 |
| `baseRate` | 한국은행 기준금리 (ECOS 722Y001) | `ECOS_API_KEY` | 일 10,000회 |
| `cpi` | 소비자물가 전년동월비 (KOSIS → ECOS 901Y009 대체) | `KOSIS_API_KEY` / `ECOS_API_KEY` | 2025년 기준 개편으로 통계표 ID 후보 순차 시도 |
| `exchangeRate` | 원/달러 매매기준율 (한국수출입은행 AP01 → Frankfurter(ECB) 백업) | `KEXIM_AUTH_KEY` | 실패 시 키 없는 Frankfurter 자동 백업 |
| `sources` *(선택)* | 기업마당 · 정책브리핑 소식 | `BIZINFO_KEY` / `KCULTURE_KEY` | 실패해도 나머지 섹션 정상 |

- 실패한 섹션은 **키 자체를 생략(omit)**, 전체 실패 시 이전 `daily-brief.json`을 덮어쓰지 않음.
- `ECOS 731Y001`(원/달러, 서울외국환중개 작성)은 상업 이용 승인이 필요해 사용하지 않음.

## 운영 설정 체크리스트 (저장소 Settings)

1. **Actions > General > Workflow permissions** → `Read and write permissions` 저장
   (워크플로가 `contents: write`로 커밋·푸시하므로 필요. 개인 계정 신규 저장소 기본값은 read-only)
2. **Pages** → Source: `Deploy from a branch` → `main` / `/ (root)` → Save
3. **Secrets and variables > Actions** → New repository secret
   - 필수: `KMA_SERVICE_KEY`, `ECOS_API_KEY`, `KEXIM_AUTH_KEY`, `KOSIS_API_KEY`
   - 선택: `BIZINFO_KEY`, `KCULTURE_KEY`
4. **첫 검증**: Actions 탭 > `daily-brief` > Run workflow → 로그의 `[brief] 섹션: ...` 확인 →
   `daily-brief.json` 갱신 확인 → Pages URL 브라우저로 200 확인

> 공개 저장소는 60일간 활동이 없으면 스케줄이 비활성화될 수 있어요. 이 워크플로는 하루 2회(변경 시에만 커밋) 실행돼 활동이 유지되고, 오래 변동이 없으면 수동 `workflow_dispatch` 1회로 깨워 두면 돼요.

## 로컬 실행

```bash
# 키 없이: Frankfurter 환율 백업만 동작 (나머지 섹션 생략), 파일은 쓰지 않음
node scripts/build-daily-brief.mjs --dry-run

# 키를 환경변수로 주고 실제 파일 생성 (루트에 daily-brief.json · history/ 생성)
KMA_SERVICE_KEY=… ECOS_API_KEY=… KEXIM_AUTH_KEY=… KOSIS_API_KEY=… \
  node scripts/build-daily-brief.mjs --out .
```

## 스키마 (schemaVersion 1)

`{ schemaVersion, date, generatedAt, asOf, defaultRegion, weather?, baseRate?, exchangeRate?, cpi?, sources? }`

- `weather.regions`는 17개 시/도 코드(`seoul`, `busan`, … `jeju`) 키의 객체.
- 앱 검증(`isValidBrief`): `schemaVersion === 1`, `date` 형식, 섹션별 필수 필드, 4개 핵심 섹션 중 최소 1개.
- 지표는 공공기관이 공표한 참고 정보이며 장사운 점수 산식과 인과관계가 없어요.

---

원본 앱: **오늘의 장사운** v3.2.2 (토스 미니앱) · 설정 안내: `daily-brief-setup.md`
