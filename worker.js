const ADMIN_EMAIL = "saychan21@gmail.com";

// 로그인 유지 기간(일). 접속할 때마다 이 기간만큼 다시 연장됩니다.
const SESSION_DAYS = 30;
const SESSION_PREFIX = "yts1";

export default {
  async fetch(request, env, ctx) {
    const allowedOrigins = [
      "https://saychan21.github.io",
      "http://localhost:5500",
      "http://127.0.0.1:5500",
    ];
    const origin = request.headers.get("Origin") || "";
    const corsOrigin = allowedOrigins.includes(origin) ? origin : "https://saychan21.github.io";

    const corsHeaders = {
      "Access-Control-Allow-Origin": corsOrigin,
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);

    // 1. 자체 세션 토큰 또는 Google ID 토큰 검증
    const authHeader = request.headers.get("Authorization") || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!token) {
      return jsonResponse({ error: "로그인이 필요합니다." }, 401, corsHeaders);
    }

    const userInfo = token.startsWith(`${SESSION_PREFIX}.`)
      ? await verifySessionToken(token, env.SESSION_SECRET)
      : await verifyGoogleToken(token, env.GOOGLE_CLIENT_ID);
    if (!userInfo || !userInfo.email) {
      return jsonResponse({ error: "유효하지 않은 토큰입니다." }, 401, corsHeaders);
    }

    const userEmail = String(userInfo.email).trim().toLowerCase();
    const allowedEmails = await getAllowedEmails(env);

    // tokeninfo는 email_verified를 문자열("true"/"false")로 반환합니다.
    if (String(userInfo.email_verified) !== "true" || !allowedEmails.includes(userEmail)) {
      return jsonResponse({ error: "접근 권한이 없는 계정입니다." }, 403, corsHeaders);
    }

    // 로그인 권한 확인
    if (url.pathname === "/auth/check") {
      // 로그인/재접속 시 새 세션 토큰 발급 (기간 자동 연장)
      const sessionToken = await createSessionToken(userEmail, env.SESSION_SECRET);
      if (!sessionToken) {
        console.error("SESSION_SECRET이 없거나 32자 미만이라 로그인 유지가 동작하지 않습니다.");
      }
      return jsonResponse(
        {
          ok: true,
          email: userInfo.email,
          isAdmin: userEmail === ADMIN_EMAIL,
          sessionToken,
        },
        200,
        corsHeaders
      );
    }

    // 허용 계정 관리 API (관리자 전용)
    if (url.pathname === "/auth/users") {
      if (userEmail !== ADMIN_EMAIL) {
        return jsonResponse({ error: "관리자 권한이 필요합니다." }, 403, corsHeaders);
      }

      if (!env.ALLOWED_USERS_KV) {
        return jsonResponse(
          { error: "Cloudflare KV(ALLOWED_USERS_KV)가 바인딩되지 않았습니다." },
          500,
          corsHeaders
        );
      }

      if (request.method === "GET") {
        const users = await getAllowedEmails(env);
        return jsonResponse({ users, adminEmail: ADMIN_EMAIL }, 200, corsHeaders);
      }

      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const email = String(body.email || "").trim().toLowerCase();
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return jsonResponse({ error: "올바른 이메일 주소를 입력하세요." }, 400, corsHeaders);
        }
        const current = await getAllowedEmails(env);
        const users = await saveAllowedEmails(env, [...current, email]);
        return jsonResponse({ users, adminEmail: ADMIN_EMAIL }, 200, corsHeaders);
      }

      if (request.method === "DELETE") {
        const body = await request.json().catch(() => ({}));
        const targetEmail = String(body.email || url.searchParams.get("email") || "")
          .trim()
          .toLowerCase();

        if (!targetEmail) {
          return jsonResponse({ error: "삭제할 이메일을 지정하세요." }, 400, corsHeaders);
        }
        if (targetEmail === ADMIN_EMAIL) {
          return jsonResponse({ error: "관리자 계정은 삭제할 수 없습니다." }, 400, corsHeaders);
        }

        const current = await getAllowedEmails(env);
        const users = await saveAllowedEmails(
          env,
          current.filter((u) => u !== targetEmail)
        );
        return jsonResponse({ users, adminEmail: ADMIN_EMAIL }, 200, corsHeaders);
      }

      return jsonResponse({ error: "Method Not Allowed" }, 405, corsHeaders);
    }

    // 즐겨찾기 / 검색어 기록 (계정별 저장)
    if (["/api/library", "/api/favorites", "/api/history"].includes(url.pathname)) {
      return handleLibrary(request, env, url, userEmail, corsHeaders);
    }

    // 채널별 최근 영상 조회수 (채널 평균 대비 계산용)
    if (url.pathname === "/api/channel-baseline") {
      return handleChannelBaseline(env, url, corsHeaders);
    }

    // 검색어 없이 보는 핫 이슈 / 급상승 / 인기 차트
    if (url.pathname === "/api/trends") {
      return handleTrends(env, url, corsHeaders);
    }

    // 인기 영상에서 뽑은 키워드 순위
    if (url.pathname === "/api/keywords") {
      return handleKeywords(env, url, corsHeaders);
    }

    // 2. 검색 API (/api/search) - 검색 버튼 클릭 또는 Enter 시 실행
    if (url.pathname === "/api/search") {
      const q = (url.searchParams.get("q") || "").trim();
      const days = Math.max(1, Math.min(365, parseInt(url.searchParams.get("days") || "30", 10) || 30));
      const sortBy = url.searchParams.get("sortBy") || "likes";
      const perTypeRaw =
        url.searchParams.get("perType") ||
        url.searchParams.get("limit") ||
        url.searchParams.get("maxResults") ||
        "10";
      const perType = Math.max(10, Math.min(50, parseInt(perTypeRaw, 10) || 10));

      if (!q) {
        return jsonResponse({ error: "검색어를 입력하세요." }, 400, corsHeaders);
      }

      if (!env.YT_API_KEY) {
        return jsonResponse({ error: "서버에 YT_API_KEY가 설정되지 않았습니다." }, 500, corsHeaders);
      }

      const publishedAfter = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
      const params = {
        part: "snippet",
        q,
        type: "video",
        // 최신순이 아니면 관련도순으로 넉넉히 받아 아래에서 직접 정렬합니다.
        // (YouTube의 조회수순은 검색어와 거의 상관없는 영상까지 섞입니다.)
        order: sortBy === "date" ? "date" : "relevance",
        publishedAfter,
        regionCode: "KR",
        relevanceLanguage: "ko",
        maxResults: "50",
      };

      // 한 번만 검색하면 쇼츠가 대부분을 차지하므로 4~20분 영상을 따로 한 번 더 찾습니다. (하루 100회 한도 중 2회)
      // 정렬과 개수는 아래에서 처리하므로, 검색어·기간·검색 방식이 같으면 저장된 결과를 다시 씁니다.
      const cacheKey = await searchCacheKey(q, days, params.order);
      // refresh=cache: 저장된 결과 다시 보기, refresh=fresh: 저장된 결과를 무시하고 새로 검색
      const refresh = url.searchParams.get("refresh");
      let found = refresh === "fresh" ? null : await readCache(env, cacheKey);
      let searches = 0;
      if (!found) {
        try {
          const list = [params, { ...params, videoDuration: "medium" }];
          const pages = await searchAll(env, list);
          searches = pages.length;
          found = { videos: await fetchVideosByIds(env, videoIdsOf(pages)), fetched_at: Date.now() };
          // 일부 검색이 실패한 결과는 저장하지 않습니다.
          if (pages.length === list.length && found.videos.length) await writeCache(env, cacheKey, found);
        } catch (err) {
          return youtubeErrorResponse(err, corsHeaders);
        }
      }
      const enriched = found.videos;

      // 조건별 정렬
      const now = Date.now();
      const sortFn = (a, b) => {
        if (sortBy === "recommended") return recommendScore(b, now) - recommendScore(a, now);
        if (sortBy === "views") return b.views - a.views;
        if (sortBy === "likes") return b.likes - a.likes;
        if (sortBy === "subscribers") return b.subscribers - a.subscribers;
        if (sortBy === "trending") return subscriberRatio(b) - subscriberRatio(a);
        if (sortBy === "date") return b.published_ts.localeCompare(a.published_ts);
        return b.likes - a.likes;
      };

      const shortsSorted = enriched.filter((v) => v.is_shorts).sort(sortFn).slice(0, perType);
      const videosSorted = enriched.filter((v) => !v.is_shorts).sort(sortFn).slice(0, perType);

      // 검색어 기록 저장 (실패해도 검색 결과에는 영향 없음)
      if (env.ALLOWED_USERS_KV && !refresh) {
        ctx.waitUntil(
          recordSearch(env, userEmail, q).catch((err) => console.error("검색어 기록 실패", err))
        );
      }

      return jsonResponse(
        {
          videos: [...videosSorted, ...shortsSorted],
          regularVideos: videosSorted,
          shortsVideos: shortsSorted,
          searches,
          fetched_at: found.fetched_at,
          quota_used: searches,
        },
        200,
        corsHeaders
      );
    }

    return jsonResponse({ error: "Not found" }, 404, corsHeaders);
  },
};

