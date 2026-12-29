/**
 * Technical profile validation, caching, streak/IST helpers & on-demand analytics for:
 * - LeetCode (read-only LeetCode Status Tracker integration + public LeetCode GraphQL)
 * - GitHub (official public REST API + optional server-side GITHUB_TOKEN GraphQL contributions)
 *
 * Strictly SSRF-safe: only validated usernames are interpolated into approved provider URLs.
 * HackerRank and other platforms are intentionally excluded from active functionality.
 */

const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const REFRESH_COOLDOWN_MS = 60 * 1000; // 1 minute manual refresh cooldown (LeetCode)
const GITHUB_REFRESH_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes manual refresh cooldown (GitHub)
const FETCH_TIMEOUT_MS = 8000;
const analyticsCache = new Map();
const inFlightRequests = new Map();
let githubRateLimitUntil = 0; // Global circuit breaker from GitHub Retry-After / x-ratelimit-reset

function resetGitHubRateLimit() {
  githubRateLimitUntil = 0;
}

function updateGitHubRateLimit(headers) {
  if (!headers || typeof headers.get !== "function") return;
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs > 0) {
      githubRateLimitUntil = Math.max(githubRateLimitUntil, Date.now() + secs * 1000);
      return;
    }
  }
  const remaining = headers.get("x-ratelimit-remaining");
  const reset = headers.get("x-ratelimit-reset");
  if (remaining === "0" && reset) {
    const resetMs = Number(reset) * 1000;
    if (Number.isFinite(resetMs) && resetMs > Date.now()) {
      githubRateLimitUntil = Math.max(githubRateLimitUntil, resetMs);
    }
  }
}

const ALLOWED_PLATFORMS = ["leetcode", "github"];

const PLATFORM_CONFIG = {
  leetcode: {
    label: "LeetCode",
    hosts: ["leetcode.com", "www.leetcode.com"],
    baseUrl: "https://leetcode.com/u/",
    usernameRegex: /^[a-zA-Z0-9_-]{1,40}$/,
    pathPrefixRegex: /^\/(?:u\/)?([a-zA-Z0-9_-]{1,40})\/?$/,
  },
  github: {
    label: "GitHub",
    hosts: ["github.com", "www.github.com"],
    baseUrl: "https://github.com/",
    usernameRegex: /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/,
    pathPrefixRegex: /^\/([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?)\/?$/,
  },
};

function clearCacheForKey(cacheKey) {
  analyticsCache.delete(cacheKey);
}

function clearCacheForYear(year) {
  const prefixLc = `leetcode:${year}:`;
  const prefixGh = `github:${year}:`;
  for (const key of analyticsCache.keys()) {
    if (key.startsWith(prefixLc) || key.startsWith(prefixGh)) {
      analyticsCache.delete(key);
    }
  }
}

function getCachedEntry(cacheKey) {
  const entry = analyticsCache.get(cacheKey);
  if (!entry) return null;
  const expired = Date.now() - entry.timestamp > CACHE_TTL_MS;
  return { ...entry, expired };
}

function setCached(cacheKey, data) {
  const now = Date.now();
  analyticsCache.set(cacheKey, { timestamp: now, data });
  return data;
}

/**
 * Returns cached analytics for a student/platform without making any external HTTP call.
 * Used by Admin batch overview & Excel exports to prevent N+1 / mass external API requests.
 */
function getCachedAnalyticsSnapshot({ platform, profileUrl, registerNumber, year }) {
  const parsed = validateTechnicalProfileLink(platform, profileUrl);
  if (!parsed.valid || !parsed.username) return null;
  const key =
    platform === "leetcode"
      ? `leetcode:${year || ""}:${registerNumber || ""}:${parsed.username.toLowerCase()}`
      : `github:${year || ""}:${parsed.username.toLowerCase()}`;
  const entry = analyticsCache.get(key);
  return entry ? entry.data : null;
}

/**
 * Validates and normalizes a profile input (username or full URL) for an approved platform.
 */
function validateTechnicalProfileLink(platform, rawInput) {
  const config = PLATFORM_CONFIG[platform];
  if (!config) {
    return { valid: false, error: `Unsupported platform: ${platform}` };
  }

  if (rawInput === null || rawInput === undefined || String(rawInput).trim() === "") {
    return { valid: true, url: "", username: "" };
  }

  const trimmed = String(rawInput).trim();
  let username = "";

  if (/^https?:\/\//i.test(trimmed) || trimmed.includes("/") || trimmed.includes(".")) {
    let parsedUrl;
    try {
      parsedUrl = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    } catch {
      return { valid: false, error: `Invalid ${config.label} URL.` };
    }

    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      return { valid: false, error: `Only https URLs are supported for ${config.label}.` };
    }

    const host = parsedUrl.hostname.toLowerCase();
    if (!config.hosts.includes(host)) {
      return {
        valid: false,
        error: `Invalid domain for ${config.label}. Use ${config.hosts[0]}.`,
      };
    }

    const match = parsedUrl.pathname.match(config.pathPrefixRegex);
    if (!match || !match[1]) {
      return { valid: false, error: `Could not extract a valid ${config.label} username from the URL.` };
    }
    username = match[1];
  } else {
    username = trimmed.replace(/^@/, "");
  }

  if (!config.usernameRegex.test(username)) {
    return { valid: false, error: `Invalid ${config.label} username format.` };
  }

  return {
    valid: true,
    username,
    url: `${config.baseUrl}${username}`,
  };
}

