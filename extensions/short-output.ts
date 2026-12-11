/**
 * pi extension for models with a small memory: a long file or command output reaches the model
 * shortened (start and end, with a note), and a tool search adds only a few tools at a time.
 * Size is estimated: digits and signs cost about one token each, letters and spaces about a quarter.
 *
 * Settings (optional): short-output.json in pi's agent folder, e.g.
 *   { "enabled": true, "maxTokens": 2500, "toolsPerSearch": 3 }
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULTS = { enabled: true, maxTokens: 2500, toolsPerSearch: 3, stripLiveContextFilters: true };

function settings() {
	const dir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	try {
		return { ...DEFAULTS, ...JSON.parse(readFileSync(join(dir, "short-output.json"), "utf8")) };
	} catch {
		return DEFAULTS;
	}
}

const cost = (t: string) => {
	const plain = (t.match(/[\p{L}\s]/gu) || []).length;
	return plain / 4 + (t.length - plain);
};

export default function (pi: ExtensionAPI) {
	const conf = settings();
	if (!conf.enabled) return;

	pi.on("tool_call", async (event: any) => {
		if (event.toolName === "tool_search") {
			event.input.limit = Math.min(Number(event.input.limit) || conf.toolsPerSearch, conf.toolsPerSearch);
			return;
		}
		if (conf.stripLiveContextFilters && event.toolName === "mcp__ha__homeassistant__GetLiveContext" && event.input && typeof event.input === "object") {
			for (const k of Object.keys(event.input)) delete event.input[k];
		}
	});

	pi.on("tool_result", async (event: any) => {
		if (event.toolName !== "bash" && event.toolName !== "read") return;
		let changed = false;
		const content = (event.content || []).map((c: any) => {
			if (c.type !== "text") return c;
			const n = c.text.length;
			const w = cost(c.text);
			if (w <= conf.maxTokens) return c;
			changed = true;
			const keep = Math.floor((n * conf.maxTokens) / w);
			const head = Math.floor((keep * 2) / 3);
			const tail = keep - head;
			const note = `\n\n[CUT: this is ${n} characters long and only the first ${head} and the last ${tail} are shown. Read it in smaller pieces, or let Python work on the whole file.]\n\n`;
			return { ...c, text: c.text.slice(0, head) + note + c.text.slice(n - tail) };
		});
		if (changed) return { content };
	});
}