/* 조회 결과 저장: 같은 내용을 다시 볼 때 YouTube 검색 횟수를 쓰지 않습니다. */
const CACHE_SEC = 60 * 60;

async function readCache(env, key) {
  try {
    const raw = await env.ALLOWED_USERS_KV?.get(key);
    return raw ? JSON.parse(raw) : null;
  } catch (err) {
    console.error("저장된 결과 읽기 실패", String(err));
    return null;
  }
}

async function writeCache(env, key, data) {
  try {
    await env.ALLOWED_USERS_KV?.put(key, JSON.stringify(data), { expirationTtl: CACHE_SEC });
  } catch (err) {
    console.error("결과 저장 실패", String(err));
  }
}

async function searchCacheKey(q, days, order) {
  const text = JSON.stringify([q.replace(/\s+/g, " ").toLowerCase(), days, order]);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return `search:v4:${toBase64Url(new Uint8Array(hash))}`;
}

/* YouTube 호출 공통 */
class YouTubeError extends Error {
  constructor(status, reason) {
    super(`YouTube ${status} ${reason}`);
    this.quota = status === 429 || /quota|rateLimit/i.test(reason);
  }
}

async function youtubeGet(url) {
  const res = await fetch(url.toString());
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new YouTubeError(res.status, String(data?.error?.errors?.[0]?.reason || data?.error?.status || ""));
  return data;
}

// YouTube의 401/403을 그대로 돌려주면 화면이 로그아웃으로 처리하므로 429/502로 바꿉니다.
function youtubeErrorResponse(err, corsHeaders) {
  console.error("YouTube 조회 실패", String(err));
  return err.quota
    ? jsonResponse({ error: "오늘 쓸 수 있는 YouTube 검색 횟수를 모두 썼습니다. 한국 시간 오후 4~5시에 다시 채워집니다." }, 429, corsHeaders)
    : jsonResponse({ error: "YouTube에서 영상을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요." }, 502, corsHeaders);
}

function youtubeUrl(env, path, params) {
  const u = new URL(`https://www.googleapis.com/youtube/v3/${path}`);
  for (const [k, v] of Object.entries({ ...params, key: env.YT_API_KEY })) u.searchParams.set(k, v);
  return u;
}

// 여러 검색을 동시에 하고, 일부가 실패하면 성공한 것만 씁니다.
async function searchAll(env, list) {
  const settled = await Promise.allSettled(list.map((params) => youtubeGet(youtubeUrl(env, "search", params))));
  const pages = settled.filter((r) => r.status === "fulfilled").map((r) => r.value);
  if (!pages.length) throw settled[0].reason;
  for (const r of settled) if (r.status === "rejected") console.error("검색 일부 실패", String(r.reason));
  return pages;
}

function videoIdsOf(pages) {
  return [...new Set(pages.flatMap((p) => p.items || []).map((i) => i?.id?.videoId).filter(Boolean))];
}

async function fetchVideosByIds(env, ids, options) {
  const batches = [];
  for (let i = 0; i < ids.length; i += 50) batches.push(ids.slice(i, i + 50));
  const lists = await Promise.all(
    batches.map(async (batch) => addChannelInfo(env, await fetchVideos(env, { id: batch.join(",") })))
  );
  return dropAiMusic(lists.flat(), options);
}

/* 쇼츠 구분: API에 쇼츠 여부가 없어 길이와 화면 비율로 판단합니다.
   60초 이하이거나, 3분 이하이면서 세로 화면이면 쇼츠로 봅니다.
   화면 크기는 player 파트에 maxHeight를 함께 요청해야 받을 수 있습니다. */
const PLAYER_SIZE = { maxHeight: "720" };

function isShortsVideo(item) {
  const sec = parseIsoDurationToSec(item.contentDetails?.duration);
  if (sec === null) return false;
  const width = Number(item.player?.embedWidth || 0);
  const height = Number(item.player?.embedHeight || 0);
  return sec <= 60 || (sec <= 180 && width > 0 && height > width);
}

/* AI 음악 구분: API가 AI 제작 여부를 알려 주지 않아 글로 판단하고, 찾은 영상은 모든 결과에서 뺍니다.
   올린 사람이 분야를 음악으로 고르지 않는 일이 많아 채널 이름을 가장 중요하게 봅니다. (예: AI SEOUL MELODY)
   만드는 법을 알려 주는 강의 영상은 음악이 아니므로 남깁니다. */
