/**
 * pi extension for models with a small memory:
 *   1. when memory is nearly full, ask the model once to save its progress to a notes file;
 *   2. after pi shortens the conversation, show the model its notes again.
 * The model decides what is worth saving; this only picks the moment.
 *
 * Settings (all optional): save-notes.json in pi's agent folder, e.g.
 *   { "enabled": true, "file": "notes.md", "askAt": 0.65, "showAfter": true, "maxChars": 5000 }
 * askAt is the share of the context window that must be in use. It has to be below the
 * point where pi shortens: (contextWindow - reserveTokens) / contextWindow.
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULTS = { enabled: true, file: "notes.md", askAt: 0.65, showAfter: true, maxChars: 5000 };

function settings() {
	const dir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	try {
		return { ...DEFAULTS, ...JSON.parse(readFileSync(join(dir, "save-notes.json"), "utf8")) };
	} catch {
		return DEFAULTS;
	}
}

export default function (pi: ExtensionAPI) {
	const conf = settings();
	if (!conf.enabled) return;
	let asked = false;
	let seen: string | undefined; // the last shortening already handled

	const showNotes = (ctx: any) => {
		if (!conf.showAfter) return;
		const path = resolve(ctx.cwd, conf.file);
		let text: string;
		try {
			if (!statSync(path).isFile()) return;
			text = readFileSync(path, "utf8").trim();
		} catch {
			return; // no notes yet
		}
		if (!text) return;
		if (text.length > conf.maxChars)
			text = `[only the last ${conf.maxChars} characters; read the file for the rest]\n${text.slice(-conf.maxChars)}`;
		pi.sendMessage(
			{ customType: "save-notes", display: true, content: `Older messages were just shortened. Your own ${conf.file} says:\n\n${text}` },
			{ deliverAs: "steer" },
		);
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
	});

	pi.on("session_compact", async (_event, ctx) => {
		if (shortened(ctx)) showNotes(ctx);
	});

	pi.on("turn_end", async (event: any, ctx) => {
		// Only between steps: when the model has just finished, there is nothing to carry over.
		if (!event.toolResults?.length) return;
		if (shortened(ctx)) return showNotes(ctx);
		if (asked) return;
		const use = ctx.getContextUsage();
		if (!use?.tokens || use.tokens < conf.askAt * use.contextWindow) return;
		asked = true;
		pi.sendMessage(
			{
				customType: "save-notes",
				display: true,
				content:
					`Your memory is nearly full and older messages will soon be shortened. Before anything else, update ${conf.file}: ` +
					"results you will need later, what you changed, what you found out or ruled out, and what to do next. " +
					"A few short lines; remove what is out of date. Then go on with your work.",
			},
			{ deliverAs: "steer" },
		);
	});
}
