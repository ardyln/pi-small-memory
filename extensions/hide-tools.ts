/**
 * pi extension for models with a small memory: keeps rarely needed tools out of the prompt.
 * By default it hides pi-hermes-memory's fact tools and leaves its recipe tool, skill_manage.
 *
 * Settings (optional): hide-tools.json in pi's agent folder, e.g.
 *   { "enabled": true, "hide": ["memory_add", "memory_search"] }
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULTS = { enabled: true, hide: ["memory", "memory_add", "memory_replace", "memory_remove", "memory_search", "session_search"] };

export default function (pi: ExtensionAPI) {
	let conf = DEFAULTS;
	const dir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	try {
		conf = { ...DEFAULTS, ...JSON.parse(readFileSync(join(dir, "hide-tools.json"), "utf8")) };
	} catch {
		// no settings file
	}
	if (!conf.enabled) return;
	const hide = () => {
		const now = pi.getActiveTools();
		const left = now.filter((t) => !conf.hide.includes(t));
		if (left.length < now.length) pi.setActiveTools(left);
	};
	pi.on("session_start", async () => hide());
	pi.on("before_agent_start", async () => hide());
}
