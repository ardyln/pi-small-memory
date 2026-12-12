/**
 * pi extension for models with a small memory:
 *   1. when memory is nearly full, ask the model once to save its progress to a notes file
 *      (higher askAt, turn cooldown, and skips if notes.md was just updated);
 *   2. after pi shortens the conversation, show a short tail of notes.md (capped at maxChars)
 *      plus an optional factual log of non-read MCP actions so the model never confuses a
 *      failed or missing device with a completed action;
 *   3. skips re-injecting identical text within minTurnsBetweenShows turns to prevent
 *      cut -> inject -> cut thrashing.
 *
 * Settings (all optional): save-notes.json in pi's agent folder, e.g.
 *   {
 *     "enabled": true, "file": "notes.md", "askAt": 0.72, "showAfter": true,
 *     "maxChars": 1200, "minTurns": 6, "skipRecentTurns": 3,
 *     "minTurnsBetweenShows": 4, "trackActions": true, "maxActions": 10
 *   }
 * askAt is the share of the context window that must be in use. It has to be below the
 * point where pi shortens: (contextWindow - reserveTokens) / contextWindow.
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULTS = {
	enabled: true,
	file: "notes.md",
	askAt: 0.72,
	showAfter: true,
	maxChars: 1200,
	minTurns: 6,
	skipRecentTurns: 3,
	minTurnsBetweenShows: 4,
	trackActions: true,
	maxActions: 10,
	searchNudgeAt: 5,
	shortPromptChars: 45,
	shortSearchNudgeAt: 3,
};

const READ_MCP_RE = /^(GetLiveContext|GetDateTime|get_items|search|search_actions|get_history|search_statistics|get_\w+_settings|list_\w+)$/;
const LOOKUP_TOOL_RE = /^(read|tool_search)$/;
const LOOKUP_BASH_RE = /\b(find-notes|find-text|find-recipes|ddgs|curl|wget|grep|rg|find|ls|cat|head|tail|wc|pwd|which|getent)\b/;

function settings() {
	const dir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	try {
		return { ...DEFAULTS, ...JSON.parse(readFileSync(join(dir, "save-notes.json"), "utf8")) };
	} catch {
		return DEFAULTS;
	}
}

function isWriteOrControlMcp(toolName: string): boolean {
	if (!toolName.startsWith("mcp__")) return false;
	const tail = toolName.split("__").pop() ?? toolName;
	return !READ_MCP_RE.test(tail);
}

function summarizeArgs(input: any): string {
	if (!input || typeof input !== "object") return "";
	try {
		const s = JSON.stringify(input);
		return s.length > 90 ? s.slice(0, 87) + "..." : s;
	} catch {
		return "";
	}
}

export default function (pi: ExtensionAPI) {
	const conf = settings();
	if (!conf.enabled) return;
	let asked = false;
	let seen: string | undefined; // the last shortening already handled
	let turn = 0;
	let lastAskTurn = -999;
	let lastNotesMtime = 0;
	let lastNotesEditTurn = -999;
	let lastShownContent = "";
	let lastShowTurn = -999;
	let consecutiveLookups = 0;
	let nudgedAt = 0;
	let isShortPrompt = false;
	const actionLog: string[] = [];

	const isLookupCall = (tn: string, input: any): boolean => {
		if (LOOKUP_TOOL_RE.test(tn)) return true;
		if (tn.startsWith("mcp__") && !isWriteOrControlMcp(tn)) return true;
		if (tn === "bash") {
			const cmd = String(input?.command ?? "");
			return LOOKUP_BASH_RE.test(cmd) && !/\b(python3?|node|sed\s+-i|rm|mv|cp|mkdir|chmod|git\s+commit|git\s+push)\b/.test(cmd);
		}
		return false;
	};

	const checkNotesMtime = (ctx: any) => {
		try {
			const st = statSync(resolve(ctx.cwd, conf.file));
			if (st.isFile() && st.mtimeMs > lastNotesMtime) {
				lastNotesMtime = st.mtimeMs;
				lastNotesEditTurn = turn;
			}
		} catch {
			// no notes file yet
		}
	};

	const ledgerBlock = (): string => {
		if (!conf.trackActions || conf.maxActions <= 0) return "";
		const lines = actionLog.length ? actionLog.slice(-conf.maxActions).join("\n") : "(none yet)";
		return (
			`\n\nVerified MCP actions so far (trust this list over older notes; remove any claim from ${conf.file} not backed by an OK entry here):\n${lines}`
		);
	};

	const showNotes = (ctx: any) => {
		if (!conf.showAfter) return;
		const path = resolve(ctx.cwd, conf.file);
		let text = "";
		try {
			const st = statSync(path);
			if (st.isFile()) {
				lastNotesMtime = Math.max(lastNotesMtime, st.mtimeMs);
				text = readFileSync(path, "utf8").trim();
			}
		} catch {
			// no notes yet
		}
		if (!text && !actionLog.length) return;
		if (text.length > conf.maxChars)
			text = `[last ${conf.maxChars} chars of ${conf.file}]\n${text.slice(-conf.maxChars)}`;
		const body = (text ? `Older messages shortened. ${conf.file}:\n\n${text}` : "Older messages shortened.") + ledgerBlock();
		if (body === lastShownContent && turn - lastShowTurn < conf.minTurnsBetweenShows) return;
		lastShownContent = body;
		lastShowTurn = turn;
		pi.sendMessage({ customType: "save-notes", display: true, content: body }, { deliverAs: "steer" });
	};

	// Add-ons such as pi-tuck shorten during a run without a session_compact event,
	// so look for a new shortening in the session itself.
	const shortened = (ctx: any) => {
		const last = ctx.sessionManager.getBranch().findLast((e: any) => e.type === "compaction");
		if (!last || last.id === seen) return false;
		seen = last.id;
		asked = false;
		return true;
	};

	pi.on("session_start", async (_event, ctx) => {
		shortened(ctx); // a reopened session: its old shortenings are not news
		checkNotesMtime(ctx);
		turn = 0;
		lastAskTurn = -999;
		lastNotesEditTurn = -999;
		lastShownContent = "";
		lastShowTurn = -999;
		consecutiveLookups = 0;
		nudgedAt = 0;
		isShortPrompt = false;
		actionLog.length = 0;
	});

	pi.on("before_agent_start", async (event: any) => {
		consecutiveLookups = 0;
		nudgedAt = 0;
		const prompt = String(event?.prompt ?? "").trim();
		isShortPrompt = conf.shortPromptChars > 0 && prompt.length > 0 && prompt.length <= conf.shortPromptChars;
	});

	pi.on("tool_result", async (event: any) => {
		const tn = String(event.toolName ?? "");
		if (conf.searchNudgeAt > 0) {
			if (isLookupCall(tn, event.input)) consecutiveLookups += 1;
			else {
				consecutiveLookups = 0;
				nudgedAt = 0;
			}
		}
		if (!conf.trackActions || conf.maxActions <= 0) return;
		if (!isWriteOrControlMcp(tn)) return;
		const shortName = tn.replace(/^mcp__[^_]+__/, "");
		const status = event.isError ? "ERR" : "OK";
		const entry = `- [${status}] ${shortName} ${summarizeArgs(event.input)}`.trim();
		actionLog.push(entry);
		if (actionLog.length > conf.maxActions * 2) actionLog.splice(0, actionLog.length - conf.maxActions * 2);
	});

	pi.on("session_compact", async (_event, ctx) => {
		if (shortened(ctx)) showNotes(ctx);
	});

	pi.on("turn_end", async (event: any, ctx) => {
		turn += 1;
		checkNotesMtime(ctx);
		// Only between steps: when the model has just finished, there is nothing to carry over.
		if (!event.toolResults?.length) return;
		if (shortened(ctx)) return showNotes(ctx);
		const nudgeAt =
			isShortPrompt && conf.shortSearchNudgeAt > 0
				? Math.min(conf.shortSearchNudgeAt, conf.searchNudgeAt || conf.shortSearchNudgeAt)
				: conf.searchNudgeAt;
		if (nudgeAt > 0 && consecutiveLookups >= nudgeAt && consecutiveLookups - nudgedAt >= nudgeAt) {
			nudgedAt = consecutiveLookups;
			pi.sendMessage(
				{
					customType: "save-notes",
					display: true,
					content:
						`You have made ${consecutiveLookups} lookup/fetch calls in a row. ` +
						"If you already have enough to answer, if multiple candidates exist, if the request is ambiguous, or if the info/tool is unavailable, stop searching and reply or ask one short clarifying question now.",
				},
				{ deliverAs: "steer" },
			);
		}
		if (asked) return;
		if (turn - lastAskTurn < conf.minTurns) return;
		if (turn - lastNotesEditTurn <= conf.skipRecentTurns) return;
		const use = ctx.getContextUsage();
		if (!use?.tokens || use.tokens < conf.askAt * use.contextWindow) return;
		asked = true;
		lastAskTurn = turn;
		pi.sendMessage(
			{
				customType: "save-notes",
				display: true,
				content:
					`Memory nearly full. Briefly update ${conf.file} (done list, key results, next step; drop old lines; only record actions that actually succeeded), then continue.` +
					ledgerBlock(),
			},
			{ deliverAs: "steer" },
		);
	});
}
