// The subagent omp's TUI shows instead of the main session (Agent Hub, HUD). Its own extension instance has no UI,
// so the main session's meter reads its transcript: omp writes it under the main session's artifacts folder as
// `<AgentId>.jsonl`, and a nested agent's under its parent's folder as `<Parent>/<Parent>.<Child>.jsonl`.
import * as fs from "node:fs";
import * as path from "node:path";
import type { SessionEntry, Usage } from "./host";

const HEAD_BYTES = 4096;

/** The `id` in a transcript's session header, read from its first bytes; undefined when it has none. */
function headerId(file: string): string | undefined {
	let fd: number;
	try {
		fd = fs.openSync(file, "r");
	} catch {
		return undefined;
	}
	try {
		const buf = Buffer.alloc(HEAD_BYTES);
		const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
		for (const line of buf.toString("utf8", 0, n).split("\n").slice(0, -1)) {
			const v = parse(line);
			if (v?.type === "session") return typeof v.id === "string" ? v.id : undefined;
		}
		return undefined;
	} finally {
		fs.closeSync(fd);
	}
}

function parse(line: string): Record<string, unknown> | undefined {
	try {
		const v: unknown = JSON.parse(line);
		return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The transcript under `dir` whose header names `sessionId`. omp puts `agentId`'s flat for a top-level agent and one
 * folder per ancestor when nested (`A/A.B/A.B.C.jsonl`); `search` also looks anywhere up to 4 folders down.
 */
export function findTranscript(dir: string, agentId: string, sessionId: string, search = true): string | undefined {
	const parts = agentId.split(".");
	const ancestors = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("."));
	const expected = path.join(dir, ...ancestors, `${agentId}.jsonl`);
	if (headerId(expected) === sessionId) return expected;
	if (!search) return undefined;
	const walk = (folder: string, depth: number): string | undefined => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(folder, { withFileTypes: true });
		} catch {
			return undefined;
		}
		for (const e of entries) {
			const file = path.join(folder, e.name);
			if (e.isFile() && e.name.endsWith(".jsonl") && headerId(file) === sessionId) return file;
		}
		if (depth === 0) return undefined;
		for (const e of entries) {
			const found = e.isDirectory() ? walk(path.join(folder, e.name), depth - 1) : undefined;
			if (found) return found;
		}
		return undefined;
	};
	return walk(dir, 3);
}

/** Reads a transcript as it grows: each `read` returns the complete entries appended since the last one. */
export class TranscriptReader {
	#offset = 0;
	#inode: number | undefined;

	constructor(readonly file: string) {}

	/** `restarted`: omp rewrote the file (a new file, or a shorter one), so these entries start from its beginning again. */
	read(): { entries: SessionEntry[]; restarted: boolean } {
		let fd: number;
		try {
			fd = fs.openSync(this.file, "r");
		} catch {
			return { entries: [], restarted: false };
		}
		try {
			const { size, ino } = fs.fstatSync(fd);
			// omp recovers a journal by writing a replacement and renaming it over the old one.
			const restarted = (this.#inode !== undefined && ino !== this.#inode) || size < this.#offset;
			this.#inode = ino;
			if (restarted) this.#offset = 0;
			if (size === this.#offset) return { entries: [], restarted };
			const buf = Buffer.alloc(size - this.#offset);
			const n = fs.readSync(fd, buf, 0, buf.length, this.#offset);
			// A line still being written stays for the next read; cutting at a newline byte never splits a character.
			const end = buf.lastIndexOf(0x0a, n - 1);
			if (end < 0) return { entries: [], restarted };
			this.#offset += end + 1;
			const lines = buf.toString("utf8", 0, end).split("\n");
			const entries: SessionEntry[] = [];
			for (const line of lines) {
				const e = entry(parse(line));
				if (e) entries.push(e);
			}
			return { entries, restarted };
		} finally {
			fs.closeSync(fd);
		}
	}
}

/** Usage with the counts the meter reads: omp writes them on every request, a truncated or foreign line may lack them. */
function isUsage(u: unknown): u is Usage {
	if (typeof u !== "object" || u === null) return false;
	const { input, output, cacheRead, cacheWrite, cost } = u as Partial<Usage>;
	return [input, output, cacheRead, cacheWrite, cost?.total].every(n => typeof n === "number");
}

/** The entries the meter replays, when the line has their shape: requests with usage, cache refreshes, compactions. */
function entry(v: Record<string, unknown> | undefined): SessionEntry | undefined {
	if (typeof v?.timestamp !== "string") return undefined;
	const message = v.message as { role?: unknown; usage?: unknown } | null | undefined;
	const ok =
		v.type === "message"
			? typeof message?.role === "string" && (message.usage === undefined || isUsage(message.usage))
			: v.type === "model_usage"
				? typeof v.purpose === "string" && isUsage(v.usage)
				: v.type === "compaction" && typeof v.tokensBefore === "number";
	return ok ? (v as unknown as SessionEntry) : undefined;
}
