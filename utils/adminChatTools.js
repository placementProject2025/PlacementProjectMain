const { computeAnalyticsSummary, parseNumericCtc } = require("./analyticsAndStudentHelpers");

const normalizeText = (val) => String(val ?? "").trim().toLowerCase();

const roundsToPlainObject = (rounds) => {
  if (!rounds) return {};
  if (rounds instanceof Map) return Object.fromEntries(rounds.entries());
  return typeof rounds === "object" ? rounds : {};
};

const isOffCampusCompany = (company) =>
  normalizeText(company?.recruitmentType) === "off campus";

const matchesCompanyScope = (company, recruitmentScope = "on_campus") => {
  const scope = normalizeText(recruitmentScope) || "on_campus";
  if (scope === "all") return true;
  if (scope === "off_campus") return isOffCampusCompany(company);
  return !isOffCampusCompany(company);
};

const matchCompanyNameList = (companyName, patterns = []) => {
  const name = normalizeText(companyName);
  return patterns.some((p) => {
    const target = normalizeText(p);
    return target && (name === target || name.includes(target));
  });
};

const getHighestClearedRound = (roundsObj) => {
  let maxCleared = 0;
  for (const [key, val] of Object.entries(roundsObj || {})) {
    const m = /^round(\d+)$/i.exec(key);
    if (!m) continue;
    const num = Number(m[1]);
    if (val === true || val === "selected" || val === "Accepted" || val === "accepted") {
      if (num > maxCleared) maxCleared = num;
    }
  }
  return maxCleared;
};

const isRoundCleared = (roundsObj, roundNum) => {
  const v = roundsObj?.[`round${roundNum}`];
  return v === true || v === "selected" || v === "Accepted" || v === "accepted";
};

const isRoundRejected = (roundsObj, roundNum) => {
  const v = roundsObj?.[`round${roundNum}`];
  return v === false || v === "rejected" || v === "Rejected";
};

/**
 * Loads full batch context once per request (read-only).
 */
async function loadBatchContext({ conn, studentModel, companyModel, shortListModel }) {
  const Student = studentModel(conn);
  const Company = conn.models.Company || conn.model("Company", companyModel.schema);
  const ShortList = conn.models.shortList || conn.model("shortList", shortListModel.schema);

  const [students, companies, shortlists] = await Promise.all([
    Student.find({})
      .select("-__v")
      .sort({ studentRegisterNumber: 1 })
      .lean(),
    Company.find({}).select("-__v").lean(),
    ShortList.find({}).select("-__v").lean(),
  ]);

  const companyById = new Map(companies.map((c) => [String(c._id), c]));
  const studentById = new Map(students.map((s) => [String(s._id), s]));

  // Precompute per-student Off Campus notes (offers + cleared rounds)
  const offCampusByStudent = new Map();
  for (const sl of shortlists) {
    const comp = companyById.get(String(sl.companyId));
    if (!comp || !isOffCampusCompany(comp)) continue;
    const sId = String(sl.studentId);
    const roundsObj = roundsToPlainObject(sl.rounds);
    const maxCleared = getHighestClearedRound(roundsObj);
    const selected = sl.finalResult === true;
    if (!selected && maxCleared === 0) continue;

    if (!offCampusByStudent.has(sId)) offCampusByStudent.set(sId, []);
    offCampusByStudent.get(sId).push(
      selected
        ? `${comp.name} (Off Campus Offer)`
        : `${comp.name} (Off Campus - cleared R${maxCleared})`
    );
  }

  return { students, companies, shortlists, companyById, studentById, offCampusByStudent };
}

/**
 * Executes a single read-only chatbot tool against the loaded batch context.
 * Defaults strictly to On Campus unless recruitmentScope is explicitly changed.
 */
