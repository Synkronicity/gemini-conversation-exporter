// ==UserScript==
// @name         Gemini Conversation Exporter (Local Permissive)
// @namespace    local.gemini-web-exporter
// @version      0.1.9
// @description  Export the current Gemini conversation as Markdown using Gemini's own paginated history data (permissive mode: warns instead of aborting on missing/discontinuous turns).
// @author       dikelps (local permissive patch)
// @license      MIT
// @homepageURL  https://github.com/dikelps/gemini-conversation-exporter
// @match        https://gemini.google.com/*
// @match        https://gemini.google.com/app
// @match        https://gemini.google.com/app/*
// @match        https://gemini.google.com/u/*/app
// @match        https://gemini.google.com/u/*/app/*
// @run-at       document-idle
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @sandbox      JavaScript
// @noframes
// ==/UserScript==

(function initializeGeminiExporterCore(root, factory) {
  const api = factory();

  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.GeminiWebExporterCore = api;
  }
})(
  typeof globalThis !== "undefined" ? globalThis : this,
  function createGeminiExporterCore() {
    "use strict";

    const HISTORY_RPC_ID = "hNvQHb";

    function invariant(condition, message) {
      if (!condition) {
        throw new Error(message);
      }
    }

    function parseJsonLines(rawResponse) {
      invariant(
        typeof rawResponse === "string" && rawResponse.length > 0,
        "Gemini returned an empty history response.",
      );

      const withoutXssiPrefix = rawResponse.replace(/^\)\]\}'\r?\n?/, "");
      const parsedLines = [];

      for (const rawLine of withoutXssiPrefix.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || /^\d+$/.test(line)) {
          continue;
        }

        try {
          parsedLines.push(JSON.parse(line));
        } catch {
          // Batchexecute length markers and transport metadata are not payloads.
        }
      }

      invariant(
        parsedLines.length > 0,
        "Gemini's history response did not contain any JSON payloads.",
      );

      return parsedLines;
    }

    function findRpcPayload(value, rpcId) {
      if (!Array.isArray(value)) {
        return null;
      }

      if (
        value[0] === "wrb.fr" &&
        value[1] === rpcId &&
        typeof value[2] === "string"
      ) {
        return value[2];
      }

      for (const child of value) {
        const match = findRpcPayload(child, rpcId);
        if (match !== null) {
          return match;
        }
      }

      return null;
    }

    function parseBatchexecuteResponse(rawResponse, rpcId = HISTORY_RPC_ID) {
      const chunks = parseJsonLines(rawResponse);

      for (const chunk of chunks) {
        const encodedPayload = findRpcPayload(chunk, rpcId);
        if (encodedPayload === null) {
          continue;
        }

        try {
          return JSON.parse(encodedPayload);
        } catch (error) {
          throw new Error(
            `Gemini returned malformed JSON for history RPC ${rpcId}:${error.message}`,
          );
        }
      }

      throw new Error(
        `Gemini's response did not contain history RPC ${rpcId}. The private API may have changed.`,
      );
    }

    function parseHistoryPage(rawResponse) {
      const payload = parseBatchexecuteResponse(rawResponse, HISTORY_RPC_ID);

      invariant(
        Array.isArray(payload) && Array.isArray(payload[0]),
        "Gemini returned an unrecognized history payload.",
      );

      const cursor =
        typeof payload[1] === "string" && payload[1].length > 0
          ? payload[1]
          : null;

      return {
        rawTurns: payload[0],
        cursor,
      };
    }

    async function collectHistoryPages(
      fetchPage,
      { maxPages = 500 } = {},
    ) {
      invariant(typeof fetchPage === "function", "fetchPage must be a function.");

      const pages = [];
      const seenCursors = new Set();
      const paginationWarnings = [];
      let cursor = null;

      for (let pageNumber = 0; pageNumber < maxPages; pageNumber += 1) {
        const rawResponse = await fetchPage(cursor, pageNumber);
        const page =
          typeof rawResponse === "string"
            ? parseHistoryPage(rawResponse)
            : rawResponse;

        invariant(
          page && Array.isArray(page.rawTurns),
          `Gemini history page ${pageNumber + 1} was invalid.`,
        );

        pages.push(page);

        if (!page.cursor) {
          return {
            pages,
            rawTurnsNewestFirst: pages.flatMap(
              (historyPage) => historyPage.rawTurns,
            ),
            paginationWarnings,
          };
        }

        if (page.rawTurns.length === 0) {
          paginationWarnings.push(
            `Page ${pageNumber + 1} returned a continuation cursor with no turns; stopped pagination.`,
          );
          break;
        }

        if (seenCursors.has(page.cursor)) {
          paginationWarnings.push(
            `Page ${pageNumber + 1} repeated an already-seen cursor; stopped pagination to avoid looping.`,
          );
          break;
        }

        seenCursors.add(page.cursor);
        cursor = page.cursor;

        if (pageNumber === maxPages - 1) {
          paginationWarnings.push(
            `Reached maxPages limit (${maxPages}); older turns may be omitted.`,
          );
        }
      }

      return {
        pages,
        rawTurnsNewestFirst: pages.flatMap(
          (historyPage) => historyPage.rawTurns,
        ),
        paginationWarnings,
      };
    }

    function timestampToIso(timestampTuple) {
      if (
        !Array.isArray(timestampTuple) ||
        !Number.isFinite(Number(timestampTuple[0]))
      ) {
        return null;
      }

      const seconds = Number(timestampTuple[0]);
      const nanoseconds = Number(timestampTuple[1] || 0);
      const milliseconds = seconds * 1000 + nanoseconds / 1_000_000;
      const date = new Date(milliseconds);

      return Number.isNaN(date.getTime()) ? null : date.toISOString();
    }

    function joinStringParts(value) {
      if (typeof value === "string") {
        return value;
      }
      if (!Array.isArray(value)) {
        return "";
      }

      return value
        .filter((part) => typeof part === "string" && part.trim().length > 0)
        .join("\n\n");
    }

    function extractSelectedCandidate(rawTurn) {
      const candidates = rawTurn?.[3]?.[0];
      if (!Array.isArray(candidates)) {
        return null;
      }

      const preferredCandidateId =
        typeof rawTurn?.[3]?.[3] === "string" ? rawTurn[3][3] : null;

      if (preferredCandidateId) {
        const preferred = candidates.find(
          (candidate) =>
            Array.isArray(candidate) &&
            candidate[0] === preferredCandidateId &&
            joinStringParts(candidate?.[1]).length > 0,
        );
        if (preferred) {
          return preferred;
        }
      }

      return (
        candidates.find(
          (candidate) =>
            Array.isArray(candidate) &&
            joinStringParts(candidate?.[1]).length > 0,
        ) ||
        candidates.find((candidate) => Array.isArray(candidate)) ||
        null
      );
    }

    function extractTurn(rawTurn, sourceIndex) {
      if (!Array.isArray(rawTurn)) {
        return {
          conversationId: null,
          responseId: null,
          parentResponseId: null,
          candidateId: null,
          parentCandidateId: null,
          userMarkdown: "",
          assistantMarkdown: "",
          timestamp: null,
          sourceIndex,
          malformed: true,
          rawTurn,
        };
      }

      const firstUserPart = rawTurn?.[2]?.[0]?.[0];
      const userMarkdown =
        typeof firstUserPart === "string" && firstUserPart.trim().length > 0
          ? firstUserPart
          : joinStringParts(rawTurn?.[2]?.[0]);

      const candidate = extractSelectedCandidate(rawTurn);
      const assistantMarkdown = candidate ? joinStringParts(candidate?.[1]) : "";

      return {
        conversationId:
          typeof rawTurn?.[0]?.[0] === "string"
            ? rawTurn[0][0]
            : rawTurn?.[1]?.[0] || null,
        responseId:
          typeof rawTurn?.[0]?.[1] === "string" ? rawTurn[0][1] : null,
        parentResponseId:
          typeof rawTurn?.[1]?.[1] === "string" ? rawTurn[1][1] : null,
        candidateId:
          typeof candidate?.[0] === "string"
            ? candidate[0]
            : rawTurn?.[3]?.[3] || null,
        parentCandidateId:
          typeof rawTurn?.[1]?.[2] === "string" ? rawTurn[1][2] : null,
        userMarkdown,
        assistantMarkdown,
        timestamp: timestampToIso(rawTurn?.[4]),
        sourceIndex,
        malformed: false,
        rawTurn,
      };
    }

    function historyToChronologicalTurns(rawTurnsNewestFirst) {
      invariant(
        Array.isArray(rawTurnsNewestFirst),
        "Gemini history turns were missing.",
      );

      const seenResponseIds = new Set();
      const uniqueNewestFirst = [];

      rawTurnsNewestFirst.forEach((rawTurn, sourceIndex) => {
        const turn = extractTurn(rawTurn, sourceIndex);
        const dedupeKey =
          turn.responseId ||
          `${turn.timestamp || "unknown"}\u0000${turn.sourceIndex}\u0000${turn.userMarkdown}\u0000${turn.assistantMarkdown}`;  if (seenResponseIds.has(dedupeKey)) { return; }  seenResponseIds.add(dedupeKey); uniqueNewestFirst.push(turn); });  return uniqueNewestFirst.reverse(); }  function countOccurrences(text, expression) { return (text.match(expression) \vert{}\vert{} []).length; }  function fnv1a(text) { let hash = 0x811c9dc5;  for (let index = 0; index < text.length; index += 1) { hash ^= text.charCodeAt(index); hash = Math.imul(hash, 0x01000193); }  return (hash >>> 0).toString(16).padStart(8, "0"); }  function validateConversation(turns, { paginationWarnings = [] } = {}) { invariant(Array.isArray(turns), "Exported turns were missing."); invariant(turns.length > 0, "Gemini returned no conversation turns.");  const missing = []; const responseIds = new Set(); const duplicateResponseIds = []; const bodyFingerprints = new Set(); const duplicateBodies = []; const chainBreaks = []; const timestampRegressions = []; const markdownWarnings = [];  turns.forEach((turn, index) => { const turnNumber = index + 1;  if (!turn.userMarkdown.trim()) { missing.push(`turn ${turnNumber} user message`);
          console.warn(
            `[Gemini Exporter] Missing user message on turn ${turnNumber}`, { responseId: turn.responseId, rawTurn: turn.rawTurn }, ); } if (!turn.assistantMarkdown.trim()) { missing.push(`turn ${turnNumber} Gemini response`);
          console.warn(
            `[Gemini Exporter] Missing Gemini response on turn ${turnNumber}`,
            { responseId: turn.responseId, rawTurn: turn.rawTurn },
          );
        }

        if (turn.responseId) {
          if (responseIds.has(turn.responseId)) {
            duplicateResponseIds.push(turn.responseId);
          }
          responseIds.add(turn.responseId);
        }

        const bodyFingerprint = fnv1a(
          `${turn.userMarkdown}\u0000${turn.assistantMarkdown}`,
        );
        if (bodyFingerprints.has(bodyFingerprint)) {
          duplicateBodies.push(turnNumber);
        }
        bodyFingerprints.add(bodyFingerprint);

        if (index > 0) {
          const previous = turns[index - 1];
          if (
            turn.parentResponseId &&
            previous.responseId &&
            turn.parentResponseId !== previous.responseId
          ) {
            chainBreaks.push({
              turn: turnNumber,
              expectedParent: previous.responseId,
              actualParent: turn.parentResponseId,
            });
          }

          if (
            turn.timestamp &&
            previous.timestamp &&
            Date.parse(turn.timestamp) < Date.parse(previous.timestamp)
          ) {
            timestampRegressions.push(turnNumber);
          }
        }

        for (const [role, markdown] of [
          ["user", turn.userMarkdown],
          ["Gemini", turn.assistantMarkdown],
        ]) {
          if (countOccurrences(markdown, /```/g) % 2 !== 0) {
            markdownWarnings.push(
              `turn ${turnNumber}${role} text has an unbalanced code fence`,
            );
          }

          if (countOccurrences(markdown, /\$\$/g) % 2 !== 0) {
            markdownWarnings.push(
              `turn ${turnNumber}${role} text has an unbalanced display-math delimiter`,
            );
          }
        }
      });

      if (chainBreaks.length > 0) {
        console.warn("[Gemini Exporter] Branch discontinuities detected", chainBreaks);
      }
      if (duplicateResponseIds.length > 0) {
        console.warn("[Gemini Exporter] Duplicate response IDs detected", duplicateResponseIds);
      }
      if (paginationWarnings.length > 0) {
        console.warn("[Gemini Exporter] Pagination warnings", paginationWarnings);
      }

      const fingerprint = fnv1a(
        turns
          .map(
            (turn) =>
              `${turn.responseId \vert{}\vert{} ""}\u0000${turn.userMarkdown}\u0000${turn.assistantMarkdown}`, ) .join("\u0001"), );  const structuralWarningCount = missing.length + duplicateResponseIds.length + chainBreaks.length + paginationWarnings.length;  return { turnCount: turns.length, missing, duplicateResponseIds, duplicateBodies, chainBreaks, timestampRegressions, markdownWarnings, paginationWarnings, structuralWarningCount, fingerprint, }; }  function normalizeBlock(markdown) { return String(markdown) .replace(/\r\n?/g, "\n") .replace(/^\n+\vert{}\n+$/g, ""); }  function escapeMarkdownLinkDestination(url) { return String(url).replace(/[()\\]/g, "\\$&"); }  function turnPreview(markdown, maxLength = 72) { const plainText = normalizeBlock(markdown) .replace(/<!--[\s\S]*?-->/g, " ") .replace(/```[^\n]*\n?/g, " ") .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1") .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") .replace(/<[^>]+>/g, " ") .replace(/[`*_~#$>|]/g, " ")
        .replace(/^\s*(?:[-+*]|\d+[.)])\s+/gm, "")
        .replace(/\s+/g, " ")
        .replace(/\s+([,.;:!?])/g, "$1")
        .trim();

      if (plainText.length <= maxLength) {
        return plainText;
      }

      const candidate = plainText.slice(0, maxLength + 1);
      const lastSpace = candidate.lastIndexOf(" ");
      const clipped =
        lastSpace >= Math.floor(maxLength * 0.6)
          ? candidate.slice(0, lastSpace)
          : plainText.slice(0, maxLength);

      return `${clipped.trimEnd()}…`;
    }

    function escapeMarkdownLinkText(text) {
      return String(text).replace(/([\\[\]])/g, "\\$1");
    }

    function renderMarkdown({
      title,
      sourceUrl,
      conversationId,
      exportedAt,
      turns,
      diagnostics,
      includeMetadata = true,
      includeOutline = true,
    }) {
      invariant(Array.isArray(turns) && turns.length > 0, "No turns to render.");

      const safeTitle = normalizeBlock(title || "Gemini conversation").replace(
        /\n+/g,
        " ",
      );
      const lines = [`# ${safeTitle}`, ""];

      if (includeMetadata) {
        lines.push(
          `> Source: [Google Gemini](${escapeMarkdownLinkDestination(sourceUrl)})`,
          `> Exported: ${exportedAt}`,
          `> Conversation: ${conversationId}`,
          `> Turns: ${turns.length}`,
          `> Validation fingerprint: \`${diagnostics.fingerprint}\``,
        );

        const warningSummary = [];
        if (diagnostics.missing?.length) {
          warningSummary.push(`missing content (${diagnostics.missing.join("; ")})`);
        }
        if (diagnostics.chainBreaks?.length) {
          warningSummary.push(
            `branch discontinuities at turns ${diagnostics.chainBreaks.map((b) => b.turn).join(", ")}`,
          );
        }
        if (diagnostics.duplicateResponseIds?.length) {
          warningSummary.push(
            `${diagnostics.duplicateResponseIds.length} duplicate response ID(s)`,
          );
        }
        if (diagnostics.paginationWarnings?.length) {
          warningSummary.push(diagnostics.paginationWarnings.join("; "));
        }
        if (warningSummary.length > 0) {
          lines.push(`> Warnings: ${warningSummary.join(" | ")}`);
        }

        lines.push("");
      }

      if (includeOutline) {
        lines.push("## Conversation outline", "");
        turns.forEach((turn, index) => {
          const number = index + 1;
          const preview = turnPreview(turn.userMarkdown);
          const label = preview
            ? `Turn ${number} — ${preview}`
            : `Turn ${number}`;

          lines.push(
            `${number}. [${escapeMarkdownLinkText(label)}](#turn-${number})`,
          );
        });
        lines.push("");
      }

      turns.forEach((turn, index) => {
        if (index > 0) {
          lines.push("---", "");
        }

        if (includeMetadata) {
          const commentParts = [
            `turn=${index + 1}`,
            turn.responseId ? `response=${turn.responseId}` : null,
            turn.candidateId ? `candidate=${turn.candidateId}` : null,
            turn.timestamp ? `timestamp=${turn.timestamp}` : null,
          ].filter(Boolean);

          lines.push(
            `<!-- gemini-export: ${commentParts.join(" ")} -->`,
            "",
          );
        }

        if (includeOutline) {
          lines.push(`## turn-${index + 1}`, "", "### User", "");
        } else {
          lines.push("## User", "");
        }

        const userBody = normalizeBlock(turn.userMarkdown);
        lines.push(
          userBody ||
            `*[Gemini Exporter: empty or attachment-only user message on turn ${index + 1}]*`,
          "",
        );

        if (includeOutline) {
          lines.push("### Gemini", "");
        } else {
          lines.push("## Gemini", "");
        }

        const assistantBody = normalizeBlock(turn.assistantMarkdown);
        lines.push(
          assistantBody ||
            `*[Gemini Exporter: empty or unrecognized Gemini response payload on turn ${index + 1} — rawTurn logged to console]*`,
          "",
        );
      });

      return `${lines.join("\n").replace(/\n{4,}/g, "\n\n\n").trim()}\n`;
    }

    function conversationIdFromPath(pathname) {
      const parts = String(pathname).split("/").filter(Boolean);
      const appIndex =
        parts[0] === "u" && /^\d+$/.test(parts[1] || "") ? 2 : 0;

      if (parts[appIndex] !== "app" || !parts[appIndex + 1]) {
        return null;
      }

      const conversationId = parts[appIndex + 1];
      return conversationId.startsWith("c_")
        ? conversationId
        : `c_${conversationId}`;
    }

    function accountScopedPath(pathname, targetPath) {
      const accountMatch = String(pathname).match(/^\/u\/(\d+)(?:\/|$)/);
      const normalizedTarget = `/${String(targetPath).replace(/^\/+/, "")}`;

      return accountMatch
        ? `/u/${accountMatch[1]}${normalizedTarget}`
        : normalizedTarget;
    }

    function cleanDocumentTitle(documentTitle) {
      const withoutProduct = String(documentTitle || "")
        .replace(/\s*[-–—]\s*Google Gemini\s*$/i, "")
        .trim();

      return withoutProduct || "Gemini conversation";
    }

    function safeFilename(title) {
      const cleaned = String(title || "Gemini conversation")
        .normalize("NFKC")
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
        .replace(/\s+/g, " ")
        .replace(/[.\s-]+$/g, "")
        .trim()
        .slice(0, 120);

      return `${cleaned || "Gemini conversation"}.md`;
    }

    return Object.freeze({
      HISTORY_RPC_ID,
      accountScopedPath,
      cleanDocumentTitle,
      collectHistoryPages,
      conversationIdFromPath,
      extractTurn,
      fnv1a,
      historyToChronologicalTurns,
      parseBatchexecuteResponse,
      parseHistoryPage,
      renderMarkdown,
      safeFilename,
      turnPreview,
      validateConversation,
    });
  },
);

(function runGeminiExporterUserscript() {
  "use strict";

  const Core = globalThis.GeminiWebExporterCore;
  if (!Core) {
    throw new Error("Gemini exporter core failed to initialize.");
  }

  const ROOT_ID = "gemini-web-exporter-root";
  const HISTORY_PAGE_SIZE = 50;
  const PREFERENCE_KEYS = Object.freeze({
    collapsed: "ui.collapsed",
    includeMetadata: "export.includeMetadata",
    includeOutline: "export.includeOutline",
  });
  const pageWindow =
    typeof unsafeWindow !== "undefined" ? unsafeWindow : globalThis;

  function isConversationPage() {
    return Core.conversationIdFromPath(location.pathname) !== null;
  }

  function getGeminiConfig() {
    const config = pageWindow.WIZ_global_data;
    const required = ["cfb2h", "FdrFJe", "SNlM0e"];

    if (
      !config ||
      required.some(
        (key) => typeof config[key] !== "string" || config[key].length === 0,
      )
    ) {
      throw new Error(
        "Gemini's page configuration is not ready. Reload the conversation and try again.",
      );
    }

    return config;
  }

  function makeRequestId() {
    return String(Math.floor(Math.random() * 9_000_000) + 1_000_000);
  }

  function cloneForPageRealm(value) {
    return typeof cloneInto === "function"
      ? cloneInto(value, pageWindow)
      : value;
  }

  function readBooleanPreference(key, fallback) {
    if (typeof GM_getValue !== "function") {
      return fallback;
    }

    try {
      const value = GM_getValue(key, fallback);
      return typeof value === "boolean" ? value : fallback;
    } catch (error) {
      console.warn("[Gemini Exporter] Could not read preference", key, error);
      return fallback;
    }
  }

  function writeBooleanPreference(key, value) {
    if (typeof GM_setValue !== "function") {
      return;
    }

    try {
      GM_setValue(key, Boolean(value));
    } catch (error) {
      console.warn("[Gemini Exporter] Could not save preference", key, error);
    }
  }

  async function fetchHistoryPage(conversationId, cursor) {
    const config = getGeminiConfig();
    const query = new URLSearchParams({
      rpcids: Core.HISTORY_RPC_ID,
      "source-path": location.pathname,
      bl: config.cfb2h,
      "f.sid": config.FdrFJe,
      hl: (document.documentElement.lang || "en").split("-")[0],
      _reqid: makeRequestId(),
      rt: "c",
    });
    const pageId = new URLSearchParams(location.search).get("pageId");
    if (pageId) {
      query.set("pageId", pageId);
    }
    const rpcArguments = [
      conversationId,
      HISTORY_PAGE_SIZE,
      cursor,
      1,
      [0],
      [4],
      null,
      1,
    ];
    const rpcCall = [
      Core.HISTORY_RPC_ID,
      JSON.stringify(rpcArguments),
      null,
      "generic",
    ];
    const body = new URLSearchParams({
      "f.req": JSON.stringify([[rpcCall]]),
      at: config.SNlM0e,
    });
    const endpointPath = Core.accountScopedPath(
      location.pathname,
      "/_/BardChatUi/data/batchexecute",
    );
    const endpoint = new URL(endpointPath, location.
