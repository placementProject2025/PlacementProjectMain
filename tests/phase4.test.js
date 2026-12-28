const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const {
  validateTechnicalProfileLink,
  validateTechnicalProfilesPayload,
  formatIST,
  computeStreakStats,
  parseLeetCodeCalendar,
  matchLeetCodeTrackerStudent,
  fetchLeetCodeAnalytics,
  fetchGitHubAnalytics,
  clearCacheForKey,
  resetGitHubRateLimit,
  GITHUB_REFRESH_COOLDOWN_MS,
} = require("../utils/technicalProfiles");
const shortListRoutes = require("../routes/ShortListRoutes");
const studentRoutes = require("../routes/studentRoute");
const studentPortalRoutes = require("../routes/studentPortalRoute");

test("validateTechnicalProfileLink allows ONLY LeetCode and GitHub (rejects HackerRank/LinkedIn/SSRF)", () => {
  const lc1 = validateTechnicalProfileLink("leetcode", "alice_dev");
  assert.equal(lc1.valid, true);
  assert.equal(lc1.username, "alice_dev");
  assert.equal(lc1.url, "https://leetcode.com/u/alice_dev");

  const gh = validateTechnicalProfileLink("github", "https://github.com/octocat");
  assert.equal(gh.valid, true);
  assert.equal(gh.url, "https://github.com/octocat");

  // HackerRank and LinkedIn are excluded
  assert.equal(validateTechnicalProfileLink("hackerrank", "coder_1").valid, false);
  assert.equal(validateTechnicalProfileLink("linkedin", "alice").valid, false);

  // SSRF / bad domain rejection
  assert.equal(validateTechnicalProfileLink("github", "https://evil.example.com/octocat").valid, false);
  assert.equal(validateTechnicalProfileLink("leetcode", "http://169.254.169.254/latest/meta-data").valid, false);

  const payload = validateTechnicalProfilesPayload({
    leetcode: "alice",
    hackerrank: "should_be_ignored",
    linkedin: "https://linkedin.com/in/alice",
    github: "https://evil.com/x",
  });
  assert.equal(payload.valid, false);
  assert.equal(payload.updates.leetcode, "https://leetcode.com/u/alice");
  assert.equal(payload.updates.hackerrank, undefined);
  assert.equal(payload.updates.linkedin, undefined);
  assert.ok(payload.errors.github);
});

test("formatIST converts timestamps to IST accurately", () => {
  const formatted = formatIST("2026-12-28T05:12:00.000Z"); // 10:42 AM IST
  assert.ok(formatted.includes("10:42"));
  assert.ok(formatted.includes("2026"));

  const dateOnly = formatIST("2026-12-28T05:12:00.000Z", { dateOnly: true });
  assert.ok(dateOnly.includes("2026"));
  assert.equal(dateOnly.includes("10:42"), false);
  assert.equal(formatIST(null), null);
});

test("computeStreakStats and parseLeetCodeCalendar compute active days and streaks correctly", () => {
  const ref = new Date("2026-12-28T12:00:00Z");
  const entries = [
    { date: "2026-12-20", count: 2 },
    { date: "2026-12-21", count: 1 },
    { date: "2026-12-22", count: 3 },
    { date: "2026-12-23", count: 1 }, // 4-day streak
    { date: "2026-12-27", count: 1 },
    { date: "2026-12-28", count: 4 }, // 2-day current streak
  ];
  const stats = computeStreakStats(entries, ref);
  assert.equal(stats.totalCount, 12);
  assert.equal(stats.totalActiveDays, 6);
  assert.equal(stats.longestStreak, 4);
  assert.equal(stats.currentStreak, 2);
  assert.equal(stats.mostRecentActivityDate, "2026-12-28");

  const cal = parseLeetCodeCalendar(JSON.stringify({ 1766880000: 3 }));
  assert.equal(cal.length, 1);
  assert.equal(cal[0].count, 3);
});

