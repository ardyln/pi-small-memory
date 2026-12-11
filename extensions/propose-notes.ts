/**
 * pi extension: lets the model propose new notes or updates in a separate inbox folder
 * without ever granting write access to the user's real notes folder.
 *
 * Settings: propose-notes.json in pi's agent folder. Off until that file says so, e.g.
 *   { "enabled": true, "inboxDir": "~/.pi/agent/proposed-notes", "notesDir": "~/.claude/projects/-home-ardy/memory", "rejectToolErrors": true }
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const DEFAULTS = {
	enabled: false,
	inboxDir: "",
	notesDir: "",
	maxBodyChars: 4000,
	maxPending: 50,
	rejectToolErrors: true,
};

type ProposalKind = "new" | "update";
type NoteType = "project" | "reference" | "feedback" | "user";

interface Proposal {
	id: string;
	file: string;
	path: string;
	topic: string;
	kind: ProposalKind;
	note_type: NoteType;
	summary: string;
	reason: string;
	proposed_at: string;
	session: string;
	body: string;
}

const home = (p: string) => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p);

function real(p: string): string {
	if (existsSync(p)) return realpathSync(p);
	const up = dirname(p);
	return up === p ? p : join(real(up), basename(p));
}

function inside(target: string, root: string): boolean {
	return target === root || target.startsWith(root + sep);
}

function slugify(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.replace(/--+/g, "-")
		.slice(0, 64);
}

function validSlug(slug: string): boolean {
	return Boolean(slug) && !slug.includes("/") && !slug.includes("\\") && slug !== "." && slug !== "..";
}

function looksLikeSecret(text: string): boolean {
	return (
		/\b(ghp_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|sk-[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,})\b/.test(
			text,
		) ||
		/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text) ||
		/\bBearer\s+[A-Za-z0-9._~+/-]{20,}/i.test(text)
	);
}

/** Reject proposals that record a tool error, refused call, or test-harness limit as a durable fact. */
export function looksLikeToolError(text: string): boolean {
	return (
		/not allowed in this test/i.test(text) ||
		/error calling tool/i.test(text) ||
		/no such device in this home/i.test(text) ||
		/no entities matched the name/i.test(text) ||
		/not a valid option,\s*did you mean/i.test(text) ||
		/test\s+harness\s+(blocks?|refus|reject|prevent)/i.test(text) ||
		/\b(action|command|call|tool|removal)\s+(was\s+)?(refused|rejected|blocked|failed)\b/i.test(text) ||
		/\b(HassList\w+|call_action|tool_search|shopping_list\.\w+|todo\.\w+)\b[^\n]{0,120}\b(return|fail|error|block|refus|reject)/i.test(text)
	);
}

function parseScalar(value: string): string {
	const trimmed = value.trim();
	if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
		try {
			const parsed = JSON.parse(trimmed);
			if (typeof parsed === "string") return parsed;
		} catch {
			// fall through
		}
	}
	return trimmed;
}

function parseProposal(raw: string, file: string, filePath: string): Proposal {
	const text = raw.replace(/\r\n/g, "\n");
	const m = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
	const meta: Record<string, string> = {};
	let body = text.trim();
	if (m) {
		for (const line of m[1].split("\n")) {
			const idx = line.indexOf(":");
			if (idx > 0) meta[line.slice(0, idx).trim()] = parseScalar(line.slice(idx + 1));
		}
		body = m[2].trim();
	}
	const fallbackId = file.replace(/\.md$/, "");
	const noteType = meta.note_type;
	return {
		id: meta.id || fallbackId,
		file,
		path: filePath,
		topic: meta.topic || fallbackId.replace(/^\d{4}-\d{2}-\d{2}-\d{6}-/, ""),
		kind: meta.kind === "update" ? "update" : "new",
		note_type: noteType === "reference" || noteType === "feedback" || noteType === "user" ? noteType : "project",
		summary: meta.summary || "",
		reason: meta.reason || "",
		proposed_at: meta.proposed_at || "",
		session: meta.session || "",
		body,
	};
}

function formatProposal(p: Omit<Proposal, "file" | "path">): string {
	return [
		"---",
		`id: ${JSON.stringify(p.id)}`,
		`topic: ${JSON.stringify(p.topic)}`,
		`kind: ${JSON.stringify(p.kind)}`,
		`note_type: ${JSON.stringify(p.note_type)}`,
		`summary: ${JSON.stringify(p.summary)}`,
		`reason: ${JSON.stringify(p.reason)}`,
		`proposed_at: ${JSON.stringify(p.proposed_at)}`,
		`session: ${JSON.stringify(p.session)}`,
		`status: "pending"`,
		"---",
		"",
		p.body.trim(),
		"",
	].join("\n");
}

function atomicWrite(targetPath: string, content: string): void {
	const dir = dirname(targetPath);
	mkdirSync(dir, { recursive: true });
	const tmp = join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, targetPath);
}

