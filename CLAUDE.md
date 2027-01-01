# MyYouTube

- 화면: `index.html` → GitHub Pages (https://saychan21.github.io/MyYouTube/)
- 서버: `worker.js` → Cloudflare Worker `my-yt-search-api`
- `main`에 올리면 화면과 서버가 모두 자동 배포된다. 사용자가 요청한 변경은 테스트를 통과하면 묻지 않고 바로 배포한다. 질문("가능해?" 등)에는 답만 하고 만들지 않는다. 요청하지 않은 변경, 데이터 삭제, 비용이나 공개 범위가 달라지는 일은 먼저 확인받는다.
- 작업이 끝나도 채팅을 보관할지 묻지 않는다.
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
