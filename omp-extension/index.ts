// cache-meter: prompt-cache meter above omp's composer, the /cache panel and settings, and the per-pane
// state file the Tern plugin of the same name reads.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { nativeRendering, signal } from "@oh-my-pi/pi-tui";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import type { CompactionEntry, ExtensionAPI, ExtensionContext, ExtensionUI, Model, SessionEntry, Theme } from "./host";
import { type Env, type HostProfile, modelKey, type Retention, renderMeter, renderNoUsage, renderPanel, requestedTier, snapshot, Tracker, type WarmingMode } from "./meter";
import { toAnsi, toTsp, type View } from "./view";
import { DEFAULTS, loadSettings, METER_SHOW, type MeterSettings, saveSettings, TERN_PUBLISH } from "./settings";
import { PANE_FILE, paneState, TERN_PANE, writePaneState } from "./tern";
import { findTranscript, TranscriptReader } from "./subagent";

const SETTINGS_FILE = path.join(process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".omp", "agent"), "cache-meter.json");

/** omp warms caches and writes a cold compaction's history to the cache again; `keepRecentTokens` comes from its settings. */
const OMP_HOST: Omit<HostProfile, "keepRecentTokens"> = {
	warmer: true,
	summaryBilledAs: "write",
	coldAdvice: "payback",
	detailsHint: "/cache for details",
	freshCommand: "/new",
	cachingOffHint: "providers.cacheRetention: none",
	priceNote: undefined,
	panelFooter: ["/cache closes", "/cache settings", "/compact", "/new"],
	// omp's native Anthropic compaction wrote 1.2k–3.2k-token summaries in real sessions; thinking tokens come on top.
	summaryTokens: 3000,
	extraAfterTokens: 0,
};

/** What the tracker keeps of a compaction: its sizes, the summary length and the summary request's prompt tokens. */
function compaction(c: CompactionEntry, at: number): NonNullable<Tracker["compacted"]> {
	const native: unknown = typeof c.preserveData === "object" && c.preserveData !== null ? Reflect.get(c.preserveData, "anthropicCompaction") : undefined;
	const used: unknown = typeof native === "object" && native !== null ? Reflect.get(native, "usedTokens") : undefined;
	return {
		at,
		tokensBefore: c.tokensBefore,
		tokensAfter: c.tokensAfter,
		summaryTokens: Math.round((c.summary?.length ?? 0) / 4),
		usedTokens: typeof used === "number" ? used : undefined,
	};
}

/** Records a session's requests and compactions; `modelOf` names the model each request is priced by. */
function replay(t: Tracker, entries: Iterable<SessionEntry>, modelOf: (provider: string | undefined, id: string | undefined) => Model | undefined): void {
	for (const e of entries) {
		const at = Date.parse(e.timestamp);
		if (e.type === "message" && e.message.role === "assistant" && e.message.usage)
			t.record("turn", e.message.usage, at, modelOf(e.message.provider, e.message.model), modelKey(e.message.provider, e.message.model));
		else if (e.type === "model_usage" && e.purpose.startsWith("cache-warm") && (e.usage.cacheRead > 0 || e.usage.cacheWrite > 0))
			t.record("warm", e.usage, at, modelOf(e.provider, e.model), modelKey(e.provider, e.model));
		else if (e.type === "compaction") t.compacted = compaction(e, at);
	}
}

/** The subagent the TUI shows instead of this session, metered from its transcript as omp appends to it. */
interface Focus {
	name: string;
	sessionId: string;
	dir: string | null;
	reader: TranscriptReader | undefined;
	tracker: Tracker;
	/** The model that served its latest request, from omp's catalog; undefined when the catalog lacks it. */
	model: Model | undefined;
	models: ExtensionContext["modelRegistry"];
	/** Mid-run: its latest message is a tool call or what it was sent, not a finished reply. */
	running: boolean;
}

/** toTsp's `{k, p, c, key}` tree as pi-tui nodes, which omp 19.1+ hands to a native host (Tern) as they are. */
interface Tsp {
	k: string;
	p?: object;
	c?: Tsp[];
	key?: string;
}
const toNode = ({ k, p, c, key }: Tsp): unknown => jsx(k, c ? { ...p, children: c.map(toNode) } : { ...p }, key);

