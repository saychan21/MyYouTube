import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";

const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse("2026-01-01T00:00:00Z");
const ADMIN = "saychan21@gmail.com";
const USER = "user@example.com";
const realFetch = globalThis.fetch;

let env;
let fetchCount;
let google; // 가짜 Google 토큰 → 응답 내용
let failYouTubeVideos;
let searchPages; // 검색어 없는 검색이 돌려줄 페이지별 영상
let searchError;
let failMediumSearch;
let searchCalls;
let player; // 영상별 화면 크기

function fakeKV() {
  const data = new Map();
  return {
    data,
    get: async (k) => data.get(k)?.value ?? null,
    getWithMetadata: async (k) => ({
      value: data.get(k)?.value ?? null,
      metadata: data.get(k)?.metadata ?? null,
    }),
    put: async (k, value, opts = {}) => {
      const size = Buffer.byteLength(JSON.stringify(opts.metadata ?? null));
      assert.ok(size <= 1024, `KV 메타데이터 한도 초과: ${size}바이트`);
      data.set(k, { value, metadata: opts.metadata, ttl: opts.expirationTtl });
    },
    delete: async (k) => void data.delete(k),
    // 실제 KV처럼 여러 페이지로 나눠 돌려줍니다.
    list: async ({ prefix, cursor }) => {
      const all = [...data.keys()].filter((k) => k.startsWith(prefix)).sort();
      const from = Number(cursor || 0);
      const done = from + 2 >= all.length;
      return {
        keys: all.slice(from, from + 2).map((name) => ({ name, metadata: data.get(name).metadata })),
        list_complete: done,
        ...(done ? {} : { cursor: String(from + 2) }),
      };
    },
  };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

async function fakeFetch(input) {
  fetchCount += 1;
  const url = new URL(String(input));
  if (url.hostname === "oauth2.googleapis.com") {
    const info = google[url.searchParams.get("id_token")];
    return info ? json(info) : json({ error: "invalid_token" }, 400);
  }
  const ids = (url.searchParams.get("id") || "").split(",");
  switch (url.pathname) {
    case "/youtube/v3/search":
      if (searchError) return json({ error: { errors: [{ reason: searchError }] } }, 403);
      if (searchPages) {
        if (searchPages.byTopic) {
          const key = url.searchParams.get("q") ? "economy" : url.searchParams.get("videoCategoryId") ? "news" : "all";
          const list = searchPages.byTopic[key];
          return list ? json({ items: list.map((v) => ({ id: { videoId: v.id } })) }) : json({}, 500);
        }
        const n = Number(url.searchParams.get("pageToken") || 0);
        return json({
          items: searchPages[n].map((v) => ({ id: { videoId: v.id } })),
          ...(searchPages[n + 1] ? { nextPageToken: String(n + 1) } : {}),
        });
      }
      if (failMediumSearch && url.searchParams.get("videoDuration")) return json({}, 500);
      searchCalls.push(Object.fromEntries(url.searchParams));
      return json({ items: ["aaaaaaaaaaa", url.searchParams.get("videoDuration") ? "ccccccccccc" : "bbbbbbbbbbb"].map((videoId) => ({ id: { videoId } })) });
    case "/youtube/v3/videos":
      if (failYouTubeVideos) return json({}, 500);
      if (url.searchParams.get("chart")) return json({ items: [trendItem({ id: "chart000001" })] });
      if (searchPages) return json({ items: ids.map((id) => trendItem((searchPages.byTopic ? Object.values(searchPages.byTopic) : searchPages).flat().find((v) => v?.id === id))) });
      return json({
        items: ids.map((id, i) => ({
          id,
          snippet: { title: `영상 ${id}`, channelId: channelId(1), publishedAt: "2025-12-30T00:00:00Z" },
          statistics: { viewCount: String(1000 + i), likeCount: "10" },
          contentDetails: { duration: id === "bbbbbbbbbbb" ? "PT45S" : player[id] ? "PT2M42S" : "PT10M" },
          player: player[id],
        })),
      });
    case "/youtube/v3/channels":
      return json({ items: ids.map((id) => ({ id, snippet: { description: id === channelId(7) ? "AI로 만든 노래를 올립니다" : "" }, statistics: { subscriberCount: "500" } })) });
    case "/youtube/v3/playlistItems": {
      const tail = url.searchParams.get("playlistId").slice(-3);
      return json({
        items: Array.from({ length: 15 }, (_, i) => ({
          contentDetails: { videoId: `vid${tail}${String(i).padStart(5, "0")}` },
        })),
      });
    }
  }
  throw new Error(`예상하지 못한 호출: ${url}`);
}

const trendItem = ({ id, title = "제목", hoursAgo = 10, views = 1000, categoryId = "22", comments = 100, ...more }) => ({
  id,
  snippet: { title, categoryId, channelId: channelId(1), ...more, publishedAt: new Date(START - hoursAgo * 3600000).toISOString() },
  statistics: { viewCount: String(views), ...(comments === null ? {} : { commentCount: String(comments) }) },
  contentDetails: { duration: "PT5M" },
});

const channelId = (n) => `UC${String(n).padStart(22, "0")}`;

async function call(path, { token, method = "GET", body } = {}) {
  const waits = [];
  const res = await worker.fetch(
    new Request(`https://worker.test${path}`, {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    env,
    { waitUntil: (p) => waits.push(p) }
  );
  await Promise.all(waits);
  return { status: res.status, body: await res.json() };
}

async function login(googleToken) {
  const { status, body } = await call("/auth/check", { token: googleToken });
  assert.equal(status, 200);
  assert.match(body.sessionToken, /^yts1\./);
  return body.sessionToken;
}

beforeEach(() => {
  mock.timers.enable({ apis: ["Date"], now: START });
  mock.method(console, "error", () => {});
  globalThis.fetch = fakeFetch;
  fetchCount = 0;
  failYouTubeVideos = false;
  searchPages = null;
  searchError = null;
  failMediumSearch = false;
  searchCalls = [];
  player = {};
  const info = (email, extra) => ({ email, email_verified: "true", aud: "client-id", ...extra });
  google = {
    "g-admin": info(ADMIN),
    "g-user": info(USER),
    "g-stranger": info("stranger@example.com"),
    "g-unverified": info(USER, { email_verified: "false" }),
    "g-other-app": info(USER, { aud: "other-client" }),
  };
  env = {
    ALLOWED_EMAILS: USER,
    GOOGLE_CLIENT_ID: "client-id",
    YT_API_KEY: "test-key",
    SESSION_SECRET: "test-only-secret-".repeat(3),
    ALLOWED_USERS_KV: fakeKV(),
  };
});

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
  globalThis.fetch = realFetch;
});

test("허용되지 않은 로그인은 거부한다", async () => {
  assert.equal((await call("/auth/check")).status, 401);
  assert.equal((await call("/auth/check", { token: "unknown" })).status, 401);
  assert.equal((await call("/auth/check", { token: "g-other-app" })).status, 401);
  assert.equal((await call("/auth/check", { token: "g-stranger" })).status, 403);
  assert.equal((await call("/auth/check", { token: "g-unverified" })).status, 403);
});

test("Google 토큰이 만료돼도 로그인이 유지되고 접속할 때마다 연장된다", async () => {
  const first = await login("g-user");
  google = {};
  mock.timers.setTime(START + 29 * DAY);
  const second = await login(first);
  mock.timers.setTime(START + 58 * DAY);
  assert.equal((await call("/auth/check", { token: first })).status, 401);
  assert.equal((await call("/auth/check", { token: second })).status, 200);
});

test("30일 넘게 접속하지 않으면 만료된다", async () => {
  const token = await login("g-user");
  mock.timers.setTime(START + 30 * DAY + 1);
  assert.equal((await call("/auth/check", { token })).status, 401);
});

test("위조한 세션 토큰을 거부한다", async () => {
  const [prefix, , sig] = (await login("g-user")).split(".");
  const payload = Buffer.from(JSON.stringify({ email: ADMIN, exp: START + DAY })).toString("base64url");
  assert.equal((await call("/auth/check", { token: `${prefix}.${payload}.${sig}` })).status, 401);
});

test("계정 관리는 관리자만 가능하고, 삭제된 계정은 바로 차단된다", async () => {
  const admin = await login("g-admin");
  const user = await login("g-user");
  assert.equal((await call("/auth/users", { token: user })).status, 403);
  const opts = { token: admin, method: "DELETE" };
  assert.equal((await call("/auth/users", { ...opts, body: { email: ADMIN } })).status, 400);
  assert.equal((await call("/auth/users", { ...opts, body: { email: USER } })).status, 200);
  assert.equal((await call("/api/library", { token: user })).status, 403);
});

test("즐겨찾기는 계정별로 분리되고 저장·삭제된다", async () => {
  const admin = await login("g-admin");
  const user = await login("g-user");
  const ids = ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc"];
  for (const id of ids) {
    const body = { id, title: "가".repeat(300), channel: "나".repeat(100), channelId: channelId(1), views: 5 };
    assert.equal((await call("/api/favorites", { token: user, method: "POST", body })).status, 200);
  }
  const saved = async (token) => (await call("/api/library", { token })).body.favorites.map((f) => f.id);
  assert.deepEqual(await saved(user), ids);
  assert.deepEqual(await saved(admin), []);
  await call("/api/favorites", { token: user, method: "DELETE", body: { id: ids[0] } });
  assert.deepEqual(await saved(user), ids.slice(1));
  const bad = { token: user, method: "POST", body: { id: "<script>" } };
  assert.equal((await call("/api/favorites", bad)).status, 400);
});

test("검색하면 결과와 함께 검색어가 기록되고 지울 수 있다", async () => {
  const token = await login("g-user");
  const path = `/api/search?q=${encodeURIComponent("중학교 수학")}`;
  const { status, body } = await call(path, { token });
  assert.equal(status, 200);
  assert.equal(body.searches, 2);
  assert.deepEqual(body.videos.map((v) => [v.id, v.is_shorts, v.subscribers]), [
    ["aaaaaaaaaaa", false, 500],
    ["ccccccccccc", false, 500],
    ["bbbbbbbbbbb", true, 500],
  ]);
  assert.deepEqual(searchCalls.map((c) => [c.order, c.maxResults, c.videoDuration]), [
    ["relevance", "50", undefined],
    ["relevance", "50", "medium"],
  ]);
  await call(path, { token });
  const history = async () => (await call("/api/library", { token })).body.history;
  assert.deepEqual((await history()).map(({ q, n }) => ({ q, n })), [{ q: "중학교 수학", n: 2 }]);
  await call("/api/history", { token, method: "DELETE", body: { q: "중학교 수학" } });
  assert.deepEqual(await history(), []);
});

test("추천순은 구독자 대비와 속도가 높은 영상을 위에 둔다", async () => {
  const token = await login("g-user");
  searchPages = [[
    { id: "low00000001", hoursAgo: 600, views: 3000 },
    { id: "tiny0000001", hoursAgo: 1, views: 900 },
    { id: "best0000001", hoursAgo: 20, views: 50000 },
  ]];
  const { body } = await call("/api/search?q=a&sortBy=recommended", { token });
  assert.deepEqual(body.videos.map((v) => v.id), ["best0000001", "low00000001", "tiny0000001"]);
});

test("같은 검색은 1시간 동안 저장된 결과를 쓴다", async () => {
  const token = await login("g-user");
  const search = async (query) => (await call(`/api/search?${query}`, { token })).body;
  const first = await search("q=AI%20Agent&sortBy=recommended");
  assert.equal(first.searches, 2);

  fetchCount = 0;
  mock.timers.setTime(START + 600000);
  const again = await search("q=ai%20%20agent&sortBy=views&perType=30");
  assert.deepEqual([again.searches, fetchCount], [0, 0]);
  assert.equal(again.fetched_at, first.fetched_at);
  assert.equal(again.videos.length, first.videos.length);
  assert.equal((await call("/api/library", { token })).body.history[0].n, 2); // 검색어 기록은 그대로 셈

  for (const other of ["q=other", "q=ai%20agent&days=90", "q=ai%20agent&sortBy=date"]) {
    assert.equal((await search(other)).searches, 2, other);
  }
  const ttl = [...env.ALLOWED_USERS_KV.data].filter(([k]) => k.startsWith("search:")).map(([, v]) => v.ttl);
  assert.deepEqual(ttl, [3600, 3600, 3600, 3600]);
});

test("새로 가져오기는 저장된 결과를 바꾸고, 새로고침은 검색어 기록을 늘리지 않는다", async () => {
  const token = await login("g-user");
  const get = async (path) => (await call(path, { token })).body;
  await get("/api/search?q=a");
  mock.timers.setTime(START + 60000);
  assert.equal((await get("/api/search?q=a&refresh=cache")).searches, 0);
  const fresh = await get("/api/search?q=a&refresh=fresh");
  assert.deepEqual([fresh.searches, fresh.fetched_at], [2, START + 60000]);
  const after = await get("/api/search?q=a&refresh=cache");
  assert.deepEqual([after.searches, after.fetched_at], [0, START + 60000]);
  assert.equal((await get("/api/library")).history[0].n, 1);

  searchPages = [[{ id: "kr000000001" }]];
  const trend = "/api/trends?region=KR&type=rising";
  await get(trend);
  assert.equal((await get(`${trend}&refresh=cache`)).searches, 0);
  assert.equal((await get(`${trend}&refresh=fresh`)).searches, 1);
});

test("일부 검색이 실패한 결과는 저장하지 않는다", async () => {
  const token = await login("g-user");
  failMediumSearch = true;
  assert.equal((await call("/api/search?q=a", { token })).body.searches, 1);
  failMediumSearch = false;
  assert.equal((await call("/api/search?q=a", { token })).body.searches, 2);
});

test("추천순은 댓글이 거의 없는 영상을 뒤로 보낸다", async () => {
  const token = await login("g-user");
  searchPages = [[
    { id: "nocomment01", views: 500000, comments: 3 },
    { id: "closed00001", views: 5000, comments: null },
    { id: "realmusic01", title: "신곡 MV", categoryId: "10", views: 900000 },
  ]];
  const { videos } = (await call("/api/search?q=a&sortBy=recommended", { token })).body;
  assert.equal(videos[2].id, "nocomment01");
  assert.equal(videos.find((v) => v.id === "closed00001").comments, null);
});

test("AI 음악은 정렬과 상관없이 모든 결과에서 뺀다", async () => {
  const token = await login("g-user");
  const music = { categoryId: "10" };
  const ai = [
    { title: "새벽 감성", description: "Made with Suno", ...music },
    { title: "잔잔한 노래", channelTitle: "AI 감성", ...music },
    { title: "Love how to", tags: ["ai"], description: "#aimusic", ...music },
    { title: "밤편지 리뷰 버전", tags: ["sunoai"], ...music },
    { title: "이별 노래", description: "이 곡은 AI를 활용하여 제작되었습니다", ...music },
    { title: "[AI 커버] 봄날" },
    { title: "카페 플레이리스트 1시간", description: "음원은 AI로 제작했습니다" },
    { title: "인공지능이 부른 트로트" },
    // 실제 "화사" 검색에 나온 것 (분야가 음악이 아니고 제목에 AI가 없음)
    { title: "💔 김건모 (Kim Gun-mo) × 화사 (HWASA) – 그날로 돌아갈 수 있다면…", channelTitle: "K-Star AI Music" },
    { title: "🌸💔 김건모 (Kim Gun-mo) × 화사 (Hwasa) – 「매년 벚꽃 아래서」", channelTitle: "K-AI 감성뮤직" },
    { title: "정국 (Jungkook) × 화사 (Hwasa) 😭💔", channelTitle: "AI SEOUL MELODY" },
    { title: "김건모 × 화사 – 마지막까지 사랑했는데", channelTitle: "K-AI Harmony" },
    { title: "화사(HWASA) – 나쁜 취향 | AI FANMADE", channelTitle: "멜룸" },
    { title: "김건모 × 화사 감성 듀엣!", channelTitle: "한류스타 뮤직" }, // 같은 AI 듀엣이 여러 개
    { title: "그리운 밤의 노래", channelTitle: "달빛", channelId: channelId(7) }, // 채널 소개에만 AI
  ].map((v, i) => ({ id: `aimusic${String(i).padStart(4, "0")}`, ...v }));
  const keep = [
    { title: "신곡 MV", description: "Composed by Kim. Said again, maintain.", ...music },
    { title: "에메 Aimer - Brave Shine", channelTitle: "Aimer", tags: ["aiko"], ...music },
    { title: "AI Agent 완전 정복", description: "Suno 등 여러 도구 소개" },
    { title: "AI가 바꾸는 경제" },
    { title: "겨울 재즈 피아노 (NO AI)", description: "AI를 사용하지 않은 연주", ...music },
    { title: "Suno로 AI 음악 만드는 방법" },
    { title: "화사 30분 공연에 4억?", channelTitle: "MBN News" },
    { title: "이서진×화사, Good Goodbye 무대", channelTitle: "SBS Entertainment" },
    { title: "달빛 채널 소식", channelId: channelId(7) },
  ].map((v, i) => ({ id: `keepvid${String(i).padStart(4, "0")}`, ...v }));
  searchPages = [[...ai, ...keep]];
  const expected = keep.map((v) => v.id).sort();
  for (const path of [
    ...["recommended", "date", "views", "likes", "subscribers"].map((s) => `/api/search?q=a&sortBy=${s}`),
    "/api/trends?region=KR&type=rising",
  ]) {
    const { videos } = (await call(path, { token })).body;
    assert.deepEqual(videos.map((v) => v.id).sort(), expected, path);
    assert.ok(videos.every((v) => !("musical" in v) && !("aiChannel" in v)));
  }
});

test("키워드 순위는 여러 채널에서 쓴 말을 세고, 저장된 결과는 검색 횟수를 쓰지 않는다", async () => {
  const token = await login("g-user");
  assert.equal((await call("/api/keywords?region=XX", { token })).status, 400);
  assert.equal((await call("/api/keywords?region=KR")).status, 401);
  const from = (n) => ({ channelId: channelId(n), channelTitle: `방송${n}` });
  searchPages = { byTopic: {
    all: [
      { id: "kw000000001", title: "환율이 미쳤다! 오늘 결국", views: 5000, ...from(1) },
      { id: "kw000000002", title: "환율 전망 [속보]", views: 7000, ...from(2), tags: ["쿠바"] },
      { id: "kw000000003", title: "쿠바 공습 현장", views: 9000, ...from(3) },
      { id: "kw000000004", title: "쿠바에서 본 공습", views: 9000, ...from(4) },
      { id: "kw000000005", title: "먹방투어 방송5 1편", views: 9e6, ...from(5) },
      { id: "kw000000006", title: "먹방투어 방송5 2편", views: 9e6, ...from(5) },
      { id: "kw000000007", title: "쿠바 노래", views: 9e6, ...from(6), channelTitle: "AI MUSIC" },
    ],
    news: [],
    economy: [
      { id: "kw000000008", title: "부동산 환율", views: 100, ...from(7) },
      { id: "kw000000009", title: "부동산 이야기", views: 100, ...from(8) },
    ],
  } };
  const { body } = await call("/api/keywords?region=KR", { token });
  assert.deepEqual(body.keywords.map((k) => [k.word, k.count, k.channels]), [["쿠바", 3, 3], ["공습", 2, 2], ["환율", 2, 2]]);
  assert.equal(body.keywords[0].views, 25000);
  assert.equal(body.searches, 3);
  assert.equal((await call("/api/keywords?region=KR", { token })).body.searches, 0);
  assert.equal((await call("/api/keywords?region=KR&refresh=fresh", { token })).body.searches, 3);

  // 태그는 다른 응답에 실리지 않음
  assert.ok((await call("/api/trends?region=KR&type=hot", { token })).body.videos.every((v) => !("tags" in v)));
  // 일부 검색이 실패하면 저장하지 않음
  delete searchPages.byTopic.news;
  env.ALLOWED_USERS_KV.data.delete("keyword:v1:KR");
  assert.equal((await call("/api/keywords?region=KR", { token })).body.searches, 2);
  assert.ok(!env.ALLOWED_USERS_KV.data.has("keyword:v1:KR"));
});

test("3분 이하 세로 영상은 쇼츠, 가로 영상은 일반으로 나눈다", async () => {
  const token = await login("g-user");
  player = {
    aaaaaaaaaaa: { embedWidth: "405", embedHeight: "720" },
    ccccccccccc: { embedWidth: "1280", embedHeight: "720" },
  };
  const { body } = await call("/api/search?q=a", { token });
  assert.deepEqual(body.regularVideos.map((v) => v.id), ["ccccccccccc"]);
  assert.deepEqual(body.shortsVideos.map((v) => v.id).sort(), ["aaaaaaaaaaa", "bbbbbbbbbbb"]);
});

test("채널 분석은 외부 호출 50회 한도를 넘지 않는다", async () => {
  const token = await login("g-user");
  const ids = Array.from({ length: 30 }, (_, i) => channelId(i)).join(",");
  fetchCount = 0;
  const { body } = await call(`/api/channel-baseline?ids=${ids}`, { token });
  assert.equal(Object.keys(body.channels).length, 25);
  assert.ok(Object.values(body.channels).every((list) => list.length === 15));
  assert.equal(body.quota_used, fetchCount);
  assert.ok(fetchCount < 50, `외부 호출 ${fetchCount}회`);
});

test("영상 조회에 실패한 채널은 기준값에서 뺀다", async () => {
  const token = await login("g-user");
  failYouTubeVideos = true;
  const { status, body } = await call(`/api/channel-baseline?ids=${channelId(1)}`, { token });
  assert.equal(status, 200);
  assert.deepEqual(body.channels, {});
});

test("핫 이슈는 저장된 결과로 검색 횟수를 아끼고, 국내와 해외를 나눈다", async () => {
  const token = await login("g-user");
  const news = { categoryId: "25" };
  searchPages = [[
    { id: "kr000000001", views: 100, ...news },
    { id: "en000000001", title: "English", views: 999, ...news },
    { id: "kr000000002", views: 50000, ...news },
  ]];
  const get = async (region) => (await call(`/api/trends?region=${region}&type=hot`, { token })).body;
  const first = await get("KR");
  assert.deepEqual(first.videos.map((v) => v.id), ["kr000000002", "kr000000001"]);
  assert.equal(first.searches, 4);
  fetchCount = 0;
  const second = await get("KR");
  assert.deepEqual(second.videos, first.videos);
  assert.deepEqual([second.searches, fetchCount], [0, 0]);
});

test("핫 이슈는 뉴스만 보여 주고, 방금 터져 여러 채널이 다루는 이슈를 먼저 놓는다", async () => {
  const token = await login("g-user");
  const from = (n) => ({ categoryId: "25", channelId: channelId(n), channelTitle: `방송${n}` });
  const news = [
    { id: "iran0000001", title: "[속보] 이란 공습 재개", hoursAgo: 3, views: 80000, ...from(1) },
    { id: "iran0000002", title: "이란 공습, 미사일 반격", hoursAgo: 4, views: 70000, ...from(2) },
    { id: "iran0000003", title: "이란 공습 현장", hoursAgo: 5, views: 60000, ...from(3) },
    { id: "cold0000001", title: "강추위 계속", hoursAgo: 21, views: 600000, ...from(4) },
  ];
  const economy = [
    { id: "rate0000001", title: "환율 1500원 돌파", hoursAgo: 5, views: 50000, categoryId: "22" },
    { id: "game0000001", title: "총 500만원 투자 받은 하드코어", hoursAgo: 5, views: 900000, categoryId: "20" },
    { id: "show0000001", title: "부부 전쟁", hoursAgo: 5, views: 900000, categoryId: "24" },
    { id: "vlog0000001", title: "일상 브이로그", hoursAgo: 5, views: 900000, categoryId: "22" },
  ];
  searchPages = { byTopic: { economy, news } };
  const first = (await call("/api/trends?region=KR&type=hot", { token })).body;
  const topics = Object.fromEntries(first.videos.map((v) => [v.id, v.topic]));
  assert.deepEqual(topics, { iran0000001: "world", iran0000002: "world", iran0000003: "world", rate0000001: "economy", cold0000001: "news" });
  assert.equal(first.videos[0].id, "iran0000001");
  assert.equal(first.videos.at(-1).id, "cold0000001");

  // 한 가지 검색이 실패해도 나머지는 보여 줍니다.
  env.ALLOWED_USERS_KV.data.delete("trend:v6:KR:hot");
  searchPages = { byTopic: { economy: null, news } };
  const partial = (await call("/api/trends?region=KR&type=hot", { token })).body;
  assert.deepEqual([partial.searches, partial.videos.length], [2, 4]);
});

test("국내 영상이 모자라면 최대 3번까지만 검색한다", async () => {
  const token = await login("g-user");
  searchPages = Array.from({ length: 5 }, (_, i) => [{ id: `kr00000000${i}` }, { id: `en00000000${i}`, title: "English" }]);
  const { body } = await call("/api/trends?region=KR&type=rising", { token });
  assert.equal(body.searches, 3);
  assert.equal(body.videos.length, 3);
});

test("급상승은 누적 조회수보다 빠르게 오르는 영상을 위에 둔다", async () => {
  const token = await login("g-user");
  searchPages = [[
    { id: "slow0000001", hoursAgo: 160, views: 100000 },
    { id: "fast0000001", hoursAgo: 5, views: 50000 },
  ]];
  const { body } = await call("/api/trends?region=KR&type=rising", { token });
  assert.deepEqual(body.videos.map((v) => v.id), ["fast0000001", "slow0000001"]);
});

test("인기 차트는 검색 횟수를 쓰지 않고, 잘못된 요청은 거부한다", async () => {
  const token = await login("g-user");
  const { body } = await call("/api/trends?region=US&type=chart", { token });
  assert.deepEqual([body.videos[0].id, body.searches], ["chart000001", 0]);
  assert.equal((await call("/api/trends?region=JP&type=hot", { token })).status, 400);
  assert.equal((await call("/api/trends?region=KR&type=x", { token })).status, 400);
  assert.equal((await call("/api/trends?region=KR&type=hot")).status, 401);
});

test("YouTube 한도 초과가 로그아웃(403)으로 이어지지 않는다", async () => {
  const token = await login("g-user");
  searchError = "quotaExceeded";
  assert.equal((await call("/api/search?q=a", { token })).status, 429);
  assert.equal((await call("/api/trends?region=KR&type=hot", { token })).status, 429);
  searchError = "forbidden";
  assert.equal((await call("/api/search?q=a", { token })).status, 502);
});
