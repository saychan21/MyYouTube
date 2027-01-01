# MyYouTube

- 화면: `index.html` → GitHub Pages (https://saychan21.github.io/MyYouTube/)
- 서버: `worker.js` → Cloudflare Worker `my-yt-search-api`
- `main`에 올리면 화면과 서버가 모두 자동 배포된다. 실제 서비스가 바뀌는 푸시는 먼저 사용자에게 확인받는다.
- 작업이 끝나도 채팅을 보관할지 묻지 않는다. (사용자 요청)
- 사용자는 개발자가 아니다. 직접 눌러야 하는 것만 한 번에 하나씩 쉬운 한국어로 안내한다.

## 명령
- `npm test`: 서버 테스트 (Cloudflare 빌드에서도 실행)
- `npm run check`: 배포 없이 설정과 빌드 확인

## 지킬 것
- 공개 저장소다. `SESSION_SECRET`, `YT_API_KEY`, `yts1.` 토큰을 커밋하지 않는다.
- `wrangler.jsonc`의 `keep_vars`와 `kv_namespaces`를 지우지 않는다. 대시보드 변수와 KV 연결이 사라진다.
- 외부 문자열을 `innerHTML`에 넣을 때는 `escapeHtml()`을 거친다. 세션 토큰이 localStorage에 있다.
- 새 API가 필요한 화면 변경은 서버를 먼저 배포하고 화면을 나중에 올린다.
- 즐겨찾기와 검색어 기록은 항목마다 KV 키를 따로 쓴다. 배열 하나로 합치면 서로 덮어쓴다.
- KV 메타데이터는 1,024바이트, Worker 외부 호출은 요청당 50회까지다.

## 레시피 추가 (`recipes/`)
- 사용자가 사진과 내용을 주면 `recipes/recipes.json`에 항목을 추가하고, 사진은 `recipes/<id>.jpg`로 넣는다. 입력 화면은 없다.
- 사진은 4:3, 긴 변 1,600px 이하, 500KB 미만으로 줄이고 촬영 정보(위치 등)를 지운다. `npm test`가 확인한다.
- 이 폴더는 로그인과 상관없이 누구나 볼 수 있다. 얼굴, 주소 같은 개인정보나 다른 사이트에서 가져온 사진은 올리기 전에 사용자에게 확인한다.
- 사용자가 주지 않은 분량이나 조리법을 채워 넣었으면 어디를 채웠는지 알린다.
