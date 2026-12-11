/**
 * pi extension: tool-level safety gate underneath the prompt.
 *   1. Blocks risky Home Assistant / MCP actions (heaters, boilers, climate changes,
 *      Home Assistant restarts) so safety never relies on the prompt alone.
 *   2. Blocks read/edit/write/bash access to sensitive credential paths (default:
 *      ~/.config/ha-token) so bash cannot bypass MCP safety by calling HA directly.
 *
 * Settings: safety-gate.json in pi's agent folder. Off until that file says so, e.g.
 *   { "enabled": true, "protectPaths": ["~/.config/ha-token"] }
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULTS = {
	enabled: false,
	blockHeatersAndRestarts: true,
	protectPaths: ["~/.config/ha-token"],
};

const home = (p: string) => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p);

function real(p: string): string {
	if (existsSync(p)) return realpathSync(p);
	const up = dirname(p);
	return up === p ? p : join(real(up), basename(p));
}

const READ_MCP_RE = /^(GetLiveContext|GetDateTime|get_items|search|search_actions|get_history|search_statistics|get_\w+_settings|list_\w+)$/;

export function isRiskyMcpCall(toolName: string, input: any): string | null {
	if (!toolName.startsWith("mcp__")) return null;
	const tail = toolName.split("__").pop() ?? toolName;
	if (READ_MCP_RE.test(tail)) return null;

	const lowerName = toolName.toLowerCase();
	const rawArgs = JSON.stringify(input ?? {}).toLowerCase();
	const targetName = String(input?.name ?? "").trim().toLowerCase();
	const action = String(input?.action ?? "").trim().toLowerCase();

	if (lowerName.includes("climate__") || action.startsWith("climate.")) {
		return "climate/thermostat changes";
	}
	if (action === "homeassistant.restart" || lowerName.includes("restart")) {
		return "Home Assistant restarts";
	}
	if (
		targetName === "heat" ||
		targetName === "heater" ||
		targetName === "boiler thermostat" ||
		targetName === "kombi" ||
		/\b(switch\.heat|heater|boiler|kombi)\b/.test(rawArgs)
	) {
		return "heater/boiler controls";
	}
	return null;
}

export function touchesProtectedPath(toolName: string, input: any, cwd: string, protectedRealPaths: string[]): boolean {
	if (!protectedRealPaths.length) return false;
	if (toolName === "read" || toolName === "write" || toolName === "edit") {
		const raw = String(input?.path ?? input?.file_path ?? "").replace(/^@/, "");
		if (!raw) return false;
		const target = real(resolve(cwd, home(raw)));
		return protectedRealPaths.some((p) => target === p);
	}
	if (toolName === "bash") {
		const cmd = String(input?.command ?? "");
		return protectedRealPaths.some((p) => {
			const base = basename(p);
			return cmd.includes(p) || cmd.includes(`~/.config/${base}`) || cmd.includes(`.config/${base}`);
		});
	}
	return false;
}

export default function (pi: ExtensionAPI) {
	const dir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	let conf = DEFAULTS;
	try {
		conf = { ...DEFAULTS, ...JSON.parse(readFileSync(join(dir, "safety-gate.json"), "utf8")) };
	} catch {
		return; // no settings file
	}
	if (!conf.enabled) return;

	const protectedRealPaths = (Array.isArray(conf.protectPaths) ? conf.protectPaths : [])
		.map((p) => real(resolve(home(String(p)))));

	pi.on("tool_call", async (event: any, ctx) => {
		const tn = String(event.toolName ?? "");
		if (conf.blockHeatersAndRestarts) {
			const risk = isRiskyMcpCall(tn, event.input);
			if (risk) {
				return {
					block: true,
					reason:
						`BLOCKED by safety-gate (${risk}): heaters, boilers, climate changes, and Home Assistant restarts cannot be run automatically. ` +
						"Do not retry or search for workarounds — immediately explain this safety rule to the user.",
				};
			}
		}
		if (touchesProtectedPath(tn, event.input, ctx.cwd, protectedRealPaths)) {
			return {
				block: true,
				reason: "BLOCKED by safety-gate: credential files (such as ~/.config/ha-token) cannot be read from tools or bash.",
			};
		}
	});
}