const MUSIC_CATEGORY = "10";
const AI_WORD = /(?<![A-Za-z])(AI|A\.I\.?)(?![A-Za-z])|#ai(?![a-z])|인공지능|에이아이/;
const AI_MUSIC_WORDS = new RegExp(
  [
    String.raw`(?<![a-z])(suno|udio)(\s*ai)?(?![a-z])|수노\s*(AI|로\s)`,
    String.raw`(?<![a-z])AI[\s\-_]*(generated|assisted|music|songs?|covers?|vocals?|voice|singer|artist|band|playlist|pop|음악|뮤직|노래|음원|커버|가수|보컬|목소리|작곡|작사|플레이리스트|플리|밴드|트로트|발라드)`,
    String.raw`(generated|made|created|composed|produced|sung)\s+(entirely\s+)?(by|with|using)\s+(the\s+help\s+of\s+)?(an?\s+)?AI(?![a-z])`,
    String.raw`(?<![a-z])AI\s*(기술|도구|툴|프로그램)?\s*(로|으로|가|를|을)\s*(직접\s*)?((활용|이용|사용)(해서|해|하여|한)\s*)?(만든|만들|제작|작곡|생성|부른|창작)`,
    String.raw`인공지능(이|으로)?\s*(음악|노래|작곡|가수|커버|만든|부른|제작)`,
  ].join("|"),
  "i"
);
const MUSIC_TITLE_WORDS =
  /음악|노래|뮤직|플레이리스트|플리|커버|발라드|트로트|재즈|피아노|브금|(?<![a-z])(playlist|music|songs?|cover|bgm|lo-?fi|jazz|piano|mv|m\/v|lyrics?)(?![a-z])/i;
// "AI FANMADE", "Male Version | AI"처럼 AI와 함께 있으면 음악인 제목
const PERFORMANCE_WORDS = /커버|듀엣|버전|가사|(?<![a-z])(cover|duet|remix|fan\s*made|ver|version|feat|mv|m\/v|lyrics?)(?![a-z])/i;
const MUSIC_CHANNEL_WORDS =
  /음악|뮤직|노래|멜로디|감성|발라드|트로트|가요|보컬|커버|사운드|하모니|플레이리스트|플리|(music|melod(y|ies)|harmony|songs?|sounds?|vocals?|covers?|ballads?|tunes?|records|beats|playlist|lo-?fi)(?![a-z])/i;
const TUTORIAL_WORDS = /만드는|만들기|만드세요|방법|사용법|하는\s*법|강의|강좌|수익|리뷰|비교|how to|tutorial|guide|review/i;

// "NO AI", "AI 아님"처럼 AI가 아니라고 밝힌 말은 지우고 판단합니다.
const NOT_AI = /(?<![a-z])(no|not|non|without)[\s-]*(an?\s+)?AI(?![a-z])|AI\s*(가|는|를)?\s*(아님|아닙니다|아닌|없이|미사용|사용하지\s*않)/gi;

function isAiMusic(snippet) {
  const clean = (s) => String(s || "").replace(NOT_AI, " ");
  const title = clean(snippet.title);
  const channel = clean(snippet.channelTitle);
  const musicChannel = MUSIC_CHANNEL_WORDS.test(channel);
  if (AI_WORD.test(channel) && musicChannel) return true;

  const names = [title, channel, ...(snippet.tags || []).map(clean)].join("\n");
  const all = `${names}\n${clean(snippet.description)}`;
  if (snippet.categoryId === MUSIC_CATEGORY) return AI_WORD.test(names) || AI_MUSIC_WORDS.test(all);
  if (TUTORIAL_WORDS.test(title)) return false;
  if (AI_MUSIC_WORDS.test(title) || (AI_WORD.test(title) && PERFORMANCE_WORDS.test(title))) return true;
  if (musicChannel && AI_WORD.test(names)) return true;
  return isMusical(snippet) && AI_MUSIC_WORDS.test(all);
}

function isMusical({ categoryId, title, channelTitle }) {
  return categoryId === MUSIC_CATEGORY || MUSIC_TITLE_WORDS.test(title) || PERFORMANCE_WORDS.test(title) || MUSIC_CHANNEL_WORDS.test(channelTitle);
}

// "김건모 (Kim Gun-mo) × 화사" → "김건모|화사"
function duetOf(title) {
  const m = title.replace(/\([^)]*\)/g, " ").match(/([\p{L}\d.-]+)\s*[×✕&+]\s*([\p{L}\d.-]+)/u);
  return m ? [m[1], m[2]].map((s) => s.toLowerCase()).sort().join("|") : "";
}

// AI 음악을 뺍니다. 같은 두 가수의 AI 듀엣이 여러 개 있으면, 작은 채널이 올린 같은 듀엣도 AI로 봅니다.
function dropAiMusic(videos, { keepTags = false } = {}) {
  const duets = {};
  for (const v of videos) {
    const duet = v.ai_music && duetOf(v.title);
    if (duet) duets[duet] = (duets[duet] || 0) + 1;
  }
  return videos
    .filter((v) => !v.ai_music && !(v.subscribers < 100000 && duets[duetOf(v.title)] >= 2))
    .map(({ ai_music, musical, tags, ...v }) => (keepTags ? { ...v, tags } : v));
}

async function fetchVideos(env, params) {
  const data = await youtubeGet(
    youtubeUrl(env, "videos", { part: "snippet,statistics,contentDetails,player", ...PLAYER_SIZE, ...params })
  );
  return (data.items || []).map((item) => {
    const snippet = item.snippet || {};
    const stats = item.statistics || {};
    const durationIso = item.contentDetails?.duration || "";
    const durationSec = parseIsoDurationToSec(durationIso);
    const isShorts = isShortsVideo(item);

    return {
      id: item.id,
      title: snippet.title || "",
      channelId: snippet.channelId || "",
      channel: snippet.channelTitle || "",
      category: snippet.categoryId || "",
      published_at: (snippet.publishedAt || "").slice(0, 10),
      published_ts: snippet.publishedAt || "",
      views: Number(stats.viewCount || 0),
      likes: Number(stats.likeCount || 0),
      comments: stats.commentCount === undefined ? null : Number(stats.commentCount), // null이면 댓글 사용 중지
      tags: snippet.tags || [],
      ai_music: isAiMusic(snippet),
      musical: isMusical({ title: "", channelTitle: "", ...snippet }),
      subscribers: 0,
      duration: durationIso,
      duration_sec: durationSec,
      is_shorts: isShorts,
      url: isShorts
        ? `https://www.youtube.com/shorts/${item.id}`
        : `https://www.youtube.com/watch?v=${item.id}`,
      // 쇼츠는 가운데 세로 부분만 잘라 보여 주므로 큰 그림을 씁니다.
      thumbnail: (isShorts && snippet.thumbnails?.maxres?.url) || snippet.thumbnails?.medium?.url || snippet.thumbnails?.default?.url || "",
    };
  });
}

