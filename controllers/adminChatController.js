const mongodbConnection = require("../config/db");
const studentModel = require("../models/Student");
const companyModel = require("../models/Company");
const shortListModel = require("../models/ShortList");
const {
  loadBatchContext,
  executeAdminChatTool,
  ADMIN_CHAT_TOOL_DECLARATIONS,
} = require("../utils/adminChatTools");

const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

const buildSystemInstruction = (year) => `
You are the VCET Placement Assistant for the Computer Science and Engineering department (Velammal College of Engineering and Technology).
You are helping an authenticated administrator analyze batch ${Number(year) - 4}–${year} (database: batch-${year}).

STRICT RULES:
1. ALWAYS use the provided read-only tools to fetch real placement data. NEVER invent or guess student names, register numbers, counts, CTC values, or company results.
2. DEFAULT TO ON CAMPUS: Unless the admin explicitly asks for "Off Campus" or "All", pass recruitmentScope: "on_campus".
3. Do NOT repeat the tool's offCampusNote sentence verbatim in your text reply — the UI already displays that note automatically in a highlighted badge below your message. You may still mention specific students' off-campus notes inline when listing individuals.
4. Keep answers concise, accurate, and easy to scan. Use exact counts from the tool output. Avoid excessive bolding or decorative markdown dividers (---).
5. You are strictly read-only. If asked to delete, edit, or modify records, explain politely that record edits must be done through the portal forms.
`.trim();

async function callGemini({ apiKey, model, contents, systemInstruction }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents,
      tools: [{ functionDeclarations: ADMIN_CHAT_TOOL_DECLARATIONS }],
      generationConfig: { temperature: 0.1 },
    }),
  });

  const json = await resp.json();
  if (!resp.ok) {
    const errMsg = json?.error?.message || `Gemini API returned HTTP ${resp.status}`;
    throw new Error(errMsg);
  }
  return json;
}

const handleAdminChat = async (req, res) => {
  try {
    const year = req.body?.year || req.query.year || req.headers["x-db-year"];
    const message = String(req.body?.message || "").trim();
    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-6) : [];

    if (!year || !/^\d{4}$/.test(String(year))) {
      return res.status(400).json({ error: "A valid batch year is required." });
    }
    if (!message) {
      return res.status(400).json({ error: "Message is required." });
    }

    const apiKey = (process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) {
      return res.status(503).json({
        error: "GEMINI_API_KEY is not configured on the backend yet. Add it to your backend .env file and restart the server to enable the assistant.",
        missingKey: true,
      });
    }

    const conn = await mongodbConnection(String(year));
    const ctx = await loadBatchContext({ conn, studentModel, companyModel, shortListModel });

    const contents = [
      ...history
        .filter((h) => h && (h.role === "user" || h.role === "model") && typeof h.text === "string" && h.text.trim())
        .map((h) => ({ role: h.role, parts: [{ text: h.text.trim() }] })),
      { role: "user", parts: [{ text: message }] },
    ];

    const systemInstruction = buildSystemInstruction(year);
    const toolsUsed = [];
    let lastTable = null;
    let lastOffCampusNote = null;
    let finalText = "";

    // Up to 6 tool-calling rounds
    for (let step = 0; step < 6; step += 1) {
      const response = await callGemini({
        apiKey,
        model: DEFAULT_MODEL,
        contents,
        systemInstruction,
      });

      const candidate = response?.candidates?.[0];
      const parts = candidate?.content?.parts || [];
      const functionCalls = parts.filter((p) => p.functionCall);

      if (functionCalls.length === 0) {
        finalText = parts.map((p) => p.text || "").join("").trim();
        break;
      }

      // Record model's tool call turn
      contents.push({ role: "model", parts });

      // Execute requested read-only tools against MongoDB
      const responseParts = functionCalls.map((p) => {
        const { name, args } = p.functionCall;
        toolsUsed.push(name);
        const toolResult = executeAdminChatTool(name, args || {}, ctx);
        if (toolResult?.table && Array.isArray(toolResult.table.rows) && toolResult.table.rows.length > 0) {
          lastTable = toolResult.table;
        }
        if (toolResult?.offCampusNote) {
          lastOffCampusNote = toolResult.offCampusNote;
        }
        return {
          functionResponse: {
            name,
            response: toolResult,
          },
        };
      });

      contents.push({ role: "user", parts: responseParts });
    }

    if (!finalText) {
      finalText =
        lastTable && lastTable.rows?.length > 0
          ? `Found ${lastTable.rows.length} matching record(s). View the table below or export to Excel.`
          : "I couldn't find matching data for that question. Please try rephrasing it.";
    }

    return res.status(200).json({
      reply: finalText,
      table: lastTable,
      offCampusNote: lastOffCampusNote,
      toolsUsed,
    });
  } catch (err) {
    console.error("❌ Admin chat error:", err.message);
    return res.status(500).json({ error: err.message || "Failed to process chat request." });
  }
};

module.exports = { handleAdminChat };