function executeAdminChatTool(toolName, args = {}, ctx) {
  const { students, companies, shortlists, companyById, studentById, offCampusByStudent } = ctx;
  const scope = normalizeText(args.recruitmentScope) || "on_campus";

  if (toolName === "getBatchSummary") {
    const scopedCompanies = companies.filter((c) => matchesCompanyScope(c, scope));
    const scopedCompanyIds = new Set(scopedCompanies.map((c) => String(c._id)));
    const scopedShortlists = shortlists.filter((sl) => scopedCompanyIds.has(String(sl.companyId)));

    const summary = computeAnalyticsSummary({
      students,
      companies: scopedCompanies,
      shortlists: scopedShortlists,
    });

    // Always include a lightweight Off Campus note when defaulting to On Campus
    let offCampusSummary = null;
    if (scope === "on_campus") {
      const offCompanies = companies.filter(isOffCampusCompany);
      const offIds = new Set(offCompanies.map((c) => String(c._id)));
      const offShortlists = shortlists.filter((sl) => offIds.has(String(sl.companyId)));
      const offAnalytics = computeAnalyticsSummary({
        students,
        companies: offCompanies,
        shortlists: offShortlists,
      });
      offCampusSummary = {
        companies: offCompanies.length,
        uniquePlaced: offAnalytics.overall.uniquePlacedCount,
        totalOffers: offAnalytics.overall.totalOffers,
      };
    }

    return {
      recruitmentScope: scope,
      summary: {
        totalStudents: summary.overall.totalStudents,
        placementInterested: summary.overall.placementInterested,
        notInterested: summary.overall.notInterested,
        companies: scopedCompanies.length,
        uniquePlaced: summary.overall.uniquePlacedCount,
        unplacedInterested: summary.overall.unplacedInterestedCount,
        totalOffers: summary.overall.totalOffers,
        multiOfferStudents: summary.overall.multiOfferStudentsCount,
        placementPercentage: summary.overall.placementPercentage,
        outcomes: summary.outcomes,
        studentSelectedCtc: summary.ctc.studentSelectedLevel,
        companyLevelCtc: summary.ctc.companyLevel,
      },
      offCampusNote:
        offCampusSummary && offCampusSummary.companies > 0
          ? `${offCampusSummary.companies} Off Campus company(ies) excluded by default (${offCampusSummary.uniquePlaced} placed, ${offCampusSummary.totalOffers} offer(s)).`
          : null,
    };
  }

  if (toolName === "queryRoundProgress") {
    const includeCompanies = Array.isArray(args.includeCompanies) ? args.includeCompanies.filter(Boolean) : [];
    const excludeCompanies = Array.isArray(args.excludeCompanies) ? args.excludeCompanies.filter(Boolean) : [];
    const clearedRound = Number.isFinite(Number(args.clearedRound)) ? Number(args.clearedRound) : null;
    const minRoundCleared = Number.isFinite(Number(args.minRoundCleared)) ? Number(args.minRoundCleared) : null;
    const rejectedAtRound = Number.isFinite(Number(args.rejectedAtRound)) ? Number(args.rejectedAtRound) : null;
    const finalStatus = normalizeText(args.finalStatus); // "selected" | "rejected"
    const minCgpa = Number.isFinite(Number(args.minCgpa)) ? Number(args.minCgpa) : null;
    const maxCurrentArrears = Number.isFinite(Number(args.maxCurrentArrears)) ? Number(args.maxCurrentArrears) : null;
    const minCtc = Number.isFinite(Number(args.minCtc)) ? Number(args.minCtc) : null;
    const unplacedOnly = args.unplacedOnly === true;
    const limit = Math.min(Math.max(Number(args.limit) || 100, 1), 250);

    // Precompute placed student IDs within the active scope
    const scopedPlacedIds = new Set();
    for (const sl of shortlists) {
      const comp = companyById.get(String(sl.companyId));
      if (!comp || !matchesCompanyScope(comp, scope)) continue;
      if (sl.finalResult === true) scopedPlacedIds.add(String(sl.studentId));
    }

    const matches = [];
    for (const sl of shortlists) {
      const comp = companyById.get(String(sl.companyId));
      const stu = studentById.get(String(sl.studentId));
      if (!comp || !stu) continue;

      if (!matchesCompanyScope(comp, scope)) continue;
      if (includeCompanies.length > 0 && !matchCompanyNameList(comp.name, includeCompanies)) continue;
      if (excludeCompanies.length > 0 && matchCompanyNameList(comp.name, excludeCompanies)) continue;

      if (minCtc !== null) {
        const ctcVal = parseNumericCtc(sl.ctc ?? comp.ctc);
        if (ctcVal === null || ctcVal < minCtc) continue;
      }

      if (unplacedOnly && scopedPlacedIds.has(String(stu._id))) continue;
      if (minCgpa !== null && Number(stu.studentUGCGPA) < minCgpa) continue;
      if (maxCurrentArrears !== null && Number(stu.studentCurrentArrears) > maxCurrentArrears) continue;

      const roundsObj = roundsToPlainObject(sl.rounds);
      const highestCleared = getHighestClearedRound(roundsObj);

      if (clearedRound !== null && !isRoundCleared(roundsObj, clearedRound)) continue;
      if (minRoundCleared !== null && highestCleared < minRoundCleared) continue;
      if (rejectedAtRound !== null && !isRoundRejected(roundsObj, rejectedAtRound)) continue;
      if (finalStatus === "selected" && sl.finalResult !== true) continue;
      if (finalStatus === "rejected" && sl.finalResult !== false) continue;

      const offNoteList = offCampusByStudent.get(String(stu._id)) || [];
      matches.push({
        registerNumber: stu.studentRegisterNumber,
        name: stu.studentName,
        company: comp.name,
        recruitmentType: comp.recruitmentType || "On Campus",
        highestRoundCleared: highestCleared > 0 ? `Round ${highestCleared}` : "None",
        finalResult: sl.finalResult === true ? "Selected" : sl.finalResult === false ? "Rejected" : "Pending",
        roleOffered: sl.role || sl.roleTitle || comp.position || "",
        cgpa: stu.studentUGCGPA,
        currentArrears: stu.studentCurrentArrears,
        offCampusNote: offNoteList.length > 0 ? offNoteList.join(", ") : "",
      });
    }

    const uniqueStudents = new Set(matches.map((m) => String(m.registerNumber))).size;
    return {
      recruitmentScope: scope,
      totalMatches: matches.length,
      uniqueStudents,
      rows: matches.slice(0, limit),
      truncated: matches.length > limit,
      table: {
        title: `Round Progress (${scope === "all" ? "All" : scope === "off_campus" ? "Off Campus" : "On Campus"})`,
        columns: [
          "registerNumber",
          "name",
          "company",
          "highestRoundCleared",
          "finalResult",
          "cgpa",
          "offCampusNote",
        ],
        rows: matches.slice(0, limit),
      },
    };
  }

  if (toolName === "queryStudents") {
    const placementStatus = normalizeText(args.placementStatus); // "placed" | "unplaced" | "multi_offer" | "all"
    const minCgpa = Number.isFinite(Number(args.minCgpa)) ? Number(args.minCgpa) : null;
    const maxCgpa = Number.isFinite(Number(args.maxCgpa)) ? Number(args.maxCgpa) : null;
    const minTenth = Number.isFinite(Number(args.minTenth)) ? Number(args.minTenth) : null;
    const maxCurrentArrears = Number.isFinite(Number(args.maxCurrentArrears)) ? Number(args.maxCurrentArrears) : null;
    const maxHistoryOfArrears = Number.isFinite(Number(args.maxHistoryOfArrears)) ? Number(args.maxHistoryOfArrears) : null;
    const maxRoundCleared =
      args.maxRoundCleared !== undefined && args.maxRoundCleared !== null && Number.isFinite(Number(args.maxRoundCleared))
        ? Number(args.maxRoundCleared)
        : null;
    const minRoundCleared =
      args.minRoundCleared !== undefined && args.minRoundCleared !== null && Number.isFinite(Number(args.minRoundCleared))
        ? Number(args.minRoundCleared)
        : null;
    const interestedOnly = args.interestedOnly === true;
    const search = normalizeText(args.search);
    const limit = Math.min(Math.max(Number(args.limit) || 100, 1), 250);

    // Precompute offers, shortlist counts, and highest cleared round per student within active scope
    const offersByStudent = new Map();
    const highestRoundByStudent = new Map();
    const companiesClearedByStudent = new Map();
    const shortlistedCountByStudent = new Map();

    for (const sl of shortlists) {
      const comp = companyById.get(String(sl.companyId));
      if (!comp || !matchesCompanyScope(comp, scope)) continue;
      const sId = String(sl.studentId);

      shortlistedCountByStudent.set(sId, (shortlistedCountByStudent.get(sId) || 0) + 1);

      const roundsObj = roundsToPlainObject(sl.rounds);
      const maxCleared = getHighestClearedRound(roundsObj);
      const prevMax = highestRoundByStudent.get(sId) || 0;
      if (maxCleared > prevMax) highestRoundByStudent.set(sId, maxCleared);

      if (maxCleared > 0) {
        if (!companiesClearedByStudent.has(sId)) companiesClearedByStudent.set(sId, []);
        companiesClearedByStudent.get(sId).push(`${comp.name} (R${maxCleared})`);
      }

      if (sl.finalResult === true) {
        if (!offersByStudent.has(sId)) offersByStudent.set(sId, []);
        offersByStudent.get(sId).push(comp.name);
      }
    }

    const matches = [];
    for (const stu of students) {
      const sId = String(stu._id);
      const isInterested = normalizeText(stu.studentPlacementInterest) === "yes";
      if (interestedOnly && !isInterested) continue;
      if (minCgpa !== null && Number(stu.studentUGCGPA) < minCgpa) continue;
      if (maxCgpa !== null && Number(stu.studentUGCGPA) > maxCgpa) continue;
      if (minTenth !== null && Number(stu.studentTenthPercentage) < minTenth) continue;
      if (maxCurrentArrears !== null && Number(stu.studentCurrentArrears) > maxCurrentArrears) continue;
      if (maxHistoryOfArrears !== null && Number(stu.studentHistoryOfArrears) > maxHistoryOfArrears) continue;

      const highestCleared = highestRoundByStudent.get(sId) || 0;
      if (maxRoundCleared !== null && highestCleared > maxRoundCleared) continue;
      if (minRoundCleared !== null && highestCleared < minRoundCleared) continue;

      if (search) {
        const hay = `${stu.studentRegisterNumber} ${stu.studentName}`.toLowerCase();
        if (!hay.includes(search)) continue;
      }

      const offers = offersByStudent.get(sId) || [];
      if (placementStatus === "placed" && offers.length === 0) continue;
      if (placementStatus === "unplaced" && offers.length > 0) continue;
      if (placementStatus === "multi_offer" && offers.length < 2) continue;

      const offNoteList = offCampusByStudent.get(sId) || [];
      const clearedCompanies = companiesClearedByStudent.get(sId) || [];
      matches.push({
        registerNumber: stu.studentRegisterNumber,
        name: stu.studentName,
        cgpa: stu.studentUGCGPA,
        tenth: stu.studentTenthPercentage,
        currentArrears: stu.studentCurrentArrears,
        historyOfArrears: stu.studentHistoryOfArrears,
        interested: stu.studentPlacementInterest,
        companiesAttended: shortlistedCountByStudent.get(sId) || 0,
        highestRoundCleared: highestCleared > 0 ? `Round ${highestCleared}` : "None",
        offersCount: offers.length,
        offers: offers.join(", ") || clearedCompanies.join(", ") || "—",
        offCampusNote: offNoteList.length > 0 ? offNoteList.join(", ") : "",
      });
    }

    return {
      recruitmentScope: scope,
      totalMatches: matches.length,
      rows: matches.slice(0, limit),
      truncated: matches.length > limit,
      table: {
        title:
          maxRoundCleared === 0
            ? `Zero Rounds Cleared (${scope === "all" ? "All" : scope === "off_campus" ? "Off Campus" : "On Campus"})`
            : `Students (${scope === "all" ? "All" : scope === "off_campus" ? "Off Campus" : "On Campus"})`,
        columns: [
          "registerNumber",
          "name",
          "cgpa",
          "currentArrears",
          "companiesAttended",
          "highestRoundCleared",
          "offersCount",
          "offCampusNote",
        ],
        rows: matches.slice(0, limit),
      },
    };
  }

  if (toolName === "getCompanyDetails") {
    const queryName = normalizeText(args.companyName);
    const matchingCompanies = companies.filter((c) => {
      if (!queryName) return matchesCompanyScope(c, scope);
      return normalizeText(c.name).includes(queryName);
    });

    const details = matchingCompanies.map((comp) => {
      const compShortlists = shortlists.filter((sl) => String(sl.companyId) === String(comp._id));
      const roundStats = [];
      for (let r = 1; r <= (comp.rounds || 0); r += 1) {
        let selected = 0;
        let rejected = 0;
        for (const sl of compShortlists) {
          const roundsObj = roundsToPlainObject(sl.rounds);
          if (isRoundCleared(roundsObj, r)) selected += 1;
          else if (isRoundRejected(roundsObj, r)) rejected += 1;
        }
        roundStats.push({ round: `Round ${r}`, selected, rejected });
      }
      const finalSelections = compShortlists.filter((sl) => sl.finalResult === true).length;
      return {
        name: comp.name,
        position: comp.position || "",
        recruitmentType: comp.recruitmentType || "On Campus",
        ctc: comp.ctc ?? "Not Specified",
        jobLocation: comp.jobLocation || "Not Specified",
        interviewDate: comp.interviewDate || "Not Specified",
        totalShortlisted: compShortlists.length,
        finalSelections,
        roundStats,
      };
    });

    return {
      recruitmentScope: scope,
      totalCompanies: details.length,
      companies: details,
    };
  }

  if (toolName === "getTechnicalRankings") {
    const sortBy = normalizeText(args.sortBy) || "lc_solved"; // "lc_solved" | "lc_rating" | "gh_contrib" | "gh_repos"
    const missingPlatform = normalizeText(args.missingPlatform); // "leetcode" | "github" | "both"
    const minLcSolved = Number.isFinite(Number(args.minLcSolved)) ? Number(args.minLcSolved) : null;
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 250);

    let list = students.map((stu) => {
      const lcUrl = stu.technicalProfiles?.leetcode || "";
      const ghUrl = stu.technicalProfiles?.github || "";
      const lc = stu.leetcodeAnalyticsCache?.data || null;
      const gh = stu.githubAnalyticsCache?.data || null;
      return {
        registerNumber: stu.studentRegisterNumber,
        name: stu.studentName,
        leetcodeLinked: Boolean(lcUrl),
        githubLinked: Boolean(ghUrl),
        lcSolved: lc?.totalSolved ?? null,
        lcRating: lc?.contest?.rating ?? null,
        ghRepos: gh?.publicRepos ?? null,
        ghContributions: gh?.contributions?.totalContributions ?? null,
      };
    });

    if (missingPlatform === "leetcode") list = list.filter((s) => !s.leetcodeLinked);
    else if (missingPlatform === "github") list = list.filter((s) => !s.githubLinked);
    else if (missingPlatform === "both") list = list.filter((s) => !s.leetcodeLinked && !s.githubLinked);

    if (minLcSolved !== null) {
      list = list.filter((s) => typeof s.lcSolved === "number" && s.lcSolved >= minLcSolved);
    }

    if (!missingPlatform) {
      const fieldMap = {
        lc_solved: "lcSolved",
        lc_rating: "lcRating",
        gh_contrib: "ghContributions",
        gh_repos: "ghRepos",
      };
      const sortKey = fieldMap[sortBy] || "lcSolved";
      list.sort((a, b) => (b[sortKey] ?? -1) - (a[sortKey] ?? -1));
    }

    const sliced = list.slice(0, limit);
    return {
      totalMatches: list.length,
      rows: sliced,
      truncated: list.length > limit,
      table: {
        title: missingPlatform ? `Missing ${missingPlatform} Links` : "Technical Profile Rankings",
        columns: ["registerNumber", "name", "lcSolved", "lcRating", "ghRepos", "ghContributions"],
        rows: sliced,
      },
    };
  }

  return { error: `Unknown tool: ${toolName}` };
}