/**
 * Validates supplied LeetCode / GitHub profile fields. Ignores unsupported keys.
 */
function validateTechnicalProfilesPayload(payload = {}) {
  const updates = {};
  const errors = {};

  for (const platform of ALLOWED_PLATFORMS) {
    if (!Object.prototype.hasOwnProperty.call(payload, platform)) continue;
    const check = validateTechnicalProfileLink(platform, payload[platform]);
    if (!check.valid) {
      errors[platform] = check.error;
    } else {
      updates[platform] = check.url;
    }
  }

  return {
    valid: Object.keys(errors).length === 0,
    updates,
    errors,
  };
}

/**
 * Formats an ISO timestamp or Date in Indian Standard Time (IST, Asia/Kolkata).
 */
function formatIST(input, { dateOnly = false } = {}) {
  if (!input) return null;
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return null;

  const opts = { timeZone: "Asia/Kolkata" };
  const dateStr = new Intl.DateTimeFormat("en-IN", {
    ...opts,
    day: "2-digit",
    month: "short",
    year: "numeric",
  }).format(date);

  if (dateOnly) return dateStr;

  const timeStr = new Intl.DateTimeFormat("en-IN", {
    ...opts,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(date);

  return `${dateStr}, ${timeStr.toUpperCase()}`;
}

/**
 * Computes active days, current streak, longest streak, and most recent date
 * from a sorted array of { date: "YYYY-MM-DD", count: number }.
 * Date boundary: UTC date key (consistent with LeetCode submissionCalendar & GitHub calendar).
 */
function computeStreakStats(dailyEntries = [], referenceDate = new Date()) {
  if (!Array.isArray(dailyEntries) || dailyEntries.length === 0) {
    return {
      totalCount: 0,
      totalActiveDays: 0,
      currentStreak: 0,
      longestStreak: 0,
      mostRecentActivityDate: null,
    };
  }

  const byDate = new Map();
  let totalCount = 0;
  for (const item of dailyEntries) {
    if (!item?.date) continue;
    const c = Number(item.count || 0);
    totalCount += c;
    byDate.set(item.date, (byDate.get(item.date) || 0) + c);
  }

  const activeDates = [...byDate.entries()]
    .filter(([, count]) => count > 0)
    .map(([date]) => date)
    .sort();

  const totalActiveDays = activeDates.length;
  const mostRecentActivityDate = activeDates.length > 0 ? activeDates[activeDates.length - 1] : null;

  // Longest streak
  let longestStreak = 0;
  let running = 0;
  let prevMs = null;
  const DAY_MS = 24 * 60 * 60 * 1000;

  for (const dStr of activeDates) {
    const ms = Date.parse(`${dStr}T00:00:00Z`);
    if (prevMs !== null && Math.round((ms - prevMs) / DAY_MS) === 1) {
      running += 1;
    } else {
      running = 1;
    }
    if (running > longestStreak) longestStreak = running;
    prevMs = ms;
  }

  // Current streak (counts backward from today or yesterday)
  let currentStreak = 0;
  if (mostRecentActivityDate) {
    const todayStr = referenceDate.toISOString().slice(0, 10);
    const yesterdayStr = new Date(referenceDate.getTime() - DAY_MS).toISOString().slice(0, 10);
    let cursorMs = null;

    if ((byDate.get(todayStr) || 0) > 0) {
      cursorMs = Date.parse(`${todayStr}T00:00:00Z`);
    } else if ((byDate.get(yesterdayStr) || 0) > 0) {
      cursorMs = Date.parse(`${yesterdayStr}T00:00:00Z`);
    }

    while (cursorMs !== null) {
      const key = new Date(cursorMs).toISOString().slice(0, 10);
      if ((byDate.get(key) || 0) > 0) {
        currentStreak += 1;
        cursorMs -= DAY_MS;
      } else {
        break;
      }
    }
  }

  return {
    totalCount,
    totalActiveDays,
    currentStreak,
    longestStreak,
    mostRecentActivityDate,
  };
}

function parseLeetCodeCalendar(calendarJson) {
  if (!calendarJson) return [];
  let raw = {};
  try {
    raw = typeof calendarJson === "string" ? JSON.parse(calendarJson) : calendarJson;
  } catch {
    return [];
  }
  const dayMap = new Map();
  for (const [tsStr, countVal] of Object.entries(raw || {})) {
    const tsSec = Number(tsStr);
    const count = Number(countVal || 0);
    if (!Number.isFinite(tsSec) || !Number.isFinite(count)) continue;
    const dateKey = new Date(tsSec * 1000).toISOString().slice(0, 10);
    dayMap.set(dateKey, (dayMap.get(dateKey) || 0) + count);
  }
  return [...dayMap.entries()]
    .map(([date, count]) => ({ date, count }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Matches a placement student inside an array of LeetCode Status Tracker students.
 * Priority: registerNo (+ batch year) -> verified LeetCode username. Never matches by name alone.
 */
function matchLeetCodeTrackerStudent(trackerStudents = [], { registerNumber, graduationYear, leetcodeUsername } = {}) {
  if (!Array.isArray(trackerStudents) || trackerStudents.length === 0) return null;
  const regNorm = registerNumber !== undefined && registerNumber !== null ? String(registerNumber).trim() : "";
  const batchStartYear = graduationYear ? Number(graduationYear) - 4 : null;

  if (regNorm) {
    const byReg = trackerStudents.find((s) => {
      const sReg = String(s.registerNo || "").trim();
      const batchMatches = !batchStartYear || !s.batchYear || Number(s.batchYear) === batchStartYear;
      return sReg === regNorm && batchMatches;
    });
    if (byReg) return byReg;
  }

  if (leetcodeUsername) {
    const targetUser = leetcodeUsername.toLowerCase();
    const byUser = trackerStudents.find((s) => {
      const parsed = validateTechnicalProfileLink("leetcode", s.leetcodeLink);
      return parsed.valid && parsed.username && parsed.username.toLowerCase() === targetUser;
    });
    if (byUser) return byUser;
  }

  return null;
}

/**
 * Fetches LeetCode analytics with 6-hour caching, 1-minute manual refresh cooldown,
 * and concurrent request deduplication.
 */
async function fetchLeetCodeAnalytics({
  profileUrl,
  registerNumber,
  graduationYear,
  refresh = false,
  persistentCache = null,
  onCacheSave = null,
  fetchImpl = fetch,
} = {}) {
  const parsed = validateTechnicalProfileLink("leetcode", profileUrl);
  if (!parsed.valid || !parsed.username) {
    return {
      platform: "leetcode",
      profileUrl: parsed.url || "",
      username: "",
      configured: false,
      liveAnalyticsAvailable: false,
      message: "No LeetCode profile linked yet.",
    };
  }

  const cacheKey = `leetcode:${graduationYear || ""}:${registerNumber || ""}:${parsed.username.toLowerCase()}`;
  let cachedEntry = getCachedEntry(cacheKey);
  if (
    !cachedEntry &&
    persistentCache?.data &&
    persistentCache?.username?.toLowerCase() === parsed.username.toLowerCase() &&
    persistentCache?.fetchedAt
  ) {
    const pTs = new Date(persistentCache.fetchedAt).getTime();
    if (Number.isFinite(pTs) && pTs > 0) {
      cachedEntry = {
        timestamp: pTs,
        data: persistentCache.data,
        expired: Date.now() - pTs > CACHE_TTL_MS,
      };
      // Warm in-memory cache from persistent DB cache after server restart
      analyticsCache.set(cacheKey, { timestamp: pTs, data: persistentCache.data });
    }
  }
  if (cachedEntry) {
    const withinCooldown = Date.now() - cachedEntry.timestamp < REFRESH_COOLDOWN_MS;
    if (!cachedEntry.expired && (!refresh || withinCooldown)) {
      return { ...cachedEntry.data, cached: true, cooldownActive: refresh && withinCooldown };
    }
  }

  if (inFlightRequests.has(cacheKey)) {
    return inFlightRequests.get(cacheKey);
  }

  const task = (async () => {
    const trackerBaseUrl = (process.env.LEETCODE_TRACKER_API_URL || "").trim().replace(/\/+$/, "");
    let trackerMatch = null;

    if (trackerBaseUrl && graduationYear) {
      const batchStartYear = Number(graduationYear) - 4;
      for (const sec of ["A", "B", "C", "D"]) {
        try {
          const resp = await fetchWithTimeout(
            `${trackerBaseUrl}/api/students/${sec}/${batchStartYear}`,
            {},
            FETCH_TIMEOUT_MS,
            fetchImpl
          );
          if (!resp.ok) continue;
          const list = await resp.json();
          const found = matchLeetCodeTrackerStudent(list, {
            registerNumber,
            graduationYear,
            leetcodeUsername: parsed.username,
          });
          if (found) {
            trackerMatch = found;
            break;
          }
        } catch {
          // Tracker unreachable for this section; continue gracefully
        }
      }
    }

    let trackerStats = null;
    if (trackerMatch && Array.isArray(trackerMatch.statsHistory) && trackerMatch.statsHistory.length > 0) {
      const sorted = [...trackerMatch.statsHistory].sort(
        (a, b) => new Date(b.date || 0) - new Date(a.date || 0)
      );
      const latest = sorted[0];
      trackerStats = {
        source: "tracker",
        totalSolved: latest.total ?? null,
        easySolved: latest.easy ?? null,
        mediumSolved: latest.medium ?? null,
        hardSolved: latest.hard ?? null,
        lastTrackerUpdate: latest.date || null,
        history: sorted.slice(0, 12).reverse(),
      };
    }

    let graphqlStats = null;
    try {
      const query = `
        query getUserProfile($username: String!) {
          matchedUser(username: $username) {
            username
            profile { ranking userAvatar realName }
            submitStatsGlobal { acSubmissionNum { difficulty count } }
            languageProblemCount { languageName problemsSolved }
            badges { id displayName icon }
            userCalendar { submissionCalendar streak totalActiveDays }
          }
          userContestRanking(username: $username) {
            attendedContestsCount
            rating
            globalRanking
            topPercentage
          }
          userContestRankingHistory(username: $username) {
            attended
            rating
            ranking
            problemsSolved
            totalProblems
            contest { title startTime }
          }
          recentAcSubmissionList(username: $username, limit: 10) {
            id
            title
            titleSlug
            timestamp
            lang
          }
        }
      `;
      const gqlRes = await fetchWithTimeout(
        "https://leetcode.com/graphql",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Referer: "https://leetcode.com" },
          body: JSON.stringify({ query, variables: { username: parsed.username } }),
        },
        FETCH_TIMEOUT_MS,
        fetchImpl
      );

      if (gqlRes.ok) {
        const json = await gqlRes.json();
        const user = json?.data?.matchedUser;
        const contest = json?.data?.userContestRanking;
        const contestHistoryRaw = json?.data?.userContestRankingHistory;
        const recentAcRaw = json?.data?.recentAcSubmissionList;

        if (user) {
          const counts = {};
          (user.submitStatsGlobal?.acSubmissionNum || []).forEach((item) => {
            counts[item.difficulty] = item.count;
          });

          const dailyActivity = parseLeetCodeCalendar(user.userCalendar?.submissionCalendar);
          const consistency = computeStreakStats(dailyActivity);

          const attendedContests = (Array.isArray(contestHistoryRaw) ? contestHistoryRaw : [])
            .filter((c) => c && c.attended)
            .map((c) => {
              const title = c.contest?.title || "";
              const startSec = c.contest?.startTime;
              const startIso = startSec ? new Date(startSec * 1000).toISOString() : null;
              return {
                name: title,
                type: /biweekly/i.test(title) ? "Biweekly" : "Weekly",
                date: startIso,
                dateIST: startIso ? formatIST(startIso, { dateOnly: true }) : null,
                rank: c.ranking ?? null,
                problemsSolved: c.problemsSolved ?? null,
                totalProblems: c.totalProblems ?? null,
                rating: typeof c.rating === "number" ? Math.round(c.rating) : null,
              };
            });

          // Compute rating change reliably between consecutive attended entries
          for (let i = 0; i < attendedContests.length; i++) {
            if (i === 0 || attendedContests[i].rating === null || attendedContests[i - 1].rating === null) {
              attendedContests[i].ratingChange = null;
            } else {
              attendedContests[i].ratingChange = attendedContests[i].rating - attendedContests[i - 1].rating;
            }
          }

          const highestRating = attendedContests.reduce(
            (max, c) => (c.rating !== null && (max === null || c.rating > max) ? c.rating : max),
            null
          );

          const recentAccepted = (Array.isArray(recentAcRaw) ? recentAcRaw : []).map((sub) => {
            const iso = sub.timestamp ? new Date(Number(sub.timestamp) * 1000).toISOString() : null;
            return {
              id: sub.id || sub.titleSlug,
              title: sub.title,
              slug: sub.titleSlug,
              url: sub.titleSlug ? `https://leetcode.com/problems/${sub.titleSlug}/` : null,
              lang: sub.lang || null,
              timestamp: iso,
              timestampIST: iso ? formatIST(iso) : null,
            };
          });

          const lastAcceptedAt = recentAccepted[0]?.timestamp || null;
          const lastContest = attendedContests.length > 0 ? attendedContests[attendedContests.length - 1] : null;

          graphqlStats = {
            source: "leetcode-public",
            avatarUrl: user.profile?.userAvatar || null,
            displayName: user.profile?.realName || "",
            totalSolved: counts.All ?? null,
            easySolved: counts.Easy ?? null,
            mediumSolved: counts.Medium ?? null,
            hardSolved: counts.Hard ?? null,
            globalRanking: user.profile?.ranking ?? null,
            languages: (user.languageProblemCount || [])
              .filter((l) => l.problemsSolved > 0)
              .sort((a, b) => b.problemsSolved - a.problemsSolved)
              .slice(0, 8)
              .map((l) => ({ name: l.languageName, count: l.problemsSolved })),
            badges: (user.badges || []).slice(0, 12).map((b) => ({
              id: b.id,
              name: b.displayName,
              icon: b.icon && b.icon.startsWith("http") ? b.icon : null,
            })),
            dailyActivity,
            consistency: {
              ...consistency,
              calendarNote: "UTC daily buckets over the available annual submission calendar.",
              lastAcceptedAt,
              lastAcceptedIST: lastAcceptedAt ? formatIST(lastAcceptedAt) : null,
              lastContestDate: lastContest?.date || null,
              lastContestDateIST: lastContest?.dateIST || null,
            },
            recentAccepted,
            contest: contest
              ? {
                  attendedCount: contest.attendedContestsCount ?? attendedContests.length,
                  rating: typeof contest.rating === "number" ? Math.round(contest.rating) : null,
                  globalRanking: contest.globalRanking ?? null,
                  topPercentage: typeof contest.topPercentage === "number" ? Number(contest.topPercentage.toFixed(2)) : null,
                  highestRating,
                  history: attendedContests.slice(-20),
                }
              : attendedContests.length > 0
              ? {
                  attendedCount: attendedContests.length,
                  rating: lastContest?.rating ?? null,
                  globalRanking: null,
                  topPercentage: null,
                  highestRating,
                  history: attendedContests.slice(-20),
                }
              : null,
          };
        }
      }
    } catch {
      // Public GraphQL unreachable or rate-limited
    }

    if (!trackerStats && !graphqlStats) {
      if (cachedEntry?.data) {
        return { ...cachedEntry.data, stale: true, message: "Showing last cached data; refresh failed." };
      }
      return {
        platform: "leetcode",
        profileUrl: parsed.url,
        username: parsed.username,
        configured: true,
        liveAnalyticsAvailable: false,
        lastFetchedAt: new Date().toISOString(),
        lastFetchedIST: formatIST(new Date()),
        message: "Live LeetCode stats are temporarily unavailable.",
      };
    }

    const nowIso = new Date().toISOString();
    const result = {
      platform: "leetcode",
      profileUrl: parsed.url,
      username: parsed.username,
      avatarUrl: graphqlStats?.avatarUrl || null,
      displayName: graphqlStats?.displayName || "",
      configured: true,
      liveAnalyticsAvailable: true,
      source: trackerStats && graphqlStats ? "tracker+leetcode-public" : trackerStats ? "tracker" : "leetcode-public",
      trackerMatched: Boolean(trackerStats),
      totalSolved: trackerStats?.totalSolved ?? graphqlStats?.totalSolved ?? null,
      easySolved: trackerStats?.easySolved ?? graphqlStats?.easySolved ?? null,
      mediumSolved: trackerStats?.mediumSolved ?? graphqlStats?.mediumSolved ?? null,
      hardSolved: trackerStats?.hardSolved ?? graphqlStats?.hardSolved ?? null,
      globalRanking: graphqlStats?.globalRanking ?? null,
      languages: graphqlStats?.languages ?? [],
      badges: graphqlStats?.badges ?? [],
      dailyActivity: graphqlStats?.dailyActivity ?? [],
      consistency: graphqlStats?.consistency ?? null,
      recentAccepted: graphqlStats?.recentAccepted ?? [],
      contest: graphqlStats?.contest ?? null,
      practiceHistory: trackerStats?.history ?? [],
      lastTrackerUpdate: trackerStats?.lastTrackerUpdate ?? null,
      lastFetchedAt: nowIso,
      lastFetchedIST: formatIST(nowIso),
    };

    const cachedResult = setCached(cacheKey, result);
    if (typeof onCacheSave === "function") {
      try {
        await onCacheSave({
          username: parsed.username.toLowerCase(),
          fetchedAt: new Date(nowIso),
          data: result,
        });
      } catch (saveErr) {
        console.warn("Failed to persist LeetCode cache:", saveErr.message);
      }
    }
    return cachedResult;
  })();

  inFlightRequests.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inFlightRequests.delete(cacheKey);
  }
}

/**
 * Fetches GitHub analytics using:
 * - Persistent cache (MongoDB on Student doc) + 6-hour TTL + 30-minute manual refresh cooldown
 * - Single consolidated GraphQL query when GITHUB_TOKEN is configured (profile + 100 repos + contributions)
 * - In-flight request deduplication
 * - Global rate-limit circuit breaker honoring Retry-After and x-ratelimit-reset headers
 */
async function fetchGitHubAnalytics({
  profileUrl,
  year,
  refresh = false,
  fetchImpl = fetch,
  persistentCache = null,
  onCacheSave = null,
} = {}) {
  const parsed = validateTechnicalProfileLink("github", profileUrl);
  if (!parsed.valid || !parsed.username) {
    return {
      platform: "github",
      profileUrl: parsed.url || "",
      username: "",
      configured: false,
      liveAnalyticsAvailable: false,
      message: "No GitHub profile linked yet.",
    };
  }

  const userLower = parsed.username.toLowerCase();
  const cacheKey = `github:${year || ""}:${userLower}`;
  const token = (process.env.GITHUB_TOKEN || "").trim();

  // Resolve freshest available cache entry (in-memory OR persistent MongoDB snapshot)
  let cachedEntry = getCachedEntry(cacheKey);
  if (
    persistentCache?.data &&
    persistentCache.fetchedAt &&
    String(persistentCache.username || "").toLowerCase() === userLower
  ) {
    const pTs = new Date(persistentCache.fetchedAt).getTime();
    if (!Number.isNaN(pTs) && (!cachedEntry || pTs > cachedEntry.timestamp)) {
      cachedEntry = {
        timestamp: pTs,
        data: persistentCache.data,
        expired: Date.now() - pTs > CACHE_TTL_MS,
      };
      // Warm in-memory cache from persistent DB cache after Render restart
      analyticsCache.set(cacheKey, { timestamp: pTs, data: persistentCache.data });
    }
  }

  const withRefreshMeta = (payload, tsMs) => {
    const nextMs = tsMs + GITHUB_REFRESH_COOLDOWN_MS;
    const nextIso = new Date(nextMs).toISOString();
    return {
      ...payload,
      nextRefreshAt: nextIso,
      nextRefreshIST: formatIST(nextIso),
    };
  };

  if (cachedEntry) {
    const withinCooldown = Date.now() - cachedEntry.timestamp < GITHUB_REFRESH_COOLDOWN_MS;
    const missingContribWhileTokenNowSet = Boolean(token) && !cachedEntry.data?.contributions?.available;
    if (!missingContribWhileTokenNowSet && !cachedEntry.expired && (!refresh || withinCooldown)) {
      return withRefreshMeta(
        { ...cachedEntry.data, cached: true, cooldownActive: refresh && withinCooldown },
        cachedEntry.timestamp
      );
    }
  }

  // Respect global GitHub rate-limit circuit breaker without hitting GitHub again
  if (Date.now() < githubRateLimitUntil) {
    const retryIso = new Date(githubRateLimitUntil).toISOString();
    if (cachedEntry?.data) {
      return withRefreshMeta(
        {
          ...cachedEntry.data,
          cached: true,
          stale: true,
          rateLimited: true,
          retryAfterIST: formatIST(retryIso),
          message: "GitHub API rate limit active; showing last cached data.",
        },
        cachedEntry.timestamp
      );
    }
    return {
      platform: "github",
      profileUrl: parsed.url,
      username: parsed.username,
      configured: true,
      liveAnalyticsAvailable: false,
      rateLimited: true,
      retryAfterIST: formatIST(retryIso),
      message: "GitHub API rate limit reached. Please try again later.",
      lastFetchedAt: new Date().toISOString(),
      lastFetchedIST: formatIST(new Date()),
    };
  }

  if (inFlightRequests.has(cacheKey)) {
    return inFlightRequests.get(cacheKey);
  }

  const task = (async () => {
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": "VCET-Placement-Portal",
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const persistResult = async (result) => {
      const ts = Date.now();
      const enriched = withRefreshMeta(result, ts);
      setCached(cacheKey, enriched);
      if (typeof onCacheSave === "function") {
        try {
          await onCacheSave({ username: userLower, fetchedAt: new Date(ts), data: enriched });
        } catch (err) {
          console.warn("Failed to persist GitHub cache:", err?.message || "db error");
        }
      }
      return enriched;
    };

    try {
      // PATH A: Authenticated single consolidated GraphQL query (1 request instead of 4!)
      if (token) {
        const consolidatedQuery = `
          query ($login: String!) {
            user(login: $login) {
              login
              name
              avatarUrl
              bio
              url
              followers { totalCount }
              following { totalCount }
              repositories(first: 100, privacy: PUBLIC, ownerAffiliations: OWNER, orderBy: { field: UPDATED_AT, direction: DESC }) {
                totalCount
                nodes {
                  name
                  url
                  description
                  stargazerCount
                  forkCount
                  updatedAt
                  primaryLanguage { name }
                }
              }
              contributionsCollection {
                totalCommitContributions
                totalIssueContributions
                totalPullRequestContributions
                totalPullRequestReviewContributions
                totalRepositoriesWithContributedCommits
                contributionCalendar {
                  totalContributions
                  weeks {
                    contributionDays {
                      date
                      contributionCount
                    }
                  }
                }
              }
            }
          }
        `;

        const gqlRes = await fetchWithTimeout(
          "https://api.github.com/graphql",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              "User-Agent": "VCET-Placement-Portal",
            },
            body: JSON.stringify({ query: consolidatedQuery, variables: { login: parsed.username } }),
          },
          FETCH_TIMEOUT_MS,
          fetchImpl
        );
        updateGitHubRateLimit(gqlRes.headers);

        if (gqlRes.status === 403 || gqlRes.status === 429) {
          if (cachedEntry?.data) {
            return withRefreshMeta(
              { ...cachedEntry.data, stale: true, rateLimited: true, message: "GitHub rate limit reached; showing cached data." },
              cachedEntry.timestamp
            );
          }
          return {
            platform: "github",
            profileUrl: parsed.url,
            username: parsed.username,
            configured: true,
            liveAnalyticsAvailable: false,
            rateLimited: true,
            message: "GitHub API rate limit reached. Please try again later.",
            lastFetchedAt: new Date().toISOString(),
            lastFetchedIST: formatIST(new Date()),
          };
        }

        if (gqlRes.ok) {
          const json = await gqlRes.json();
          if (Array.isArray(json?.errors) && json.errors.length > 0) {
            console.warn("GitHub GraphQL returned errors:", json.errors[0]?.message || "unknown error");
          }
          const gUser = json?.data?.user;
          if (!gUser) {
            return {
              platform: "github",
              profileUrl: parsed.url,
              username: parsed.username,
              configured: true,
              liveAnalyticsAvailable: false,
              message: "GitHub profile not found.",
              lastFetchedAt: new Date().toISOString(),
              lastFetchedIST: formatIST(new Date()),
            };
          }

          const repoNodes = Array.isArray(gUser.repositories?.nodes) ? gUser.repositories.nodes : [];
          let totalStars = 0;
          const langCounts = {};
          repoNodes.forEach((r) => {
            totalStars += Number(r.stargazerCount || 0);
            const lang = r.primaryLanguage?.name;
            if (lang) langCounts[lang] = (langCounts[lang] || 0) + 1;
          });

          const topLanguages = Object.entries(langCounts)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 8)
            .map(([name, count]) => ({ name, count }));

          const recentRepos = repoNodes.slice(0, 8).map((r) => ({
            name: r.name,
            url: r.url,
            description: r.description || "",
            language: r.primaryLanguage?.name || null,
            stars: r.stargazerCount || 0,
            forks: r.forkCount || 0,
            updatedAt: r.updatedAt || null,
            updatedAtIST: r.updatedAt ? formatIST(r.updatedAt) : null,
          }));

          const cc = gUser.contributionsCollection;
          let contributions = { available: false, message: "Contribution activity is currently unavailable." };
          if (cc?.contributionCalendar) {
            const days = [];
            (cc.contributionCalendar.weeks || []).forEach((w) => {
              (w.contributionDays || []).forEach((d) => {
                days.push({ date: d.date, count: d.contributionCount });
              });
            });
            const consistency = computeStreakStats(days);
            contributions = {
              available: true,
              totalContributions: cc.contributionCalendar.totalContributions ?? consistency.totalCount,
              commitContributions: cc.totalCommitContributions ?? null,
              issueContributions: cc.totalIssueContributions ?? null,
              pullRequestContributions: cc.totalPullRequestContributions ?? null,
              pullRequestReviewContributions: cc.totalPullRequestReviewContributions ?? null,
              repositoriesContributedTo: cc.totalRepositoriesWithContributedCommits ?? null,
              dailyActivity: days,
              consistency,
            };
          }

          // Optional 1 lightweight call for attributable PushEvent / recent public events
          let recentEvents = [];
          let lastPushEvent = null;
          if (Date.now() >= githubRateLimitUntil) {
            try {
              const evRes = await fetchWithTimeout(
                `https://api.github.com/users/${encodeURIComponent(gUser.login || parsed.username)}/events/public?per_page=10`,
                { headers },
                FETCH_TIMEOUT_MS,
                fetchImpl
              );
              updateGitHubRateLimit(evRes.headers);
              if (evRes.ok) {
                const evs = await evRes.json();
                if (Array.isArray(evs)) {
                  recentEvents = evs.slice(0, 8).map((ev) => ({
                    id: ev.id,
                    type: ev.type,
                    repo: ev.repo?.name || "",
                    repoUrl: ev.repo?.name ? `https://github.com/${ev.repo.name}` : null,
                    createdAt: ev.created_at || null,
                    createdAtIST: ev.created_at ? formatIST(ev.created_at) : null,
                  }));
                  lastPushEvent = recentEvents.find((ev) => ev.type === "PushEvent") || null;
                }
              }
            } catch {
              // Events feed optional; ignore
            }
          }

          const nowIso = new Date().toISOString();
          return persistResult({
            platform: "github",
            profileUrl: gUser.url || parsed.url,
            username: gUser.login || parsed.username,
            displayName: gUser.name || "",
            configured: true,
            liveAnalyticsAvailable: true,
            avatarUrl: gUser.avatarUrl || null,
            bio: gUser.bio || "",
            publicRepos: gUser.repositories?.totalCount ?? repoNodes.length,
            followers: gUser.followers?.totalCount ?? 0,
            following: gUser.following?.totalCount ?? 0,
            starsFetchedRepos: totalStars,
            reposSampledCount: repoNodes.length,
            topLanguages,
            recentRepos,
            recentEvents,
            lastPublicPushAt: lastPushEvent?.createdAt || null,
            lastPublicPushIST: lastPushEvent?.createdAtIST || null,
            contributions,
            note: "Stars and language distribution cover up to 100 recently updated public repositories.",
            lastFetchedAt: nowIso,
            lastFetchedIST: formatIST(nowIso),
          });
        }
      }

      // PATH B: Unauthenticated REST fallback (no GITHUB_TOKEN set)
      const encodedUser = encodeURIComponent(parsed.username);
      const [userRes, reposRes, eventsRes] = await Promise.all([
        fetchWithTimeout(`https://api.github.com/users/${encodedUser}`, { headers }, FETCH_TIMEOUT_MS, fetchImpl),
        fetchWithTimeout(
          `https://api.github.com/users/${encodedUser}/repos?sort=updated&per_page=100`,
          { headers },
          FETCH_TIMEOUT_MS,
          fetchImpl
        ),
        fetchWithTimeout(
          `https://api.github.com/users/${encodedUser}/events/public?per_page=15`,
          { headers },
          FETCH_TIMEOUT_MS,
          fetchImpl
        ),
      ]);
      updateGitHubRateLimit(userRes.headers);
      updateGitHubRateLimit(reposRes.headers);
      updateGitHubRateLimit(eventsRes.headers);

      if (userRes.status === 404) {
        return {
          platform: "github",
          profileUrl: parsed.url,
          username: parsed.username,
          configured: true,
          liveAnalyticsAvailable: false,
          message: "GitHub profile not found.",
          lastFetchedAt: new Date().toISOString(),
          lastFetchedIST: formatIST(new Date()),
        };
      }

      if (userRes.status === 403 || userRes.status === 429) {
        if (cachedEntry?.data) {
          return withRefreshMeta(
            { ...cachedEntry.data, stale: true, rateLimited: true, message: "GitHub rate limit reached; showing cached data." },
            cachedEntry.timestamp
          );
        }
        return {
          platform: "github",
          profileUrl: parsed.url,
          username: parsed.username,
          configured: true,
          liveAnalyticsAvailable: false,
          rateLimited: true,
          message: "GitHub API rate limit reached. Please try again later.",
          lastFetchedAt: new Date().toISOString(),
          lastFetchedIST: formatIST(new Date()),
        };
      }

      if (!userRes.ok) {
        if (cachedEntry?.data) {
          return withRefreshMeta(
            { ...cachedEntry.data, stale: true, message: "GitHub unavailable; showing cached data." },
            cachedEntry.timestamp
          );
        }
        return {
          platform: "github",
          profileUrl: parsed.url,
          username: parsed.username,
          configured: true,
          liveAnalyticsAvailable: false,
          message: "Unable to load GitHub statistics right now.",
          lastFetchedAt: new Date().toISOString(),
          lastFetchedIST: formatIST(new Date()),
        };
      }

      const user = await userRes.json();
      const repos = reposRes.ok ? await reposRes.json() : [];
      const repoList = Array.isArray(repos) ? repos : [];
      const events = eventsRes.ok ? await eventsRes.json() : [];
      const eventList = Array.isArray(events) ? events : [];

      let totalStars = 0;
      const langCounts = {};
      repoList.forEach((r) => {
        totalStars += Number(r.stargazers_count || 0);
        if (r.language) langCounts[r.language] = (langCounts[r.language] || 0) + 1;
      });

      const topLanguages = Object.entries(langCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([name, count]) => ({ name, count }));

      const recentRepos = repoList.slice(0, 8).map((r) => ({
        name: r.name,
        url: r.html_url,
        description: r.description || "",
        language: r.language || null,
        stars: r.stargazers_count || 0,
        forks: r.forks_count || 0,
        updatedAt: r.updated_at || null,
        updatedAtIST: r.updated_at ? formatIST(r.updated_at) : null,
      }));

      const recentEvents = eventList.slice(0, 8).map((ev) => ({
        id: ev.id,
        type: ev.type,
        repo: ev.repo?.name || "",
        repoUrl: ev.repo?.name ? `https://github.com/${ev.repo.name}` : null,
        createdAt: ev.created_at || null,
        createdAtIST: ev.created_at ? formatIST(ev.created_at) : null,
      }));
      const lastPushEvent = recentEvents.find((ev) => ev.type === "PushEvent") || null;

      const nowIso = new Date().toISOString();
      return persistResult({
        platform: "github",
        profileUrl: user.html_url || parsed.url,
        username: user.login || parsed.username,
        displayName: user.name || "",
        configured: true,
        liveAnalyticsAvailable: true,
        avatarUrl: user.avatar_url || null,
        bio: user.bio || "",
        publicRepos: user.public_repos ?? repoList.length,
        followers: user.followers ?? 0,
        following: user.following ?? 0,
        starsFetchedRepos: totalStars,
        reposSampledCount: repoList.length,
        topLanguages,
        recentRepos,
        recentEvents,
        lastPublicPushAt: lastPushEvent?.createdAt || null,
        lastPublicPushIST: lastPushEvent?.createdAtIST || null,
        contributions: {
          available: false,
          message: "Contribution activity is currently unavailable.",
        },
        note: "Stars and language distribution cover up to 100 recently updated public repositories.",
        lastFetchedAt: nowIso,
        lastFetchedIST: formatIST(nowIso),
      });
    } catch {
      if (cachedEntry?.data) {
        return withRefreshMeta(
          { ...cachedEntry.data, stale: true, message: "GitHub request failed; showing cached data." },
          cachedEntry.timestamp
        );
      }
      return {
        platform: "github",
        profileUrl: parsed.url,
        username: parsed.username,
        configured: true,
        liveAnalyticsAvailable: false,
        message: "GitHub API request timed out or failed.",
        lastFetchedAt: new Date().toISOString(),
        lastFetchedIST: formatIST(new Date()),
      };
    }
  })();

  inFlightRequests.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inFlightRequests.delete(cacheKey);
  }
}

module.exports = {
  ALLOWED_PLATFORMS,
  PLATFORM_CONFIG,
  CACHE_TTL_MS,
  GITHUB_REFRESH_COOLDOWN_MS,
  validateTechnicalProfileLink,
  validateTechnicalProfilesPayload,
  formatIST,
  computeStreakStats,
  parseLeetCodeCalendar,
  matchLeetCodeTrackerStudent,
  getCachedAnalyticsSnapshot,
  fetchLeetCodeAnalytics,
  fetchGitHubAnalytics,
  clearCacheForKey,
  clearCacheForYear,
  resetGitHubRateLimit,
};
