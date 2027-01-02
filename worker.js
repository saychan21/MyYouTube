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

    // 검색어 없이 보는 핫 트렌드 / 급상승 / 인기 차트
    if (url.pathname === "/api/trends") {
      return handleTrends(env, url, corsHeaders);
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

async function fetchVideosByIds(env, ids) {
  const batches = [];
  for (let i = 0; i < ids.length; i += 50) batches.push(ids.slice(i, i + 50));
  const lists = await Promise.all(
    batches.map(async (batch) => addChannelInfo(env, await fetchVideos(env, { id: batch.join(",") })))
  );
  return dropAiMusic(lists.flat());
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
function dropAiMusic(videos) {
  const duets = {};
  for (const v of videos) {
    const duet = v.ai_music && duetOf(v.title);
    if (duet) duets[duet] = (duets[duet] || 0) + 1;
  }
  return videos
    .filter((v) => !v.ai_music && !(v.subscribers < 100000 && duets[duetOf(v.title)] >= 2))
    .map(({ ai_music, musical, ...v }) => v);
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

/* 핫 트렌드 / 급상승 / 인기 차트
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

  const cacheKey = `trend:v5:${region}:${type}`;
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

async function fetchChart(env, region) {
  const videos = await fetchVideos(env, { chart: "mostPopular", regionCode: region, maxResults: "50" });
  return { videos: dropAiMusic(await addChannelInfo(env, videos)), searches: 0 };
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

/* 핫 트렌드: 경제·재테크와 뉴스·이슈를 따로 찾아 먼저 보여 주고, 나머지 분야를 뒤에 붙입니다. */
const NEWS_CATEGORY = "25"; // YouTube의 "뉴스/정치"
const TOPIC_MAX_ITEMS = 20;
const ECONOMY_QUERY = {
  KR: "경제|재테크|주식|증시|금리|환율|부동산|투자",
  US: "economy|stock market|investing|inflation|interest rates|federal reserve",
};
const ECONOMY_WORDS =
  /경제|재테크|주식|증시|주가|코스피|코스닥|나스닥|금리|환율|부동산|집값|청약|투자|물가|인플레|연준|비트코인|가상화폐|암호화폐|ETF|배당|연금|관세|\b(econom(y|ic|ics)|stocks?|stock market|invest(ing|ors?|ment)|inflation|recession|interest rates?|federal reserve|nasdaq|wall street|bitcoin|crypto|tariffs?|housing market)\b/i;
const ENGLISH_NEWS_COUNTRIES = ["US", "GB", "CA", "AU"];

function trendTopic(v, region) {
  if (region === "US" && !ENGLISH_NEWS_COUNTRIES.includes(v.country)) return "";
  if (ECONOMY_WORDS.test(v.title)) return "economy";
  return v.category === NEWS_CATEGORY ? "news" : "";
}

async function fetchHot(env, region) {
  const base = trendSearchParams(region, 24);
  const pages = await searchAll(env, [
    { ...base, q: ECONOMY_QUERY[region] },
    { ...base, videoCategoryId: NEWS_CATEGORY },
    base,
  ]);
  const videos = (await fetchVideosByIds(env, videoIdsOf(pages)))
    .filter((v) => isKoreanVideo(v) === (region === "KR"))
    .map((v) => ({ ...v, topic: trendTopic(v, region) }))
    .sort((a, b) => b.views - a.views);

  // 경제 영상이 조회수가 큰 뉴스에 밀리지 않도록 번갈아 놓습니다.
  const pick = (topic) => videos.filter((v) => v.topic === topic).slice(0, TOPIC_MAX_ITEMS);
  const [economy, news] = [pick("economy"), pick("news")];
  const first = [];
  for (let i = 0; i < Math.max(economy.length, news.length); i++) {
    if (economy[i]) first.push(economy[i]);
    if (news[i]) first.push(news[i]);
  }
  return { videos: [...first, ...videos.filter((v) => !v.topic)], searches: pages.length };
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
