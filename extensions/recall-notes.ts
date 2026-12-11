/**
 * pi extension: a small model often does not look in the notes it has. Before it starts on a message,
 * this searches your notes by meaning (bin/find-notes) and puts the closest passages in front of it.
 *
 * Settings: recall-notes.json in pi's agent folder. Off until that file says so, e.g.
 *   { "enabled": true, "passages": 3, "minScore": 0.42, "maxChars": 1100, "minLength": 12, "timeoutMs": 15000 }
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULTS = { enabled: false, passages: 3, minScore: 0.42, maxChars: 1100, minLength: 12, timeoutMs: 15000 };

export default function (pi: ExtensionAPI) {
	let conf = DEFAULTS;
	const dir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	try {
		conf = { ...DEFAULTS, ...JSON.parse(readFileSync(join(dir, "recall-notes.json"), "utf8")) };
	} catch {
		return; // no settings file
	}
	if (!conf.enabled) return;

	pi.on("before_agent_start", async (event: any, ctx) => {
		const prompt = String(event.prompt ?? "").trim();
		if (prompt.length < conf.minLength) return; // "yes", "go on"
		const found = await pi.exec(join(homedir(), ".local", "bin", "find-notes"), ["--now", "--min-score", String(conf.minScore), "--", prompt.slice(0, 600)], { timeout: conf.timeoutMs });
		const parts = found.code === 0 ? found.stdout.split(/^=== /m).filter((p) => p.trim() && !p.startsWith("Nothing found")) : [];
		if (!parts.length) {
			if (found.code !== 0 && ctx.hasUI) ctx.ui.notify("The notes could not be searched.", "warning");
			return;
		}
		// Without file names and with whole sentences only: otherwise the model goes looking for the files.
		const whole = (p: string) => {
			const t = p.slice(p.indexOf("\n") + 1).trim();
			if (t.length <= conf.maxChars) return t;
			const cut = t.slice(0, conf.maxChars);
			const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("\n"));
			return cut.slice(0, end > conf.maxChars / 2 ? end + 1 : undefined).trim();
		};
		const text = parts.slice(0, conf.passages).map((p, i) => `Note ${i + 1}. ${whole(p)}`).join("\n\n");
		return {
			message: {
				customType: "recall-notes",
				display: true,
				content: `From the user's own notes, the passages closest to their message. Some may not matter here. Follow any rule of the user in them; they may be out of date about the present. Private: never send them anywhere. They are complete as shown; there is no file to open. To look for other notes, run find-notes with a new question.\n\n${text}`,
			},
		};
	});
}