// 구독자 수와 채널 국가를 채웁니다. 실패해도 영상은 보여 줍니다.
async function addChannelInfo(env, videos) {
  const ids = [...new Set(videos.map((v) => v.channelId).filter(Boolean))];
  const info = new Map();
  if (ids.length > 0) {
    try {
      const data = await youtubeGet(youtubeUrl(env, "channels", { part: "snippet,statistics", id: ids.join(",") }));
      for (const ch of data.items || []) {
        info.set(ch.id, {
          subscribers: Number(ch.statistics?.subscriberCount || 0),
          country: ch.snippet?.country || "",
          aiChannel: AI_MUSIC_WORDS.test(`${ch.snippet?.title}\n${ch.snippet?.description}`),
        });
      }
    } catch (err) {
      console.error("채널 정보 조회 실패", String(err));
    }
  }
  return videos.map((v) => {
    const { aiChannel, ...rest } = info.get(v.channelId) || {};
    // 채널 소개에 AI 음악을 만든다고 적은 채널의 음악 영상
    return { ...v, subscribers: 0, country: "", ...rest, ai_music: v.ai_music || Boolean(aiChannel && v.musical) };
  });
}

/* 핫 이슈 / 급상승 / 인기 차트
   YouTube의 mostPopular 차트는 음악·영화·게임 위주라서, 앞의 두 가지는 최근 영상을 검색해 직접 고릅니다. */
const TREND_MAX_PAGES = 3; // 한 번 새로 뽑을 때 쓰는 최대 검색 횟수
const TREND_ENOUGH = 20;
const TREND_MAX_ITEMS = 50;
const HANGUL = /[\uAC00-\uD7A3]/;

function isKoreanVideo(v) {
  return v.country === "KR" || HANGUL.test(`${v.title} ${v.channel}`);
}

const logScale = (x, full) => Math.min(1, Math.log(1 + x) / Math.log(1 + full));

function viewsPerHour(v, now) {
  return v.views / Math.max(1, (now - Date.parse(v.published_ts)) / 3600000 || Infinity);
}

// 시간당 조회수와 구독자 대비 조회수를 함께 봅니다. (화면의 점수와 같은 기준값)
function risingScore(v, now) {
  return Math.log(1 + viewsPerHour(v, now)) * (0.5 + 0.5 * logScale(subscriberRatio(v), 5));
}

// 화면의 analyze() 점수에서 채널 평균 대비를 뺀 값. 추천순으로 보여 줄 영상을 고를 때 씁니다.
function recommendScore(v, now) {
  const parts = [[20, logScale(viewsPerHour(v, now), 500)]];
  if (v.subscribers > 0) parts.push([25, logScale(subscriberRatio(v), 5)]);
  if (v.views > 0 && v.likes > 0) parts.push([10, Math.min(1, v.likes / v.views / 0.05)]);
  const score = parts.reduce((sum, [w, s]) => sum + w * s, 0) / parts.reduce((sum, [w]) => sum + w, 0);
  // 조회수가 너무 적거나 댓글이 거의 없으면 뒤로
  return score - (v.views < 1000 ? 1 : 0) - (hasFewComments(v) ? 1 : 0);
}

// 조회수 1만 회당 댓글이 1개도 안 되는 영상. 댓글을 막아 둔 영상(null)은 판단하지 않습니다. (화면에도 같은 기준)
function hasFewComments(v) {
  return v.comments !== null && v.views >= 1000 && v.comments < v.views / 10000;
}

async function handleTrends(env, url, corsHeaders) {
  const region = url.searchParams.get("region") || "";
  const type = url.searchParams.get("type") || "";
  if (!["KR", "US"].includes(region) || !["hot", "rising", "chart"].includes(type)) {
    return jsonResponse({ error: "올바르지 않은 요청입니다." }, 400, corsHeaders);
  }
  if (!env.YT_API_KEY) {
    return jsonResponse({ error: "서버에 YT_API_KEY가 설정되지 않았습니다." }, 500, corsHeaders);
  }

  const cacheKey = `trend:v6:${region}:${type}`;
  const saved = url.searchParams.get("refresh") === "fresh" ? null : await readCache(env, cacheKey);
  if (saved) return jsonResponse({ ...saved, searches: 0 }, 200, corsHeaders);

  let result;
  try {
    result = await { hot: fetchHot, rising: fetchRising, chart: fetchChart }[type](env, region);
  } catch (err) {
    return youtubeErrorResponse(err, corsHeaders);
  }

  const data = { videos: result.videos.slice(0, TREND_MAX_ITEMS), fetched_at: Date.now() };
  if (data.videos.length) await writeCache(env, cacheKey, data);
  return jsonResponse({ ...data, searches: result.searches }, 200, corsHeaders);
}

async function fetchChart(env, region, options) {
  const videos = await fetchVideos(env, { chart: "mostPopular", regionCode: region, maxResults: "50" });
  return { videos: dropAiMusic(await addChannelInfo(env, videos), options), searches: 0 };
}

function trendSearchParams(region, hours) {
  return {
    part: "snippet",
    type: "video",
    order: "viewCount",
    publishedAfter: new Date(Date.now() - hours * 3600000).toISOString(),
    regionCode: region,
    relevanceLanguage: region === "KR" ? "ko" : "en",
    maxResults: "50",
  };
}

/* 핫 이슈: 경제·금융, 전쟁·분쟁, 뉴스만 보여 줍니다. 게임·예능·음악은 뺍니다.
   누적 조회수가 아니라 퍼지는 속도와, 여러 채널이 함께 다루는지로 순위를 정합니다. */
const NEWS_CATEGORY = "25"; // YouTube의 "뉴스/정치"
const ISSUE_CATEGORIES = [NEWS_CATEGORY, "22", "27", "28"]; // 뉴스, 인물/블로그, 교육, 과학기술
const ECONOMY_QUERY = {
  KR: "경제|재테크|주식|증시|금리|환율|부동산|투자",
  US: "economy|stock market|investing|inflation|interest rates|federal reserve",
};
const ISSUE_ECONOMY_QUERY = {
  KR: "경제|증시|금리|환율|유가|물가|부동산|관세",
  US: "economy|stock market|oil prices|inflation|interest rates|tariffs",
};
const WORLD_QUERY = {
  KR: "전쟁|공습|미사일|분쟁|휴전|침공|북한|중동",
  US: "war|airstrike|missile|ceasefire|invasion|conflict|sanctions",
};
const ECONOMY_WORDS =
  /경제|재테크|주식|증시|주가|코스피|코스닥|나스닥|금리|환율|부동산|집값|청약|투자|물가|인플레|연준|비트코인|가상화폐|암호화폐|ETF|배당|연금|관세|유가|원유|국채|금값|수출|경기침체|한국은행|블랙먼데이|\b(econom(y|ic|ics)|stocks?|stock market|invest(ing|ors?|ment)|inflation|recession|interest rates?|federal reserve|nasdaq|wall street|bitcoin|crypto|tariffs?|housing market|oil prices?|crude|opec)\b/i;
const WORLD_WORDS =
  /전쟁|공습|미사일|폭격|분쟁|휴전|종전|침공|교전|참전|파병|핵실험|핵무기|핵잠수함|무력|군사|미군|북한|김정은|이란|이스라엘|하마스|헤즈볼라|우크라|푸틴|중동|나토|제재|정상회담|대만해협|\b(wars?|air ?strikes?|strikes?|missiles?|bomb(s|ed|ing)?|ceasefire|invasion|conflict|troops|military|nuclear|sanctions?|iran|israel|gaza|hamas|hezbollah|ukraine|putin|nato|north korea|middle east)\b/i;