export default function cacheMeter(pi: ExtensionAPI): void {
	const tracker = new Tracker();
	let settings = loadSettings(SETTINGS_FILE);
	let model: Model | undefined;
	let agentRunning = false;
	let ui: ExtensionUI | undefined;
	// Bumped on every refresh; the widgets read it, so their nodes are rebuilt and the countdown moves.
	const tick = signal(0);
	let meterShown = false;
	let panelOpen = false;
	let published = "";
	let timer: unknown;
	let cwd = process.cwd();
	// Set while the TUI shows a subagent (Agent Hub, HUD): its own instance of this extension has no UI, so this one
	// draws its meter. Tern's state file and /cache keep describing this session.
	let focus: Focus | undefined;

	// omp 19.1+ widget: Tern draws the native nodes; a terminal paints toAnsi's lines, since its table painter
	// takes text cells only, not toTsp's meter cells.
	const widget = (view: () => View, role: string) => (_host: unknown, theme: Theme) => () => {
		tick();
		return nativeRendering() ? toNode(toTsp(view(), role) as Tsp) : jsx("canvas", { paint: (width: number) => toAnsi(view(), theme, width) });
	};

	const env = (): Env => {
		const retention = lookup("providers.cacheRetention")?.get(pi.pi.settings);
		const mode = lookup("providers.cacheWarming")?.get(pi.pi.settings);
		const keep = lookup("compaction.keepRecentTokens")?.get(pi.pi.settings);
		return {
			now: Date.now(),
			settings,
			model,
			retention: retention === "short" || retention === "long" || retention === "none" ? (retention satisfies Retention) : "auto",
			warmingMode: mode === "off" || mode === "streaming" ? (mode satisfies WarmingMode) : "idle",
			agentRunning,
			host: { ...OMP_HOST, keepRecentTokens: typeof keep === "number" && keep > 0 ? keep : 20_000 },
		};
	};

	// What the meter shows: the focused subagent, else this session. omp caps a subagent's warming at streaming, so
	// nothing refreshes an idle subagent's cache.
	const shown = (): { t: Tracker; e: Env } => {
		const e = env();
		if (!focus) return { t: tracker, e };
		return { t: focus.tracker, e: { ...e, model: focus.model, warmingMode: e.warmingMode === "off" ? "off" : "streaming", agentRunning: focus.running, agent: focus.name } };
	};

	// Reads what the focused subagent appended since the last tick, once omp has written its transcript.
	const pull = (f: Focus): void => {
		if (!f.reader && f.dir) {
			const file = findTranscript(f.dir, f.name, f.sessionId, false);
			if (file) f.reader = new TranscriptReader(file);
		}
		if (!f.reader) return;
		const { entries, restarted } = f.reader.read();
		if (restarted) {
			f.tracker.reset();
			f.running = false;
		}
		replay(f.tracker, entries, (provider, id) => {
			// Another model's prices and lifetime never stand in: an unknown model leaves the request unpriced.
			f.model = provider && id ? f.models.find(provider, id) : undefined;
			return f.model;
		});
		for (const e of entries) if (e.type === "message") f.running = e.message.role !== "assistant" || e.message.stopReason === "toolUse";
	};

	// Seeds history from the session so a resumed session shows its real countdown.
	const rebuild = (ctx: ExtensionContext): void => {
		tracker.reset();
		model = ctx.model;
		cwd = ctx.cwd;
		replay(tracker, ctx.sessionManager.getBranch(), () => model);
		published = "";
	};

	// Only the interactive session owns the pane's file: subagent and print-mode sessions have no UI and
	// would otherwise overwrite or delete it.
	const publish = (): void => {
		if (!PANE_FILE || !ui || settings.tern.publish === "off") return;
		const s = snapshot(tracker, env());
		if (!s) return;
		const meta = { host: "omp" as const, label: path.basename(cwd), model: model ? `${model.provider}/${model.id}` : undefined, warnLeadSeconds: settings.meter.warnLeadSeconds };
		const body = paneState(s, tracker, meta);
		if (body === published) return;
		published = body;
		writePaneState(body);
	};

	// The meter widget exists only while it has something to show, so a hidden meter leaves no blank row.
	const syncMeter = (): void => {
		if (!ui) return;
		const { t, e } = shown();
		const s = snapshot(t, e);
		const show = settings.meter.show;
		// A focused subagent without requests yet still gets its row, so the main session's numbers never stand in.
		const want = (s !== undefined || focus !== undefined) && show !== "off" && !(show === "near-expiry" && (s === undefined || s.stage === "warm" || s.stage === "compacted"));
		if (want && !meterShown) {
			const view = (): View => {
				const { t, e } = shown();
				const now = snapshot(t, e);
				return now ? renderMeter(now, e) : e.agent ? renderNoUsage(e.agent) : { tone: "muted", blocks: [] };
			};
			ui.setWidget("cache-meter", widget(view, "omp.widget.cache-meter"), { placement: "aboveEditor" });
		} else if (!want && meterShown) {
			ui.setWidget("cache-meter", undefined);
		}
		meterShown = want;
	};

	const showPanel = (): void => {
		const view = () => renderPanel(tracker, snapshot(tracker, env()), env());
		ui?.setWidget("cache-panel", panelOpen ? widget(view, "omp.widget.cache-panel") : undefined, { placement: "aboveEditor" });
	};

	const refresh = (): void => {
		if (focus) pull(focus);
		syncMeter();
		tick.set(tick.peek() + 1);
		publish();
	};

	pi.on("session_start", (_e, ctx) => {
		ui = ctx.hasUI ? ctx.ui : undefined;
		rebuild(ctx);
		if (timer === undefined) timer = ctx.setInterval(refresh, 1000);
		refresh();
	});
	for (const event of ["session_switch", "session_branch", "session_tree"] as const) {
		pi.on(event, (_e, ctx) => {
			rebuild(ctx);
			refresh();
		});
	}
	pi.on("agent_start", () => {
		agentRunning = true;
	});
	pi.on("agent_end", () => {
		agentRunning = false;
		refresh();
	});

	pi.on("message_end", (e, ctx) => {
		if (e.message.role !== "assistant" || !e.message.usage) return;
		model = ctx.model ?? model;
		if (tracker.record("turn", e.message.usage, Date.now(), model, modelKey(e.message.provider, e.message.model))) refresh();
	});

	pi.on("before_provider_request", e => {
		tracker.requestedTier = requestedTier(e.payload) ?? tracker.requestedTier;
		return undefined; // observe only; the payload goes out unchanged
	});

	pi.on("cache_warming_decision", e => {
		tracker.decision = { at: Date.now(), action: e.action, warmCost: e.warmCost, missCost: e.missCost };
		refresh();
		return undefined; // observe only; omp's own decision stands
	});
	pi.on("cache_warming_end", e => {
		if (e.usage) tracker.record("warm", e.usage, Date.now(), model, modelKey(e.provider, e.model));
		if (e.warmingStopReason) tracker.stopped = { at: Date.now(), reason: e.warmingStopReason };
		refresh();
	});
	pi.on("cache_warming_result", (e, ctx) => {
		const now = Date.now();
		model = ctx.model ?? model;
		if (e.usage && (e.outcome === "hit" || e.usage.cacheWrite > 0)) {
			const c = model?.cost;
			const total = c
				? (e.usage.input * c.input + e.usage.output * c.output + e.usage.cacheRead * c.cacheRead + e.usage.cacheWrite * c.cacheWrite) / 1e6
				: 0;
			tracker.record("warm", { ...e.usage, cost: { total } }, now, model, modelKey(model?.provider, model?.id));
		}
		if (e.stopReason || e.outcome !== "hit") {
			tracker.stopped = { at: now, reason: e.stopReason ?? (e.outcome === "miss" ? "refresh missed the cache" : "refresh failed") };
		}
		refresh();
	});

	// /compact replaces the conversation, so the cached prefix stops mattering: the meter switches to the
	// compacted state until the next turn writes the new prefix.
	pi.on("session_compact", e => {
		const c = e.compactionEntry;
		tracker.compacted = compaction(c, Date.parse(c.timestamp) || Date.now());
		refresh();
	});

	pi.on("session_shutdown", () => {
		if (PANE_FILE && ui) fs.rmSync(PANE_FILE, { force: true });
	});

	// omp tells only the main session which agent the TUI shows; undefined is the main session again.
	pi.on("agent_view_changed", (e, ctx) => {
		if (!ui) return;
		focus = undefined;
		if (e.agentId) {
			const dir = ctx.sessionManager.getArtifactsDir();
			const file = dir ? findTranscript(dir, e.agentId, e.sessionId) : undefined;
			focus = { name: e.agentId, sessionId: e.sessionId, dir, reader: file ? new TranscriptReader(file) : undefined, tracker: new Tracker(), model: undefined, models: ctx.modelRegistry, running: false };
		}
		refresh();
	});

	const editSettings = async (ctx: ExtensionContext): Promise<void> => {
		for (;;) {
			const s = settings;
			const omp = (id: string) => `${id}: ${String(lookup(id)?.get(pi.pi.settings) ?? "?")} (change in /settings)`;
			const entries: [string, () => Promise<MeterSettings | undefined>][] = [
				[`Show meter: ${s.meter.show}`, async () => {
					const v = await ctx.ui.select("Show meter", [...METER_SHOW]);
					return v ? { ...s, meter: { ...s.meter, show: v as MeterSettings["meter"]["show"] } } : undefined;
				}],
				[`Warn before expiry: ${s.meter.warnLeadSeconds} s`, async () => {
					const n = Number(await ctx.ui.input("Warn this many seconds before expiry", String(s.meter.warnLeadSeconds)));
					return Number.isFinite(n) && n >= 0 ? { ...s, meter: { ...s.meter, warnLeadSeconds: n } } : undefined;
				}],
				[`Recommend /compact when it pays back within: ${s.advice.paybackTurns} turns (0 = never)`, async () => {
					const n = Number(await ctx.ui.input("On a cold cache, recommend /compact when it pays back within this many turns (0 = never)", String(s.advice.paybackTurns)));
					return Number.isFinite(n) && n >= 0 ? { ...s, advice: { paybackTurns: Math.round(n) } } : undefined;
				}],
				[`Publish state for Tern: ${s.tern.publish}${TERN_PANE ? ` (TERN_PANE=${TERN_PANE})` : " (not in a Tern pane)"}`, async () => {
					const v = await ctx.ui.select("Publish state for Tern", [...TERN_PUBLISH]);
					return v ? { ...s, tern: { publish: v as MeterSettings["tern"]["publish"] } } : undefined;
				}],
				[omp("providers.cacheRetention"), async () => undefined],
				[omp("providers.cacheWarming"), async () => undefined],
				[omp("display.cacheMissMarker"), async () => undefined],
				["Reset to defaults", async () => DEFAULTS],
				["Done", async () => undefined],
			];
			const choice = await ctx.ui.select(`Cache · settings (${SETTINGS_FILE.replace(os.homedir(), "~")})`, entries.map(([label]) => label));
			if (!choice || choice === "Done") return;
			if (choice.startsWith("providers.") || choice.startsWith("display.")) {
				ctx.ui.notify("That is an omp setting: change it in /settings.", "info");
				continue;
			}
			const next = await entries.find(([label]) => label === choice)?.[1]();
			if (!next) continue;
			settings = next;
			saveSettings(SETTINGS_FILE, settings);
			if (settings.tern.publish === "off" && PANE_FILE) fs.rmSync(PANE_FILE, { force: true });
			published = "";
			refresh();
		}
	};

	pi.registerCommand("cache", {
		description: "Cache: toggle the history panel; `/cache settings` changes the meter.",
		getArgumentCompletions: prefix =>
			"settings".startsWith(prefix.trim()) ? [{ label: "settings", value: "settings", description: "Meter, advice and Tern settings" }] : null,
		handler: async (args, ctx) => {
			ui = ctx.hasUI ? ctx.ui : ui;
			if (args.trim() === "settings") {
				await editSettings(ctx);
				return;
			}
			panelOpen = !panelOpen;
			showPanel();
		},
	});
}
