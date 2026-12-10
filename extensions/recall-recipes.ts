/**
 * pi extension: a small model rarely opens saved recipes on its own. Before it starts on a message,
 * this searches saved recipes (SKILL.md) by meaning (bin/find-recipes) and puts the single closest match
 * in front of it, along with whether it has been proven by a real check in a later session.
 *
 * Settings: recall-recipes.json in pi's agent folder. Off until that file says so, e.g.
 *   { "enabled": true, "minScore": 0.4, "maxChars": 3500, "minLength": 12, "timeoutMs": 15000 }
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULTS = {
	enabled: false,
	minScore: 0.4,
	maxChars: 3500,
	minLength: 12,
	timeoutMs: 15000,
	skillsDir: "",
	statusDir: "",
	requireLaterSession: true,
};

interface StatusEntry {
	status: "proven" | "unproven";
	hash: string;
	createdSession?: string;
	updatedAt: string;
	provenAt?: string;
	provenSession?: string;
	provenBy?: string;
}

const home = (p: string) => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p);

/** The real place of a path, also when its last parts do not exist yet. */
function real(p: string): string {
	if (existsSync(p)) return realpathSync(p);
	const up = dirname(p);
	return up === p ? p : join(real(up), basename(p));
}

function inside(target: string, root: string): boolean {
	return target === root || target.startsWith(root + sep);
}