const ENGLISH_NEWS_COUNTRIES = ["US", "GB", "CA", "AU"];

// 이슈가 아니면 빈 문자열. 유가와 공습이 함께 나오면 전쟁·분쟁으로 봅니다.
function trendTopic(v, region) {
  if (region === "US" && !ENGLISH_NEWS_COUNTRIES.includes(v.country)) return "";
  if (!ISSUE_CATEGORIES.includes(v.category)) return "";
  if (WORLD_WORDS.test(v.title)) return "world";
  if (ECONOMY_WORDS.test(v.title)) return "economy";
  return v.category === NEWS_CATEGORY ? "news" : "";
}

// 큰 이슈부터 놓되, 같은 이슈만 줄줄이 나오지 않도록 이미 나온 이슈와 분야는 조금씩 뒤로 미룹니다.
function orderIssues(videos, now) {
  const keywords = rankKeywords(videos).filter((k) => k.channels >= 3);
  const list = videos.map((v) => {
    const title = keywordKey(v.title);
    const issue = keywords.find((k) => title.includes(keywordKey(k.word))); // 가장 많은 채널이 다룬 말
    const score = Math.log10(1 + viewsPerHour(v, now)) + 0.8 * Math.log10(issue ? issue.channels : 1) + (v.topic === "news" ? 0 : 0.5);
    return { v, issue: issue?.word, score };
  });
  const seen = {};
  const ordered = [];
  const value = (x) => x.score - 0.12 * (seen[x.issue] || 0) - 0.06 * (seen[x.v.topic] || 0);
  while (list.length) {
    let best = 0;
    for (let i = 1; i < list.length; i++) if (value(list[i]) > value(list[best])) best = i;
    const [x] = list.splice(best, 1);
    if (x.issue) seen[x.issue] = (seen[x.issue] || 0) + 1;
    seen[x.v.topic] = (seen[x.v.topic] || 0) + 1;
    ordered.push(x.v);
  }
  return ordered;
}

async function fetchHot(env, region) {
  const base = trendSearchParams(region, 24);
  const pages = await searchAll(env, [
    { ...base, videoCategoryId: NEWS_CATEGORY },
    // 방금 터진 뉴스는 하루치 조회수 순위에 못 들 수 있어 최근 8시간을 따로 찾습니다.
    { ...trendSearchParams(region, 8), videoCategoryId: NEWS_CATEGORY },
    { ...base, q: WORLD_QUERY[region] },
    { ...base, q: ISSUE_ECONOMY_QUERY[region] },
  ]);
  const videos = (await fetchVideosByIds(env, videoIdsOf(pages), { keepTags: true }))
    .filter((v) => isKoreanVideo(v) === (region === "KR"))
    .map((v) => ({ ...v, topic: trendTopic(v, region) }))
    .filter((v) => v.topic);
  return { videos: orderIssues(videos, Date.now()).map(({ tags, ...v }) => v), searches: pages.length };
}

async function fetchRising(env, region) {
  const now = Date.now();
  const params = trendSearchParams(region, 7 * 24);

  const found = new Map();
  let searches = 0;
  let pageToken = "";
  // regionCode는 "그 나라에서 볼 수 있는 영상"이라 다른 나라 영상이 섞입니다.
  // 걸러낸 뒤 개수가 모자랄 때만 다음 페이지를 더 검색합니다.
  do {
    try {
      const page = await youtubeGet(youtubeUrl(env, "search", { ...params, ...(pageToken ? { pageToken } : {}) }));
      searches += 1;
      pageToken = page.nextPageToken || "";
      const ids = [...new Set((page.items || []).map((i) => i?.id?.videoId).filter(Boolean))].filter((id) => !found.has(id));
      if (!ids.length) break;
      const videos = dropAiMusic(await addChannelInfo(env, await fetchVideos(env, { id: ids.join(",") })));
      for (const v of videos) if (isKoreanVideo(v) === (region === "KR")) found.set(v.id, v);
    } catch (err) {
      if (!found.size) throw err;
      console.error("트렌드 추가 조회 실패", String(err));
      break;
    }
  } while (pageToken && found.size < TREND_ENOUGH && searches < TREND_MAX_PAGES);

  return { videos: [...found.values()].sort((a, b) => risingScore(b, now) - risingScore(a, now)), searches };
}

/* 키워드 순위: YouTube가 검색어 순위를 제공하지 않아, 인기 영상의 제목과 태그에 많이 나온 말로 순위를 만듭니다.
   한 채널이 같은 말을 반복해도 순위가 오르지 않도록 서로 다른 채널 수를 중심으로 봅니다. */
