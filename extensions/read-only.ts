/**
 * pi extension: folders the model may read but never change.
 * The write and edit tools are refused there, and every bash command runs with these folders
 * mounted read-only (bubblewrap), so rm, sed -i or a script cannot change them either.
 * If bubblewrap is missing, bash is refused: no silent loss of protection.
 *
 * Settings: read-only.json in pi's agent folder. Without paths it does nothing. E.g.
 *   { "enabled": true, "paths": ["~/notes"] }
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { createBashTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BWRAP = "/usr/bin/bwrap";
const home = (p: string) => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p);
const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** The real place of a path, also when its last parts do not exist yet. */
function real(p: string): string {
	if (existsSync(p)) return realpathSync(p);
	const up = dirname(p);
	return up === p ? p : join(real(up), basename(p));
}

export default function (pi: ExtensionAPI) {
	const dir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	const file = join(dir, "read-only.json");
	if (!existsSync(file)) return;
	const conf = JSON.parse(readFileSync(file, "utf8")); // a broken file stops here loudly
	if (conf.enabled === false || !conf.paths?.length) return;
	const paths: string[] = conf.paths.map((p: string) => real(resolve(home(p))));
	const inside = (p: string) => paths.some((r) => p === r || p.startsWith(r + sep));

	pi.on("tool_call", async (event: any, ctx) => {
		if (event.toolName === "bash" && !existsSync(BWRAP))
			return { block: true, reason: "bubblewrap is not installed, so the read-only folders cannot be protected" };
		if (event.toolName !== "write" && event.toolName !== "edit") return;
		const p = String(event.input.path ?? event.input.file_path ?? "").replace(/^@/, "");
		if (inside(real(resolve(ctx.cwd, home(p))))) return { block: true, reason: `${p} is read-only for you` };
	});

	// Registered per session, because the working folder can differ between sessions.
	pi.on("session_start", async (_event, ctx) => {
		const binds = paths.filter(existsSync).map((p) => `--ro-bind ${quote(p)} ${quote(p)}`).join(" ");
		pi.registerTool(
			createBashTool(ctx.cwd, {
				spawnHook: ({ command, cwd, env }) => ({
					command: `exec ${BWRAP} --dev-bind / / ${binds} -- /bin/bash -c ${quote(command)}`,
					cwd,
					env,
				}),
			}),
		);
	});
}
