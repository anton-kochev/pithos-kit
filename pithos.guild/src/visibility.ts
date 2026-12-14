import { stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import type { GuildProfile, GuildRole } from "./agents";
import { isTokenCount, isPositiveTokenCount, type GuildContextUsage } from "./context-usage.ts";

export type GuildRunPhase = "queued" | "running" | "waiting" | "stopping";

interface ActiveGuildRunState {
	id: string;
	startedAt: number;
	turns?: number;
	task?: string;
	taskSummary?: string;
}

export interface CanonicalActiveGuildRun extends ActiveGuildRunState {
	role: GuildRole;
	profile: GuildProfile;
	phase: GuildRunPhase;
	member?: string;
}

export interface LegacyActiveGuildRun extends ActiveGuildRunState {
	member: string;
	role?: GuildRole;
	profile?: never;
	phase?: GuildRunPhase;
}

export type ActiveGuildRun = CanonicalActiveGuildRun | LegacyActiveGuildRun;

interface TrackedGuildRun extends ActiveGuildRunState {
	identity: string;
	label: number;
	phase: GuildRunPhase;
	contextUsage?: GuildContextUsage;
}

const compactTokens = new Intl.NumberFormat("en-US", { notation: "compact" });

function contextSuffix(usage?: GuildContextUsage): string {
	if (!usage || !isTokenCount(usage.tokens)) return "";
	const { tokens, contextWindow } = usage;
	const value = isPositiveTokenCount(contextWindow)
		? `${Math.round((tokens / contextWindow) * 100)}%`
		: compactTokens.format(tokens).replace("K", "k");
	return ` • Ctx: ${value}`;
}

export function taskPreview(task: string | undefined): string | undefined {
	if (!task) return undefined;
	const safe = stripTerminalSequences(task)
		.replace(/[\r\n\t]/g, " ")
		.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "")
		.replace(/\s+/g, " ").trim();
	return safe ? stripTerminalSequences(truncateToWidth(safe, 80, "…")) : undefined;
}

function elapsedTime(startedAt: number, now: number): string {
	let remainingSeconds = Math.max(0, Math.floor((now - startedAt) / 1000));
	const hours = Math.floor(remainingSeconds / 3600);
	remainingSeconds %= 3600;
	const minutes = Math.floor(remainingSeconds / 60);
	const seconds = remainingSeconds % 60;
	const parts: string[] = [];
	if (hours > 0) parts.push(`${hours}h`);
	if (minutes > 0) parts.push(`${minutes}m`);
	if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
	return parts.join(" ");
}

export class GuildRunTracker {
	private sequence = 0;
	private readonly runs = new Map<string, TrackedGuildRun>();

	get size(): number {
		return this.runs.size;
	}

	start(run: ActiveGuildRun): void {
		if (this.runs.has(run.id)) return;
		const identity = run.profile ? `${run.role}/${run.profile}` : run.member;
		this.runs.set(run.id, {
			id: run.id,
			identity,
			label: ++this.sequence,
			phase: run.phase ?? "running",
			startedAt: run.startedAt,
			turns: run.turns,
		});
	}

	update(id: string, patch: { phase?: GuildRunPhase; turns?: number; contextUsage?: GuildContextUsage }): void {
		const current = this.runs.get(id);
		if (!current) return;
		this.runs.set(id, {
			...current,
			phase: patch.phase ?? current.phase,
			turns: patch.turns ?? current.turns,
			// Explicit undefined means the child’s usage is no longer known.
			contextUsage: Object.hasOwn(patch, "contextUsage") ? patch.contextUsage : current.contextUsage,
		});
	}

	finish(id: string): void {
		this.runs.delete(id);
	}

	clear(): void {
		this.runs.clear();
	}

	formatLines(now = Date.now()): string[] {
		if (this.runs.size === 0) return [];
		const runs = [...this.runs.values()];
		const count = (phase: GuildRunPhase) => runs.filter(run => run.phase === phase).length;
		const queued = count("queued");
		// Zero counts are noise; occupancy always shows.
		const counts = ([[queued, "queued"], [count("waiting"), "waiting"], [count("stopping"), "stopping"]] as const)
			.filter(([value]) => value > 0).map(([value, label]) => ` · ${value} ${label}`).join("");
		const lines = [`Guild · ${runs.length - queued} occupied${counts}`];
		for (const run of this.runs.values()) {
			const turns = ` • ${run.turns ?? 0} turn${run.turns === 1 ? "" : "s"}`;
			lines.push(`• ${taskPreview(run.identity) ?? "Guild"} • ${run.phase} #${run.label} • ${elapsedTime(run.startedAt, now)}${turns}${contextSuffix(run.contextUsage)}`);
		}
		return lines;
	}
}