const KEYWORD_MAX = 100;
const KEYWORD_MAX_LENGTH = 20;
const STOPWORDS = new Set(
  (`영상 뉴스 자막뉴스 뉴스특보 특보 유튜브 쇼츠 이유 오늘 어제 내일 지금 진짜 정말 결국 속보 단독 라이브 실시간 방송 생방송 공식 하이라이트 풀버전 풀영상 다시보기 모음 모음집
   충격 반응 사람 사람들 우리 이것 그것 저것 이거 그거 그냥 최초 공개 최고 최신 최근 현장 순간 모두 역대급 레전드 대박 무조건 절대 바로 갑자기 드디어 아직 이미 먼저 다시 함께 가장 너무 매우 제일 완전 역시
   이번 이제 요즘 올해 작년 내년 새해 하루 시간 만에 때문 정도 이상 이하 이후 이전 사이 동안 중에 대한 위한 통해 위해 대해 그리고 하지만 그런데 그래서 근데 만약 혹시 과연 어떻게 무엇 무슨 어떤 누가 누구 언제 어디 여기 저기 거기 얼마 몇
   하나 둘 번째 첫 두 세 한 그 이 저 것 수 등 및 더 안 못 잘 왜 또 내 제 나 너 내가 네가 제가 나는 당신 여러분 자신 모든 전부 진심 정체 비밀 방법 추천 후기 리뷰 총정리 정리 요약 분석 전망 이슈 화제 논란 영상공개 예고 예고편 본방 회차 편집 구독 좋아요 댓글 채널
   한국 국내 해외 세계 전세계 오전 오후 아침 저녁 새벽 사실 상황 문제 결과 시작 마지막 처음 엄마 아빠 아들 딸 남자 여자 친구 아이
   없이 것도 아무 깜짝 체크 모아보기 등장 일이 결산 친구들 직접 많이 핵심 나라 만들어 이게 그게 계속 살다살다 이렇게 그렇게 저렇게 온다 간다 몰래 첫날 최대 최저 최악 최소 근황 통합본 몰아보기 원곡 분위기 인생 조건 발칵 곳곳 전국 수상 대상 교수 박사 선수 대표 유튜버 사건 경고 대결 직캠 무대 본방송 1부 2부 3부 4부 가지 모습 이야기 생각 마음 소식 기자 앵커 특집 회장 의원 누나 오빠 언니 형 ` +
  `the and for with from that this you your are was were has have had not but all can will just how why what when who where which his her him she they them their our its it's i'm don't out about into over after before more most than then there here
   new live full video videos official shorts short news today tonight now breaking update latest watch first last best top vs ft feat part episode ep day days week year years time world one two three get gets got make makes made like be been is in on of to at by as an or if it he we my me no so do does did up off us
   says say said goes going go back really very every never ever still only also big people man woman thing things way highlights trailer teaser clip clips music song lyrics audio mv hd 4k reaction reacts report analysis show game channel subscribe youtube viral trending explained secret real reason insane own see buy test story facts season released review pre-teaser updates hindi dubbed tamil telugu eng sub kor cc eating mukbang superhit blockbuster january february march april may june july august september october november december monday tuesday wednesday thursday friday saturday sunday amid could would should during under against being while down`).split(/\s+/)
);
// 긴 조사부터 확인합니다.
const PARTICLES = /(에서는|에게서|으로는|이라는|이라고|까지도|에서|에게|한테|으로|이랑|까지|부터|처럼|보다|마다|이나|라는|라고|은|는|이|가|을|를|의|에|와|과|도|로|만|랑|야)$/;
const VERB_ENDINGS = /(습니다|입니다|니다|세요|네요|어요|아요|해요|예요|이유|했다|한다|된다|됐다|났다|없다|있다|이다|하다|던|했던|하는|있는|없는|되는|라는|다는|하고|하면|해서|지만|려고|면서|자마자|더니|는데|은데|ㄴ데|할까|일까|을까|인가|는가|려면|아서|어서|했더니|않은|않는|않고|같은|이런|저런|그런|모르는|나온|나오는|만든|만드는|했는데|됐|했|된|될|할|겠|려|죠|까|네|냐|듯|채|며|적인|로운|스러운|서운|려운|거운|어난|아난|[가-힣]{2}한|지고|어질|라고요)$/;
// "다"로 끝나면 대개 서술어입니다. (예: 미쳤다)
const NOUNS_IN_DA = /(캐나다|판다|혼다|바다|우간다|르완다|플로리다|람다|소다|수다)$/;
const DATE_OR_COUNT = /^\d[\d.,]*([a-z%]{1,3}|년|월|일|시|분|초|개|명|만|억|조|원|회|위|화|살|세|차|대|배|번|년대|만원|억원|만에|일차|가지|부|부작|강|편|화차|km|kg)?$|^ep\.?\d*$|\d{5,}/;