test("matchLeetCodeTrackerStudent matches by registerNo+batch or username, never by name", () => {
  const trackerStudents = [
    { registerNo: "913123104001", name: "Alice A", batchYear: 2023, leetcodeLink: "https://leetcode.com/u/alice_lc" },
    { registerNo: "913123104002", name: "Bob B", batchYear: 2022, leetcodeLink: "https://leetcode.com/u/bob_lc" },
  ];

  assert.equal(matchLeetCodeTrackerStudent(trackerStudents, { registerNumber: 913123104001, graduationYear: 2027 })?.registerNo, "913123104001");
  assert.equal(matchLeetCodeTrackerStudent(trackerStudents, { registerNumber: 913123104002, graduationYear: 2027 }), null);
  assert.equal(matchLeetCodeTrackerStudent(trackerStudents, { registerNumber: 999999999999, graduationYear: 2027, leetcodeUsername: "alice_lc" })?.registerNo, "913123104001");
});

test("fetchLeetCodeAnalytics handles detailed GraphQL payload (contests, heatmap, recent accepted)", async () => {
  clearCacheForKey("leetcode:2027:913123104099:mock-lc-detailed");
  const okFetch = async () => ({
    ok: true,
    json: async () => ({
      data: {
        matchedUser: {
          username: "mock-lc-detailed",
          profile: { ranking: 12345, userAvatar: "https://example.com/a.png", realName: "Mock Dev" },
          submitStatsGlobal: {
            acSubmissionNum: [
              { difficulty: "All", count: 150 },
              { difficulty: "Easy", count: 80 },
              { difficulty: "Medium", count: 55 },
              { difficulty: "Hard", count: 15 },
            ],
          },
          languageProblemCount: [{ languageName: "Java", problemsSolved: 120 }],
          badges: [{ id: "b1", displayName: "50 Days Badge", icon: "" }],
          userCalendar: { submissionCalendar: JSON.stringify({ 1766880000: 5 }) },
        },
        userContestRanking: { attendedContestsCount: 2, rating: 1620.4, globalRanking: 54321, topPercentage: 18.234 },
        userContestRankingHistory: [
          { attended: true, rating: 1580, ranking: 1200, problemsSolved: 2, totalProblems: 4, contest: { title: "Weekly Contest 400", startTime: 1766000000 } },
          { attended: true, rating: 1620.4, ranking: 900, problemsSolved: 3, totalProblems: 4, contest: { title: "Biweekly Contest 150", startTime: 1766600000 } },
        ],
        recentAcSubmissionList: [
          { id: "s1", title: "Two Sum", titleSlug: "two-sum", timestamp: "1766880000", lang: "java" },
        ],
      },
    }),
  });

  const res = await fetchLeetCodeAnalytics({
    profileUrl: "mock-lc-detailed",
    registerNumber: "913123104099",
    graduationYear: 2027,
    refresh: true,
    fetchImpl: okFetch,
  });
  assert.equal(res.liveAnalyticsAvailable, true);
  assert.equal(res.totalSolved, 150);
  assert.equal(res.contest.rating, 1620);
  assert.equal(res.contest.highestRating, 1620);
  assert.equal(res.contest.history[1].ratingChange, 40);
  assert.equal(res.contest.history[1].type, "Biweekly");
  assert.equal(res.recentAccepted[0].title, "Two Sum");
  assert.equal(res.dailyActivity.length, 1);
  assert.equal(res.languages[0].name, "Java");
});