function sha256(filePath: string): string {
	return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function validSlug(slug: string): boolean {
	return Boolean(slug) && !slug.includes("/") && !slug.includes("\\") && slug !== "." && slug !== "..";
}

export default function (pi: ExtensionAPI) {
	const dir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	let conf = DEFAULTS;
	try {
		conf = { ...DEFAULTS, ...JSON.parse(readFileSync(join(dir, "recall-recipes.json"), "utf8")) };
	} catch {
		return; // no settings file
	}
	if (!conf.enabled) return;

	const skillsDir = conf.skillsDir ? resolve(dir, home(conf.skillsDir)) : join(dir, "pi-hermes-memory", "skills");
	const statusDir = conf.statusDir ? resolve(dir, home(conf.statusDir)) : join(dir, "recipe-status");
	mkdirSync(statusDir, { recursive: true });

	const localBin = join(homedir(), ".local", "bin", "find-recipes");
	const repoBin = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "find-recipes");
	const findRecipesBin = existsSync(localBin) ? localBin : repoBin;

	const realSkillsRoot = real(resolve(skillsDir));
	const realStatusRoot = real(resolve(statusDir));
	const statusFile = join(statusDir, "status.json");

	let lastRecalledSlug: string | null = null;

	const loadStatus = (): Record<string, StatusEntry> => {
		try {
			const parsed = JSON.parse(readFileSync(statusFile, "utf8"));
			return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
		} catch {
			return {};
		}
	};

	const saveStatus = (data: Record<string, StatusEntry>) => {
		mkdirSync(statusDir, { recursive: true });
		const tmp = join(statusDir, `.status-${process.pid}-${Date.now()}.tmp`);
		writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
		renameSync(tmp, statusFile);
	};

	const effectiveStatus = (data: Record<string, StatusEntry>, slug: string, skillFile: string): "proven" | "unproven" => {
		const entry = data[slug];
		if (!entry || entry.status !== "proven") return "unproven";
		try {
			return entry.hash === sha256(skillFile) ? "proven" : "unproven";
		} catch {
			return "unproven";
		}
	};

	const spawnBackgroundRefresh = () => {
		try {
			const child = spawn(findRecipesBin, ["--refresh", "--dir", skillsDir, "--status-dir", statusDir], {
				detached: true,
				stdio: "ignore",
				env: process.env,
			});
			child.on("error", () => {});
			child.unref();
		} catch {
			// best-effort background refresh
		}
	};

	const hasAnyRecipes = (): boolean => {
		try {
			for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
				if ((entry.isDirectory() || entry.isSymbolicLink()) && existsSync(join(skillsDir, entry.name, "SKILL.md"))) {
					return true;
				}
			}
		} catch {
			return false;
		}
		return false;
	};

	pi.on("session_start", async () => {
		lastRecalledSlug = null;
	});

	pi.on("tool_call", async (event: any, ctx) => {
		if (event.toolName !== "write" && event.toolName !== "edit") return;
		const p = String(event.input.path ?? event.input.file_path ?? "").replace(/^@/, "");
		if (inside(real(resolve(ctx.cwd, home(p))), realStatusRoot)) {
			return {
				block: true,
				reason: "recipe status cannot be changed by the model; only a real check in a later session can mark a recipe proven",
			};
		}
	});

	pi.on("tool_result", async (event: any, ctx) => {
		if (event.toolName !== "skill_manage" || event.isError) return;
		let details = event.details;
		if (!details || typeof details !== "object" || details.success === undefined) {
			try {
				const text = event.content?.[0]?.type === "text" ? event.content[0].text : "";
				details = text ? JSON.parse(text) : null;
			} catch {
				return;
			}
		}
		if (!details?.success || typeof details.path !== "string") return;
		const targetReal = real(resolve(details.path));
		if (!inside(targetReal, realSkillsRoot)) return;

		const slug = basename(dirname(details.path));
		if (!validSlug(slug)) return;

		const action = String(event.input?.action ?? "");
		if (action === "delete") {
			const data = loadStatus();
			if (slug in data) {
				delete data[slug];
				saveStatus(data);
			}
			spawnBackgroundRefresh();
			return;
		}

		if (action === "create" || action === "patch" || action === "update" || action === "edit") {
			if (!existsSync(details.path)) return;
			const data = loadStatus();
			data[slug] = {
				status: "unproven",
				hash: sha256(details.path),
				createdSession: ctx.sessionManager.getSessionId(),
				updatedAt: new Date().toISOString(),
			};
			saveStatus(data);
			spawnBackgroundRefresh();
		}
	});

	pi.on("before_agent_start", async (event: any, ctx) => {
		const prompt = String(event.prompt ?? "").trim();
		if (prompt.length < conf.minLength) return;
		if (!hasAnyRecipes()) return;

		const found = await pi.exec(
			findRecipesBin,
			["--now", "--json", "--min-score", String(conf.minScore), "--dir", skillsDir, "--status-dir", statusDir, "--", prompt.slice(0, 600)],
			{ timeout: conf.timeoutMs },
		);
		if (found.code !== 0) {
			if (ctx.hasUI) ctx.ui.notify("The recipes could not be searched.", "warning");
			return;
		}

		let match: { slug?: string; score?: number; status?: string; text?: string } | null = null;
		try {
			match = JSON.parse(found.stdout.trim() || "null");
		} catch {
			return;
		}
		if (!match || typeof match.text !== "string" || !match.text.trim() || typeof match.slug !== "string") return;

		lastRecalledSlug = match.slug;

		const whole = (t: string) => {
			if (t.length <= conf.maxChars) return t;
			const cut = t.slice(0, conf.maxChars);
			const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("\n"));
			return cut.slice(0, end > conf.maxChars / 2 ? end + 1 : undefined).trim();
		};
		const body = whole(match.text.trim());
		const status = match.status === "proven" ? "proven" : "unproven";
		const header =
			status === "proven"
				? "A saved recipe matches this task (status: proven — confirmed by a real check in an earlier session). Follow its steps and watch out for its pitfalls, and still verify your final result. This is the complete recipe; there is no file to open."
				: "A saved recipe matches this task (status: unproven — not yet confirmed by a real check in a later session). Use it as a starting point, but check every step yourself and verify your final result; do not assume it is right. This is the complete recipe; there is no file to open.";

		return {
			message: {
				customType: "recall-recipes",
				display: true,
				content: `${header}\n\n${body}`,
				details: { slug: match.slug, score: match.score, status },
			},
		};
	});

	pi.registerCommand("recipe-prove", {
		description: "Mark a saved recipe proven after a real check in a later session (/recipe-prove [name])",
		handler: async (args, ctx) => {
			const slug = args.trim() || lastRecalledSlug || "";
			if (!slug) {
				ctx.ui.notify("Give a recipe name, or run this after a recipe was recalled.", "warning");
				return;
			}
			if (!validSlug(slug)) {
				ctx.ui.notify(`Invalid recipe name '${slug}'.`, "error");
				return;
			}
			const skillFile = join(skillsDir, slug, "SKILL.md");
			if (!existsSync(skillFile)) {
				ctx.ui.notify(`Recipe '${slug}' not found.`, "error");
				return;
			}
			const data = loadStatus();
			const prev = data[slug];
			const sid = ctx.sessionManager.getSessionId();
			if (conf.requireLaterSession && prev?.createdSession && prev.createdSession === sid) {
				ctx.ui.notify(`Cannot prove '${slug}' in the same session that created or edited it; check it in a later session first.`, "warning");
				return;
			}
			const now = new Date().toISOString();
			const entry: StatusEntry = {
				status: "proven",
				hash: sha256(skillFile),
				updatedAt: now,
				provenAt: now,
				provenSession: sid,
				provenBy: "user",
			};
			if (prev?.createdSession) entry.createdSession = prev.createdSession;
			data[slug] = entry;
			saveStatus(data);
			ctx.ui.notify(`Recipe '${slug}' marked proven.`, "info");
		},
	});

	pi.registerCommand("recipe-unprove", {
		description: "Reset a saved recipe back to unproven (/recipe-unprove [name])",
		handler: async (args, ctx) => {
			const slug = args.trim() || lastRecalledSlug || "";
			if (!slug) {
				ctx.ui.notify("Give a recipe name, or run this after a recipe was recalled.", "warning");
				return;
			}
			if (!validSlug(slug)) {
				ctx.ui.notify(`Invalid recipe name '${slug}'.`, "error");
				return;
			}
			const skillFile = join(skillsDir, slug, "SKILL.md");
			const data = loadStatus();
			const prev = data[slug];
			if (!existsSync(skillFile) && !prev) {
				ctx.ui.notify(`Recipe '${slug}' not found.`, "error");
				return;
			}
			const entry: StatusEntry = {
				status: "unproven",
				hash: existsSync(skillFile) ? sha256(skillFile) : (prev?.hash ?? ""),
				updatedAt: new Date().toISOString(),
			};
			if (prev?.createdSession) entry.createdSession = prev.createdSession;
			data[slug] = entry;
			saveStatus(data);
			ctx.ui.notify(`Recipe '${slug}' marked unproven.`, "info");
		},
	});

	pi.registerCommand("recipes", {
		description: "List saved recipes and their proven/unproven status",
		handler: async (_args, ctx) => {
			const data = loadStatus();
			let names: string[] = [];
			try {
				names = readdirSync(skillsDir, { withFileTypes: true })
					.filter((e) => (e.isDirectory() || e.isSymbolicLink()) && existsSync(join(skillsDir, e.name, "SKILL.md")))
					.map((e) => e.name)
					.sort();
			} catch {
				names = [];
			}
			if (!names.length) {
				ctx.ui.notify("No recipes saved.", "info");
				return;
			}
			const lines = names.map((slug) => `${slug} [${effectiveStatus(data, slug, join(skillsDir, slug, "SKILL.md"))}]`);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
