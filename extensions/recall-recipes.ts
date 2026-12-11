/**
 * pi extension: a small model rarely opens saved recipes on its own. Before it starts on a message,
 * and after completed tool turns during multi-step runs (midRun), this searches saved recipes (SKILL.md)
 * by meaning (bin/find-recipes) and puts the single closest match in front of it, along with whether it has
 * been proven by a real check in a later session.
 *
 * Settings: recall-recipes.json in pi's agent folder. Off until that file says so, e.g.
 *   { "enabled": true, "midRun": true, "minScore": 0.4, "maxChars": 3500, "minLength": 25,
 *     "timeoutMs": 15000, "maxShowsPerSlug": 2, "minTurnsBetweenSameSlug": 8 }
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
	midRun: true,
	minScore: 0.4,
	maxChars: 3500,
	minLength: 25,
	timeoutMs: 15000,
	skillsDir: "",
	statusDir: "",
	requireLaterSession: true,
	maxShowsPerSlug: 2,
	minTurnsBetweenSameSlug: 8,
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
	const shownSlugs = new Set<string>();
	const showCounts = new Map<string, number>();
	const lastShowTurn = new Map<string, number>();
	let turn = 0;
	let seenCompaction: string | undefined;

	const canShowSlug = (slug: string): boolean => {
		if (shownSlugs.has(slug)) return false;
		if (conf.maxShowsPerSlug > 0 && (showCounts.get(slug) ?? 0) >= conf.maxShowsPerSlug) return false;
		const prev = lastShowTurn.get(slug);
		if (conf.minTurnsBetweenSameSlug > 0 && prev !== undefined && turn - prev < conf.minTurnsBetweenSameSlug) return false;
		return true;
	};

	const recordShow = (slug: string) => {
		lastRecalledSlug = slug;
		shownSlugs.add(slug);
		showCounts.set(slug, (showCounts.get(slug) ?? 0) + 1);
		lastShowTurn.set(slug, turn);
	};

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

	const listRecipeSlugs = (): string[] => {
		try {
			return readdirSync(skillsDir, { withFileTypes: true })
				.filter((e) => (e.isDirectory() || e.isSymbolicLink()) && existsSync(join(skillsDir, e.name, "SKILL.md")))
				.map((e) => e.name)
				.sort();
		} catch {
			return [];
		}
	};

	const shortened = (ctx: any): boolean => {
		const last = ctx.sessionManager.getBranch().findLast((e: any) => e.type === "compaction");
		if (!last || last.id === seenCompaction) return false;
		seenCompaction = last.id;
		return true;
	};

	interface RecipeMatch {
		slug: string;
		score?: number;
		status: "proven" | "unproven";
		text: string;
	}

	const searchRecipe = async (query: string, ctx: any): Promise<RecipeMatch | null> => {
		const found = await pi.exec(
			findRecipesBin,
			["--now", "--json", "--min-score", String(conf.minScore), "--dir", skillsDir, "--status-dir", statusDir, "--", query.slice(0, 600)],
			{ timeout: conf.timeoutMs },
		);
		if (found.code !== 0) {
			if (ctx.hasUI) ctx.ui.notify("The recipes could not be searched.", "warning");
			return null;
		}
		let match: { slug?: string; score?: number; status?: string; text?: string } | null = null;
		try {
			match = JSON.parse(found.stdout.trim() || "null");
		} catch {
			return null;
		}
		if (!match || typeof match.text !== "string" || !match.text.trim() || typeof match.slug !== "string") return null;
		return {
			slug: match.slug,
			score: match.score,
			status: match.status === "proven" ? "proven" : "unproven",
			text: match.text,
		};
	};

	const formatRecallContent = (match: RecipeMatch): string => {
		const whole = (t: string) => {
			if (t.length <= conf.maxChars) return t;
			const cut = t.slice(0, conf.maxChars);
			const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("\n"));
			return cut.slice(0, end > conf.maxChars / 2 ? end + 1 : undefined).trim();
		};
		const body = whole(match.text.trim());
		const header =
			match.status === "proven"
				? "A saved recipe matches this task (status: proven — confirmed by a real check in an earlier session). Follow its steps and watch out for its pitfalls, and still verify your final result. This is the complete recipe; there is no file to open."
				: "A saved recipe matches this task (status: unproven — not yet confirmed by a real check in a later session). Use it as a starting point, but check every step yourself and verify your final result; do not assume it is right. This is the complete recipe; there is no file to open.";
		return `${header}\n\n${body}`;
	};

	pi.on("session_start", async (_event, ctx) => {
		lastRecalledSlug = null;
		shownSlugs.clear();
		showCounts.clear();
		lastShowTurn.clear();
		turn = 0;
		shortened(ctx);
	});

	pi.on("session_compact", async (_event, ctx) => {
		if (shortened(ctx)) shownSlugs.clear();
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
		shownSlugs.clear();
		const prompt = String(event.prompt ?? "").trim();
		if (prompt.length < conf.minLength) return;
		if (!listRecipeSlugs().length) return;

		const match = await searchRecipe(prompt, ctx);
		if (!match || !canShowSlug(match.slug)) return;

		recordShow(match.slug);

		return {
			message: {
				customType: "recall-recipes",
				display: true,
				content: formatRecallContent(match),
				details: { slug: match.slug, score: match.score, status: match.status },
			},
		};
	});

	pi.on("turn_end", async (event: any, ctx) => {
		turn += 1;
		if (!conf.midRun || !event.toolResults?.length) return;
		if (shortened(ctx)) shownSlugs.clear();
		const slugs = listRecipeSlugs();
		if (!slugs.length || slugs.every((s) => !canShowSlug(s))) return;

		const parts = Array.isArray(event.message?.content) ? event.message.content : [];
		const txt = parts
			.filter((p: any) => p?.type === "text" && typeof p.text === "string")
			.map((p: any) => p.text)
			.join(" ")
			.trim();
		const thk = parts
			.filter((p: any) => p?.type === "thinking" && typeof p.thinking === "string")
			.map((p: any) => p.thinking)
			.join(" ")
			.trim();
		const res = (event.toolResults || [])
			.filter((tr: any) => !tr?.isError)
			.map((tr: any) =>
				(tr.content || [])
					.filter((c: any) => c?.type === "text" && typeof c.text === "string")
					.map((c: any) => c.text)
					.join(" ")
					.trim()
					.slice(0, 300),
			)
			.filter(Boolean)
			.join(" ")
			.trim();
		const q = [txt.slice(0, 200), thk.slice(0, 200), res.slice(0, 300)].filter(Boolean).join(" ").trim().slice(0, 600);
		if (q.length < conf.minLength) return;

		const match = await searchRecipe(q, ctx);
		if (!match || !canShowSlug(match.slug)) return;

		recordShow(match.slug);
		pi.sendMessage(
			{
				customType: "recall-recipes",
				display: true,
				content: formatRecallContent(match),
				details: { slug: match.slug, score: match.score, status: match.status, midRun: true },
			},
			{ deliverAs: "steer" },
		);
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