const ADMIN_CHAT_TOOL_DECLARATIONS = [
  {
    name: "getBatchSummary",
    description:
      "Get overall batch placement statistics (total students, interested, placed, unplaced, offers, multi-offers, outcome breakdown, CTC metrics). Defaults to On Campus and includes an Off Campus note.",
    parameters: {
      type: "OBJECT",
      properties: {
        recruitmentScope: {
          type: "STRING",
          enum: ["on_campus", "off_campus", "all"],
          description: "Defaults to on_campus unless the admin explicitly asks for Off Campus or All.",
        },
      },
    },
  },
  {
    name: "queryRoundProgress",
    description:
      "Find students by company round outcomes with include/exclude company filters. Use this for complex questions like 'cleared Round 2 except Zoho and Mr. Cooper' or 'rejected at Round 3' or 'unplaced students who reached Round 3+'. Defaults to On Campus.",
    parameters: {
      type: "OBJECT",
      properties: {
        recruitmentScope: { type: "STRING", enum: ["on_campus", "off_campus", "all"] },
        includeCompanies: { type: "ARRAY", items: { type: "STRING" } },
        excludeCompanies: { type: "ARRAY", items: { type: "STRING" } },
        clearedRound: { type: "INTEGER", description: "Exact round number that must be cleared (e.g. 1, 2, 3)." },
        minRoundCleared: { type: "INTEGER", description: "Minimum highest round cleared (e.g. 2 means R2+)." },
        rejectedAtRound: { type: "INTEGER", description: "Exact round number where rejected." },
        finalStatus: { type: "STRING", enum: ["selected", "rejected"] },
        minCgpa: { type: "NUMBER" },
        maxCurrentArrears: { type: "INTEGER" },
        minCtc: { type: "NUMBER" },
        unplacedOnly: { type: "BOOLEAN" },
        limit: { type: "INTEGER" },
      },
    },
  },
  {
    name: "queryStudents",
    description:
      "Filter students by placement status (placed, unplaced, multi_offer), round clearance across ALL companies (use maxRoundCleared: 0 to find students who have NOT cleared even a single round; use minRoundCleared: N for students who cleared at least round N), academic eligibility (CGPA, 10th %, arrears), or search term. Defaults to On Campus with Off Campus notes.",
    parameters: {
      type: "OBJECT",
      properties: {
        recruitmentScope: { type: "STRING", enum: ["on_campus", "off_campus", "all"] },
        placementStatus: { type: "STRING", enum: ["placed", "unplaced", "multi_offer", "all"] },
        maxRoundCleared: {
          type: "INTEGER",
          description: "Maximum highest round cleared across all companies in scope. Pass 0 to find students who have NOT cleared even Round 1 in any company.",
        },
        minRoundCleared: {
          type: "INTEGER",
          description: "Minimum highest round cleared across any company in scope (e.g. 2 means cleared at least Round 2 somewhere).",
        },
        minCgpa: { type: "NUMBER" },
        maxCgpa: { type: "NUMBER" },
        minTenth: { type: "NUMBER" },
        maxCurrentArrears: { type: "INTEGER" },
        maxHistoryOfArrears: { type: "INTEGER" },
        interestedOnly: { type: "BOOLEAN" },
        search: { type: "STRING" },
        limit: { type: "INTEGER" },
      },
    },
  },
  {
    name: "getCompanyDetails",
    description:
      "Get company metadata (CTC, location, date, recruitmentType) and exact round-by-round selected/rejected counts. Leave companyName empty to list all companies in scope.",
    parameters: {
      type: "OBJECT",
      properties: {
        companyName: { type: "STRING" },
        recruitmentScope: { type: "STRING", enum: ["on_campus", "off_campus", "all"] },
      },
    },
  },
  {
    name: "getTechnicalRankings",
    description:
      "Get cached LeetCode & GitHub student rankings or list students missing profile links. Reads from MongoDB cache only (instant, no external API calls).",
    parameters: {
      type: "OBJECT",
      properties: {
        sortBy: { type: "STRING", enum: ["lc_solved", "lc_rating", "gh_contrib", "gh_repos"] },
        missingPlatform: { type: "STRING", enum: ["leetcode", "github", "both"] },
        minLcSolved: { type: "NUMBER" },
        limit: { type: "INTEGER" },
      },
    },
  },
];

module.exports = {
  loadBatchContext,
  executeAdminChatTool,
  ADMIN_CHAT_TOOL_DECLARATIONS,
};