test("fetchGitHubAnalytics handles success, attributable events, 404, and 429 rate limit", async () => {
  const okFetch = async (url) => {
    if (url.includes("/repos?")) {
      return {
        ok: true,
        status: 200,
        json: async () => [
          { name: "repo1", html_url: "https://github.com/octocat/repo1", stargazers_count: 5, forks_count: 2, language: "JavaScript", updated_at: "2026-12-27T10:00:00Z" },
        ],
      };
    }
    if (url.includes("/events/public?")) {
      return {
        ok: true,
        status: 200,
        json: async () => [
          { id: "e1", type: "PushEvent", repo: { name: "octocat/repo1" }, created_at: "2026-12-28T05:00:00Z" },
        ],
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ login: "octocat", name: "The Octocat", html_url: "https://github.com/octocat", public_repos: 1, followers: 10, following: 2 }),
    };
  };

  const ok = await fetchGitHubAnalytics({ profileUrl: "octocat", year: 2027, refresh: true, fetchImpl: okFetch });
  assert.equal(ok.liveAnalyticsAvailable, true);
  assert.equal(ok.publicRepos, 1);
  assert.equal(ok.starsFetchedRepos, 5);
  assert.ok(ok.lastPublicPushIST);
  assert.equal(ok.recentEvents.length, 1);

  const rateLimited = await fetchGitHubAnalytics({
    profileUrl: "ratelimited-user",
    year: 2027,
    refresh: true,
    fetchImpl: async () => ({ ok: false, status: 429 }),
  });
  assert.equal(rateLimited.liveAnalyticsAvailable, false);
  assert.equal(rateLimited.rateLimited, true);

  const notFound = await fetchGitHubAnalytics({
    profileUrl: "missing-user",
    year: 2027,
    refresh: true,
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(notFound.liveAnalyticsAvailable, false);
});

test("GitHub persistent cache, 30-min cooldown, dedup, and Retry-After circuit breaker work", async () => {
  resetGitHubRateLimit();
  clearCacheForKey("github:2027:cached-dev");
  clearCacheForKey("github:2027:dedup-dev");

  // 1. Persistent cache survives in-memory restart & enforces 30-min cooldown
  let networkCalls = 0;
  const mockFetch = async () => {
    networkCalls += 1;
    return { ok: true, status: 200, headers: new Headers(), json: async () => ({ login: "cached-dev", public_repos: 5, followers: 1, following: 1 }) };
  };
  const persistent = {
    username: "cached-dev",
    fetchedAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(), // 5 mins ago (< 30 min cooldown)
    data: {
      platform: "github",
      username: "cached-dev",
      publicRepos: 9,
      liveAnalyticsAvailable: true,
      contributions: { available: false },
    },
  };
  const served = await fetchGitHubAnalytics({
    profileUrl: "cached-dev",
    year: 2027,
    refresh: true,
    fetchImpl: mockFetch,
    persistentCache: persistent,
  });
  assert.equal(served.cached, true);
  assert.equal(served.cooldownActive, true);
  assert.equal(served.publicRepos, 9);
  assert.equal(networkCalls, 0);
  assert.ok(served.nextRefreshIST);
  assert.equal(GITHUB_REFRESH_COOLDOWN_MS, 30 * 60 * 1000);

  // 2. Simultaneous requests deduplicate into one outbound sequence
  let dedupUserCalls = 0;
  const slowFetch = async (url) => {
    if (url.endsWith("/dedup-dev")) dedupUserCalls += 1;
    await new Promise((r) => setTimeout(r, 25));
    return { ok: true, status: 200, headers: new Headers(), json: async () => (url.includes("/repos") || url.includes("/events") ? [] : { login: "dedup-dev", public_repos: 2, followers: 0, following: 0 }) };
  };
  const [a, b] = await Promise.all([
    fetchGitHubAnalytics({ profileUrl: "dedup-dev", year: 2027, fetchImpl: slowFetch }),
    fetchGitHubAnalytics({ profileUrl: "dedup-dev", year: 2027, fetchImpl: slowFetch }),
  ]);
  assert.equal(dedupUserCalls, 1);
  assert.equal(a.publicRepos, 2);
  assert.equal(b.publicRepos, 2);

  // 3. Retry-After circuit breaker stops subsequent requests
  let afterLimitCalls = 0;
  await fetchGitHubAnalytics({
    profileUrl: "limited-dev",
    year: 2027,
    fetchImpl: async () => {
      afterLimitCalls += 1;
      return {
        ok: false,
        status: 429,
        headers: new Headers({ "retry-after": "120" }),
      };
    },
  });
  const blocked = await fetchGitHubAnalytics({
    profileUrl: "another-dev",
    year: 2027,
    fetchImpl: async () => {
      afterLimitCalls += 1;
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  assert.equal(blocked.rateLimited, true);
  assert.ok(afterLimitCalls <= 3); // Blocked before hitting network for another-dev
  resetGitHubRateLimit();
});

test("Phase 4 admin & student technical profile / export routes enforce auth", async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/shortlist", shortListRoutes);
  app.use("/api/student", studentRoutes);
  app.use("/api/student-portal", studentPortalRoutes);

  const server = app.listen(0);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    assert.equal((await fetch(`${base}/api/shortlist/batch-export-data?year=2027`)).status, 401);
    assert.equal((await fetch(`${base}/api/student/technical-profiles-overview?year=2027`)).status, 401);
    assert.equal(
      (await fetch(`${base}/api/student/650000000000000000000001/technical-profiles`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ github: "octocat" }),
      })).status,
      401
    );
    assert.equal((await fetch(`${base}/api/student-portal/technical-profiles`)).status, 401);
  } finally {
    server.close();
  }
});