const PROPOSE_PARAMS = Type.Object(
	{
		topic: Type.String({
			description: "Short kebab-case topic slug for the note file, e.g. 'bedroom-temp-sensor'.",
		}),
		kind: StringEnum(["new", "update"] as const, {
			description: "Use 'new' for a new topic note, or 'update' to add to an existing topic.",
		}),
		summary: Type.String({
			description: "One-line summary of the note or change (max 200 characters).",
		}),
		content: Type.String({
			description: "Concise Markdown body of the proposed note or update.",
		}),
		reason: Type.String({
			description: "Why this fact, preference, or correction is worth saving.",
		}),
		note_type: Type.Optional(
			StringEnum(["project", "reference", "feedback", "user"] as const, {
				description: "Note category (default 'project').",
			}),
		),
	},
	{ additionalProperties: false },
);

export default function (pi: ExtensionAPI) {
	const dir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	let conf = DEFAULTS;
	try {
		conf = { ...DEFAULTS, ...JSON.parse(readFileSync(join(dir, "propose-notes.json"), "utf8")) };
	} catch {
		return; // no settings file
	}
	if (!conf.enabled) return;

	const inboxDir = conf.inboxDir ? resolve(dir, home(conf.inboxDir)) : join(dir, "proposed-notes");
	const notesDir = conf.notesDir ? resolve(dir, home(conf.notesDir)) : "";
	mkdirSync(inboxDir, { recursive: true });

	const listProposals = (): Proposal[] => {
		try {
			return readdirSync(inboxDir)
				.filter((f) => f.endsWith(".md") && !f.startsWith("."))
				.sort()
				.map((f) => {
					const full = join(inboxDir, f);
					return parseProposal(readFileSync(full, "utf8"), f, full);
				});
		} catch {
			return [];
		}
	};

	const findProposal = (query: string): { match: Proposal | null; matches: Proposal[] } => {
		const q = query.trim();
		if (!q) return { match: null, matches: [] };
		const all = listProposals();
		const exact = all.find((p) => p.id === q || p.file === q || p.file === `${q}.md`);
		if (exact) return { match: exact, matches: [exact] };
		const matches = all.filter(
			(p) => p.id.startsWith(q) || p.topic === q || p.id.includes(q) || p.topic.includes(q),
		);
		return { match: matches.length === 1 ? matches[0] : null, matches };
	};

	const errorResult = (error: string) => ({
		content: [{ type: "text" as const, text: JSON.stringify({ success: false, error }) }],
		details: { success: false, error },
	});

	pi.registerTool({
		name: "propose_note",
		label: "Propose Note",
		description:
			"Propose a new Markdown note or an update to an existing note in the user's review inbox. Never modifies the notes folder directly.",
		promptSnippet: "Propose a note or update for the user to review",
		promptGuidelines: [
			"Use propose_note when you learn a durable fact, preference, device quirk, or correction worth keeping in the user's notes.",
			"Never try to write or edit the notes folder directly; propose_note puts suggestions in a separate inbox for the user to approve.",
			"Never include passwords, API keys, tokens, or private credentials in a proposal.",
			"Never save a tool error, refused call, test-harness limit, or failed command as a fact about the home or its devices.",
		],
		parameters: PROPOSE_PARAMS,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const slug = slugify(String(params.topic ?? ""));
			const kind: ProposalKind = params.kind === "update" ? "update" : "new";
			const summary = String(params.summary ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
			const body = String(params.content ?? "").trim();
			const reason = String(params.reason ?? "").replace(/\s+/g, " ").trim();
			const nt = params.note_type;
			const noteType: NoteType =
				nt === "reference" || nt === "feedback" || nt === "user" ? nt : "project";

			if (!slug || !validSlug(slug)) return errorResult("A valid kebab-case topic is required.");
			if (!summary) return errorResult("summary is required.");
			if (!body) return errorResult("content is required.");
			if (!reason) return errorResult("reason is required.");
			if (body.length > conf.maxBodyChars) {
				return errorResult(`content is too long (${body.length} chars; max ${conf.maxBodyChars}).`);
			}
			if (looksLikeSecret(`${summary}\n${reason}\n${body}`)) {
				return errorResult("Refused: proposed note appears to contain a secret, token, or private key.");
			}
			if (conf.rejectToolErrors && looksLikeToolError(`${summary}\n${reason}\n${body}`)) {
				return errorResult(
					"Refused: proposed note describes a tool error, refused call, or test-harness limit rather than a verified fact. Only propose durable facts confirmed directly or by the user.",
				);
			}
			if (listProposals().length >= conf.maxPending) {
				return errorResult("The proposal inbox is full; wait for the user to review pending proposals.");
			}

			const now = new Date();
			const stamp = now.toISOString().replace(/T/, "-").replace(/:/g, "").slice(0, 17);
			const baseId = `${stamp}-${slug}`;
			let id = baseId;
			let suffix = 2;
			while (existsSync(join(inboxDir, `${id}.md`))) {
				id = `${baseId}-${suffix++}`;
			}

			const targetPath = join(inboxDir, `${id}.md`);
			const formatted = formatProposal({
				id,
				topic: slug,
				kind,
				note_type: noteType,
				summary,
				reason,
				proposed_at: now.toISOString(),
				session: ctx.sessionManager.getSessionId(),
				body,
			});
			atomicWrite(targetPath, formatted);

			const msg = `Proposal saved to inbox (${id}). The user will review it; the notes folder was not changed.`;
			return {
				content: [{ type: "text", text: JSON.stringify({ success: true, id, topic: slug, kind, message: msg }) }],
				details: { success: true, id, topic: slug, kind, path: targetPath },
			};
		},
	});

	pi.registerCommand("proposals", {
		description: "List pending note proposals in the inbox",
		handler: async (_args, ctx) => {
			const items = listProposals();
			if (!items.length) {
				ctx.ui.notify("No proposed notes in inbox.", "info");
				return;
			}
			ctx.ui.notify(items.map((p) => `${p.id} [${p.kind}] ${p.topic} — ${p.summary}`).join("\n"), "info");
		},
	});

	pi.registerCommand("proposal-show", {
		description: "Show a pending note proposal (/proposal-show <id>)",
		handler: async (args, ctx) => {
			const { match, matches } = findProposal(args);
			if (!match) {
				ctx.ui.notify(
					matches.length > 1
						? `Multiple proposals match: ${matches.map((m) => m.id).join(", ")}`
						: "Proposal not found. Run /proposals to list pending items.",
					"warning",
				);
				return;
			}
			ctx.ui.notify(
				`${match.id} [${match.kind}, ${match.note_type}] ${match.topic}\nSummary: ${match.summary}\nReason: ${match.reason}\n\n${match.body}`,
				"info",
			);
		},
	});

	pi.registerCommand("proposal-accept", {
		description: "Accept a pending note proposal into the notes folder (/proposal-accept <id>)",
		handler: async (args, ctx) => {
			const { match, matches } = findProposal(args);
			if (!match) {
				ctx.ui.notify(
					matches.length > 1
						? `Multiple proposals match: ${matches.map((m) => m.id).join(", ")}`
						: "Proposal not found. Run /proposals to list pending items.",
					"warning",
				);
				return;
			}
			if (!notesDir || !existsSync(notesDir)) {
				ctx.ui.notify(`No notes folder configured; review ${match.path} manually.`, "warning");
				return;
			}
			const topic = slugify(match.topic);
			if (!validSlug(topic)) {
				ctx.ui.notify(`Invalid topic slug '${match.topic}'.`, "error");
				return;
			}
			const realNotesRoot = real(notesDir);
			const dest = join(notesDir, `${topic}.md`);
			if (!inside(real(dest), realNotesRoot)) {
				ctx.ui.notify(`Refused: destination '${dest}' is outside the notes folder.`, "error");
				return;
			}

			const newNoteText = () =>
				[
					"---",
					`name: ${topic}`,
					`description: ${JSON.stringify(match.summary)}`,
					"metadata:",
					"  node_type: memory",
					`  type: ${match.note_type}`,
					"---",
					"",
					match.body,
					"",
				].join("\n");

			if (match.kind === "new") {
				if (existsSync(dest)) {
					ctx.ui.notify(`Note '${topic}.md' already exists; review manually or convert to an update.`, "warning");
					return;
				}
				atomicWrite(dest, newNoteText());
			} else if (existsSync(dest)) {
				const today = new Date().toISOString().slice(0, 10);
				const prev = readFileSync(dest, "utf8").replace(/\s+$/, "");
				atomicWrite(dest, `${prev}\n\n## Proposed update (${today}, accepted from pi)\n\n${match.body}\n`);
			} else {
				atomicWrite(dest, newNoteText());
			}

			unlinkSync(match.path);
			const syncHint =
				match.note_type === "project" || match.note_type === "reference"
					? " Update MEMORY.md and run notes-sync.sh if needed."
					: "";
			ctx.ui.notify(`Accepted '${match.id}' into ${dest}.${syncHint}`, "info");
		},
	});

	pi.registerCommand("proposal-reject", {
		description: "Reject and delete a pending note proposal (/proposal-reject <id>)",
		handler: async (args, ctx) => {
			const { match, matches } = findProposal(args);
			if (!match) {
				ctx.ui.notify(
					matches.length > 1
						? `Multiple proposals match: ${matches.map((m) => m.id).join(", ")}`
						: "Proposal not found. Run /proposals to list pending items.",
					"warning",
				);
				return;
			}
			unlinkSync(match.path);
			ctx.ui.notify(`Rejected and deleted '${match.id}'.`, "info");
		},
	});
}