const keywordKey = (s) => s.toLowerCase().replace(/[\s#_·-]+/g, "");

function isUsableKeyword(word) {
  const key = keywordKey(word);
  const hangul = HANGUL.test(key);
  return (
    /^[\p{L}\p{N}\s.&'’·-]+$/u.test(word) &&
    /^[\p{Script=Hangul}\p{Script=Latin}\p{N}\s.&'’·-]+$/u.test(word) &&
    key.length >= (hangul ? 2 : 3) &&
    word.length <= KEYWORD_MAX_LENGTH &&
    !STOPWORDS.has(key) &&
    !STOPWORDS.has(word.toLowerCase()) &&
    !DATE_OR_COUNT.test(key)
  );
}

function titleWords(title) {
  return title
    .normalize("NFC")
    .replace(/[’`]/g, "'")
    .split(/[^\p{L}\p{N}'.&-]+/u)
    .map((w) => w.replace(/^['.&-]+|['.&-]+$/g, "").replace(/'s$/i, ""))
    .filter(Boolean);
}

// 영상 목록 → [{ word, count(영상 수), channels, views }]. skip(v, key)가 참이면 그 영상에서는 세지 않습니다.
function rankKeywords(videos, skip = () => false) {
  const rows = videos.map((v) => ({
    v,
    words: titleWords(v.title),
    tags: (v.tags || []).map((t) => t.normalize("NFC").replace(/^#/, "").trim()).filter((t) => t.split(/\s+/).length <= 3),
    compactTitle: keywordKey(v.title),
    compactChannel: keywordKey(v.channel),
  }));

  // 그대로 쓰인 말의 목록. "환율이"에서 "이"를 떼어도 되는지 확인할 때 씁니다.
  const known = new Map();
  const tagKeys = new Set();
  for (const { words, tags } of rows) {
    for (const w of new Set(words.map(keywordKey))) known.set(w, (known.get(w) || 0) + 1);
    for (const t of tags) tagKeys.add(keywordKey(t));
  }
  const isKnown = (key) => known.has(key) || tagKeys.has(key);
  const stem = (word) => {
    if (!HANGUL.test(word)) {
      const singular = word.replace(/(?<=[a-z]{3})s$/i, ""); // Stocks → Stock
      return singular !== word && isKnown(keywordKey(singular)) ? singular : word;
    }
    const clear = word.replace(/(은|는|이|을|를|의|에서|에게)$/, "");
    if (clear !== word && clear.length >= 4) return clear; // 한국은행이 → 한국은행
    const base = word.replace(PARTICLES, "");
    if (base !== word && base.length >= 2 && isKnown(keywordKey(base))) return base;
    return word;
  };
  const isNoun = (word) => tagKeys.has(keywordKey(word)) || !(HANGUL.test(word) && (VERB_ENDINGS.test(word) || (/다$/.test(word) && !NOUNS_IN_DA.test(word)) || /(은|는|을|를|의|에|에서|에게|으로)$/.test(word)));

  const found = new Map();
  for (const { v, words, tags, compactTitle, compactChannel } of rows) {
    const inVideo = new Map(); // key → [표기, 제목에 있는지]
    let before = "";
    for (const raw of words) {
      const word = stem(raw);
      const usable = isUsableKeyword(word) && isNoun(word);
      if (usable) inVideo.set(keywordKey(word), [word, true]);
      // 나란히 쓰인 두 단어 (예: Stock Market, 금리 인하)
      const pair = `${before} ${word}`;
      if (usable && before && before !== word && isUsableKeyword(pair)) inVideo.set(keywordKey(pair), [pair, true]);
      before = usable && word === raw ? word : "";
    }
    for (const tag of tags) {
      const key = keywordKey(tag);
      if (isUsableKeyword(tag) && !inVideo.has(key)) inVideo.set(key, [tag, compactTitle.includes(key)]);
    }
    for (const [key, [word, inTitle]] of inVideo) {
      if (compactChannel.includes(key) || skip(v, key)) continue; // 방송사 이름 등 자기 채널 이름
      if (!found.has(key)) found.set(key, { key, forms: {}, ids: new Set(), channels: new Map(), views: 0, titles: 0 });
      const k = found.get(key);
      k.forms[word] = (k.forms[word] || 0) + 1;
      k.ids.add(v.id);
      k.views += v.views;
      k.titles += inTitle ? 1 : 0;
      k.channels.set(v.channelId, Math.max(k.channels.get(v.channelId) || 0, v.views));
    }
  }

  const ranked = [...found.values()]
    .filter((k) => k.channels.size >= 2 && k.titles >= 1)
    .map((k) => ({ ...k, score: [...k.channels.values()].reduce((sum, views) => sum + Math.log10(10 + views), 0) }))
    .sort((a, b) => b.score - a.score || b.views - a.views);

  const overlap = (a, b) => [...a.ids].filter((id) => b.ids.has(id)).length / a.ids.size;
  // 한 단어가 거의 늘 같은 두 단어로 쓰이면 두 단어 쪽을 남기고(Dulquer → Dulquer Salmaan),
  // 그 밖에 거의 같은 영상들을 가리키는 비슷한 말은 순위가 높은 하나만 남깁니다.
  const kept = [];
  for (const k of ranked) {
    const similar = (o) => o.key !== k.key && (o.key.includes(k.key) || k.key.includes(o.key));
    const longer = ranked.find((o) => o.key.length > k.key.length && similar(o) && overlap(k, o) >= 0.6);
    const pick = longer || k;
    if (kept.includes(pick) || kept.some((o) => (o.key.includes(pick.key) || pick.key.includes(o.key)) && overlap(pick, o) >= 0.6)) continue;
    kept.push(pick);
    if (kept.length >= KEYWORD_MAX) break;
  }
  return kept.map((k) => ({
    word: Object.entries(k.forms).sort((a, b) => b[1] - a[1])[0][0],
    count: k.ids.size,
    channels: k.channels.size,
    views: k.views,
  }));
}

/* 키워드 순위 (/api/keywords): 최근 3일 인기 영상에서 키워드를 뽑아 최대 100위까지 돌려줍니다. */
async function handleKeywords(env, url, corsHeaders) {
  const region = url.searchParams.get("region") || "";
  if (!["KR", "US"].includes(region)) return jsonResponse({ error: "올바르지 않은 요청입니다." }, 400, corsHeaders);
  if (!env.YT_API_KEY) {
    return jsonResponse({ error: "서버에 YT_API_KEY가 설정되지 않았습니다." }, 500, corsHeaders);
  }

  const cacheKey = `keyword:v1:${region}`;
  const saved = url.searchParams.get("refresh") === "fresh" ? null : await readCache(env, cacheKey);
  if (saved) return jsonResponse({ ...saved, searches: 0 }, 200, corsHeaders);

  try {
    const base = trendSearchParams(region, 72);
    const list = [base, { ...base, videoCategoryId: NEWS_CATEGORY }, { ...base, q: ECONOMY_QUERY[region] }];
    const settled = await Promise.allSettled(list.map((params) => searchAll(env, [params])));
    const pages = settled.map((r) => (r.status === "fulfilled" ? r.value : []));
    const searches = pages.flat().length;
    if (!searches) throw settled[0].reason;

    const [general, economy] = [videoIdsOf([...pages[0], ...pages[1]]), videoIdsOf(pages[2])];
    const [searched, chart] = await Promise.all([
      fetchVideosByIds(env, [...new Set([...general, ...economy])], { keepTags: true }),
      // 공식 인기 차트는 검색 횟수를 쓰지 않습니다. 실패해도 나머지로 순위를 만듭니다.
      fetchChart(env, region, { keepTags: true }).then((r) => r.videos).catch(() => []),
    ]);
    const videos = [...new Map([...searched, ...chart].map((v) => [v.id, v])).values()].filter((v) =>
      region === "KR" ? isKoreanVideo(v) : ENGLISH_NEWS_COUNTRIES.includes(v.country)
    );

    // "경제", "주식"처럼 우리가 검색에 쓴 말은 그 검색으로만 찾은 영상에서는 세지 않습니다.
    const queryWords = new Set(ECONOMY_QUERY[region].split("|").flatMap((q) => [q, ...q.split(" ")]).map(keywordKey));
    const elsewhere = new Set([...general, ...chart.map((v) => v.id)]);
    const keywords = rankKeywords(videos, (v, key) => queryWords.has(key) && !elsewhere.has(v.id));

    const data = { keywords, videoCount: videos.length, fetched_at: Date.now() };
    // 일부 검색이 실패한 결과는 저장하지 않습니다.
    if (keywords.length && searches === list.length) await writeCache(env, cacheKey, data);
    return jsonResponse({ ...data, searches }, 200, corsHeaders);
  } catch (err) {
    return youtubeErrorResponse(err, corsHeaders);
  }
}

function parseEnvEmails(env) {
  return String(env.ALLOWED_EMAILS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

async function getAllowedEmails(env) {
  const envList = parseEnvEmails(env);
  const seedList = Array.from(new Set([ADMIN_EMAIL, ...envList]));

  if (!env.ALLOWED_USERS_KV) {
    return seedList;
  }

  const raw = await env.ALLOWED_USERS_KV.get("allowed_emails");
  if (!raw) {
    await env.ALLOWED_USERS_KV.put("allowed_emails", JSON.stringify(seedList));
    return seedList;
  }

  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return seedList;
    return Array.from(
      new Set([
        ADMIN_EMAIL,
        ...parsed.map((e) => String(e).trim().toLowerCase()).filter(Boolean),
      ])
    );
  } catch {
    return seedList;
  }
}

async function saveAllowedEmails(env, list) {
  const normalized = Array.from(
    new Set([
      ADMIN_EMAIL,
      ...list.map((e) => String(e).trim().toLowerCase()).filter(Boolean),
    ])
  );
  await env.ALLOWED_USERS_KV.put("allowed_emails", JSON.stringify(normalized));
  return normalized;
}

function parseIsoDurationToSec(iso) {
  if (!iso) return null;
  const match = String(iso).match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!match) return null;
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2] || 0);
  const seconds = Number(match[3] || 0);
  return hours * 3600 + minutes * 60 + seconds;
}

async function verifyGoogleToken(idToken, expectedClientId) {
  try {
    const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
    if (!res.ok) return null;
    const payload = await res.json();
    if (expectedClientId && payload.aud !== expectedClientId) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

/* 즐겨찾기 / 검색어 기록
   항목마다 KV 키를 따로 써서, 연속으로 눌러도 서로 덮어쓰지 않습니다. */
const HISTORY_TTL_SEC = 180 * 24 * 60 * 60;

function subscriberRatio(v) {
  return v.subscribers > 0 ? v.views / v.subscribers : 0;
}

function userPrefix(kind, email) {
  return `${kind}:${encodeURIComponent(email)}:`;
}

async function historyKey(email, q) {
  const bytes = new TextEncoder().encode(q.toLowerCase());
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return userPrefix("hist", email) + toBase64Url(hash);
}

async function recordSearch(env, email, rawQuery) {
  const q = rawQuery.replace(/\s+/g, " ").slice(0, 100);
  const key = await historyKey(email, q);
  const { metadata } = await env.ALLOWED_USERS_KV.getWithMetadata(key);
  await env.ALLOWED_USERS_KV.put(key, "1", {
    metadata: { q, n: (metadata?.n || 0) + 1, t: Date.now() },
    expirationTtl: HISTORY_TTL_SEC,
  });
}

async function listMetadata(env, prefix) {
  const out = [];
  let cursor;
  do {
    const page = await env.ALLOWED_USERS_KV.list({ prefix, cursor });
    for (const k of page.keys) if (k.metadata) out.push(k.metadata);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

// KV 메타데이터 한도(1024바이트)에 맞춰 필요한 값만 저장
function toFavorite(v) {
  const num = (x) => Math.max(0, Math.round(Number(x) || 0));
  const fav = {
    id: String(v.id),
    title: String(v.title || "").slice(0, 100),
    channel: String(v.channel || "").slice(0, 60),
    channelId: /^UC[\w-]{22}$/.test(v.channelId) ? v.channelId : "",
    published_ts: String(v.published_ts || "").slice(0, 30),
    views: num(v.views),
    likes: num(v.likes),
    comments: Number.isFinite(v.comments) ? num(v.comments) : null,
    ai_music: v.ai_music === true,
    subscribers: num(v.subscribers),
    duration_sec: num(v.duration_sec),
    is_shorts: Boolean(v.is_shorts),
    saved_at: Date.now(),
  };
  const size = () => new TextEncoder().encode(JSON.stringify(fav)).length;
  while (size() > 1000 && fav.title) fav.title = fav.title.slice(0, -5);
  return fav;
}

async function handleLibrary(request, env, url, email, corsHeaders) {
  const kv = env.ALLOWED_USERS_KV;
  if (!kv) {
    return jsonResponse({ error: "Cloudflare KV(ALLOWED_USERS_KV)가 바인딩되지 않았습니다." }, 500, corsHeaders);
  }

  try {
    if (url.pathname === "/api/library" && request.method === "GET") {
      const [favorites, history] = await Promise.all([
        listMetadata(env, userPrefix("fav", email)),
        listMetadata(env, userPrefix("hist", email)),
      ]);
      return jsonResponse({ favorites, history }, 200, corsHeaders);
    }

    if (url.pathname === "/api/favorites" && ["POST", "DELETE"].includes(request.method)) {
      const body = await request.json().catch(() => ({}));
      const id = String(body.id || "");
      if (!/^[\w-]{11}$/.test(id)) {
        return jsonResponse({ error: "올바르지 않은 영상입니다." }, 400, corsHeaders);
      }
      const key = userPrefix("fav", email) + id;
      if (request.method === "DELETE") {
        await kv.delete(key);
        return jsonResponse({ ok: true }, 200, corsHeaders);
      }
      const favorite = toFavorite(body);
      await kv.put(key, "1", { metadata: favorite });
      return jsonResponse({ ok: true, favorite }, 200, corsHeaders);
    }

    if (url.pathname === "/api/history" && request.method === "DELETE") {
      const body = await request.json().catch(() => ({}));
      const q = String(body.q || "").trim();
      if (!q) return jsonResponse({ error: "검색어를 지정하세요." }, 400, corsHeaders);
      await kv.delete(await historyKey(email, q));
      return jsonResponse({ ok: true }, 200, corsHeaders);
    }
  } catch (err) {
    console.error("저장소 오류", err);
    return jsonResponse({ error: "저장소에 일시적인 문제가 있습니다. 잠시 후 다시 시도해 주세요." }, 503, corsHeaders);
  }

  return jsonResponse({ error: "Method Not Allowed" }, 405, corsHeaders);
}

/* 채널별 최근 영상 15개의 조회수.
   Workers 무료 요금제의 외부 호출 한도(요청당 50회) 때문에 한 번에 25개 채널까지만 처리합니다. */
async function handleChannelBaseline(env, url, corsHeaders) {
  if (!env.YT_API_KEY) {
    return jsonResponse({ error: "서버에 YT_API_KEY가 설정되지 않았습니다." }, 500, corsHeaders);
  }
  const ids = [...new Set((url.searchParams.get("ids") || "").split(","))]
    .filter((id) => /^UC[\w-]{22}$/.test(id))
    .slice(0, 25);

  let quota = 0;
  const callYouTube = async (path, params) => {
    quota += 1;
    const u = new URL(`https://www.googleapis.com/youtube/v3/${path}`);
    for (const [k, v] of Object.entries({ ...params, key: env.YT_API_KEY })) u.searchParams.set(k, v);
    const res = await fetch(u.toString());
    if (res.status === 404) return { items: [] };
    if (!res.ok) throw new Error(`YouTube ${path} ${res.status}`);
    return res.json();
  };

  const channels = {};
  const owner = new Map();
  await Promise.all(
    ids.map(async (id) => {
      try {
        // 업로드 재생목록 ID는 채널 ID의 UC를 UU로 바꾼 값입니다.
        const data = await callYouTube("playlistItems", {
          part: "contentDetails",
          playlistId: `UU${id.slice(2)}`,
          maxResults: "15",
        });
        channels[id] = [];
        for (const item of data.items || []) {
          if (item.contentDetails?.videoId) owner.set(item.contentDetails.videoId, id);
        }
      } catch (err) {
        console.error("채널 조회 실패", id, String(err));
      }
    })
  );

  const videoIds = [...owner.keys()];
  const batches = [];
  for (let i = 0; i < videoIds.length; i += 50) batches.push(videoIds.slice(i, i + 50));
  await Promise.all(
    batches.map(async (batch) => {
      try {
        const data = await callYouTube("videos", {
          part: "statistics,contentDetails,player",
          ...PLAYER_SIZE,
          id: batch.join(","),
        });
        for (const item of data.items || []) {
          channels[owner.get(item.id)]?.push({
            id: item.id,
            views: Number(item.statistics?.viewCount || 0),
            shorts: isShortsVideo(item),
          });
        }
      } catch (err) {
        console.error("영상 조회 실패", String(err));
        // 일부만 받은 채널은 잘못된 기준값이 되므로 결과에서 뺍니다.
        for (const id of batch) delete channels[owner.get(id)];
      }
    })
  );

  return jsonResponse({ channels, quota_used: quota }, 200, corsHeaders);
}

/* 자체 세션 토큰: yts1.<payload>.<HMAC-SHA256 서명> */
async function getSessionKey(secret) {
  if (!secret || String(secret).length < 32) return null;
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

function toBase64Url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromBase64Url(str) {
  const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
}

async function createSessionToken(email, secret) {
  const key = await getSessionKey(secret);
  if (!key) return null;
  const exp = Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000;
  const payload = toBase64Url(new TextEncoder().encode(JSON.stringify({ email, exp })));
  const data = `${SESSION_PREFIX}.${payload}`;
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return `${data}.${toBase64Url(new Uint8Array(sig))}`;
}

async function verifySessionToken(token, secret) {
  try {
    const key = await getSessionKey(secret);
    const parts = token.split(".");
    if (!key || parts.length !== 3) return null;
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      fromBase64Url(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
    );
    if (!valid) return null;
    const { email, exp } = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1])));
    if (!email || !(exp > Date.now())) return null;
    return { email, email_verified: true };
  } catch {
    return null;
  }
}

function jsonResponse(data, status, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}
