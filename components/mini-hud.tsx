"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Maximize2Icon, MicIcon, MicOffIcon, MonitorIcon, SparklesIcon, XIcon } from "lucide-react";
import { defaultMiniHudState, type MiniHudAction, type MiniHudState } from "@/src/core";
import { useServerEvent } from "@/components/server-events";

export interface MiniHudJobSummary {
	id?: string;
	kind?: string;
	status?: string;
	input?: { title?: string };
	updatedAt?: string;
}

/** Parse either `{ jobs, turnInFlight }` (canonical `/api/jobs` shape) or a bare array. */
export function parseJobsPayload(data: unknown): MiniHudJobSummary[] | null {
	if (Array.isArray(data)) return data as MiniHudJobSummary[];
	if (data && typeof data === "object" && Array.isArray((data as { jobs?: unknown }).jobs)) {
		return (data as { jobs: MiniHudJobSummary[] }).jobs;
	}
	return null;
}

/** Find the first demo/visual job that transitioned to `done` since `seenDoneIds` was last synced. */
export function findNewlyFinishedVisualJob(
	jobs: readonly MiniHudJobSummary[],
	seenDoneIds: Set<string>,
): { jobId: string; kind: "demo" | "visual"; title: string } | null {
	for (const job of jobs) {
		if ((job.kind !== "demo" && job.kind !== "visual") || job.status !== "done" || !job.id) continue;
		if (seenDoneIds.has(job.id)) continue;
		seenDoneIds.add(job.id);
		const title =
			job.input?.title?.trim() ||
			(job.kind === "demo" ? "Interactive demo ready" : "Verified visual ready");
		return {
			jobId: job.id,
			kind: job.kind === "visual" ? "visual" : "demo",
			title,
		};
	}
	return null;
}

const MODE_LABELS: Record<MiniHudState["mode"], string> = {
	"wake-word": "Wake-Word",
	"push-to-talk": "Push-to-Talk",
	open: "Open",
};

function phasePresentation(state: MiniHudState): { label: string; dotClass: string; pillClass: string } {
	if (state.muted) {
		return {
			label: "Muted · $0/m",
			dotClass: "bg-muted-foreground/60",
			pillClass: "border-border bg-muted/50 text-muted-foreground",
		};
	}
	if (state.phase === "speaking") {
		return {
			label: "Speaking",
			dotClass: "bg-success animate-pulse",
			pillClass: "border-success/40 bg-success/15 text-success",
		};
	}
	if (state.phase === "awake") {
		return {
			label: "Awake",
			dotClass: "bg-warning animate-pulse",
			pillClass: "border-warning/40 bg-warning/15 text-warning",
		};
	}
	if (state.phase === "reconnecting") {
		return {
			label: "Reconnecting",
			dotClass: "bg-warning",
			pillClass: "border-warning/40 bg-warning/15 text-warning",
		};
	}
	if (state.phase === "off") {
		return {
			label: "Off · $0/m",
			dotClass: "bg-muted-foreground/50",
			pillClass: "border-border bg-muted/40 text-muted-foreground",
		};
	}
	return {
		label: "Standby · $0/m",
		dotClass: "bg-success",
		pillClass: "border-success/35 bg-success/15 text-success",
	};
}

export function MiniHudView() {
	const [hud, setHud] = useState<MiniHudState>(() => defaultMiniHudState());
	const [pttHeld, setPttHeld] = useState(false);
	const seenDoneJobIdsRef = useRef<Set<string>>(new Set());

	useEffect(() => {
		const bridge = window.lh?.miniHud;
		if (!bridge) return;
		let active = true;
		void bridge.getState().then((res) => {
			if (active && res?.state) setHud(res.state);
		}).catch(() => {});
		const off = bridge.onState((next) => {
			if (active && next) setHud(next);
		});
		return () => {
			active = false;
			off();
		};
	}, []);

	// Seed already-completed demo/visual job IDs when switching chats so historical
	// jobs never trigger a stale toast when unrelated jobs later change.
	useEffect(() => {
		const targetChatId = hud.chatId;
		seenDoneJobIdsRef.current = new Set();
		if (!targetChatId) return;
		let cancelled = false;
		void fetch(`/api/jobs?chatId=${encodeURIComponent(targetChatId)}`)
			.then((res) => (res.ok ? res.json() : null))
			.then((data: unknown) => {
				if (cancelled) return;
				const list = parseJobsPayload(data);
				if (!list) return;
				for (const job of list) {
					if ((job.kind === "demo" || job.kind === "visual") && job.status === "done" && job.id) {
						seenDoneJobIdsRef.current.add(job.id);
					}
				}
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [hud.chatId]);

	// Subscribe to live server SSE updates for demo-ready badges and turn updates.
	useServerEvent("plugin-message", (payload) => {
		if (payload.pluginId !== "learnharness-live-voice") return;
		const data = payload.data as {
			chatId?: string;
			jobId?: string;
			kind?: "demo" | "visual";
			title?: string;
			cue?: string;
			at?: number;
		} | undefined;
		if (!data) return;
		if (hud.chatId && data.chatId && data.chatId !== hud.chatId) return;
		if (payload.topic === "demo-ready" && data.jobId && data.title) {
			seenDoneJobIdsRef.current.add(data.jobId);
			const demoReady: NonNullable<MiniHudState["demoReady"]> = {
				jobId: data.jobId,
				kind: data.kind === "visual" ? "visual" : "demo",
				title: data.title,
				at: data.at ?? Date.now(),
			};
			setHud((prev) => ({
				...prev,
				demoReady,
			}));
			void window.lh?.miniHud?.syncState({ demoReady }).catch(() => {});
		} else if (payload.topic === "hud-cue" && typeof data.cue === "string" && data.cue.trim()) {
			setHud((prev) => ({ ...prev, latestCue: data.cue!.trim(), updatedAt: Date.now() }));
		}
	});

	useServerEvent("jobs-changed", ({ chatId }) => {
		const targetChatId = chatId ?? hud.chatId;
		if (!targetChatId || (hud.chatId && targetChatId !== hud.chatId)) return;
		void fetch(`/api/jobs?chatId=${encodeURIComponent(targetChatId)}`)
			.then((res) => (res.ok ? res.json() : null))
			.then((data: unknown) => {
				const list = parseJobsPayload(data);
				if (!list) return;
				const newlyFinished = findNewlyFinishedVisualJob(list, seenDoneJobIdsRef.current);
				if (!newlyFinished) return;
				const demoReady: NonNullable<MiniHudState["demoReady"]> = {
					jobId: newlyFinished.jobId,
					kind: newlyFinished.kind,
					title: newlyFinished.title,
					at: Date.now(),
				};
				setHud((prev) => ({
					...prev,
					demoReady,
				}));
				void window.lh?.miniHud?.syncState({ demoReady }).catch(() => {});
			})
			.catch(() => {});
	});

	const sendAction = useCallback((action: MiniHudAction) => {
		const bridge = window.lh?.miniHud;
		if (bridge) {
			void bridge.action(action).catch(() => {});
		}
	}, []);

	const toggleMute = useCallback(() => {
		const nextMuted = !hud.muted;
		setHud((prev) => ({ ...prev, muted: nextMuted }));
		sendAction({ type: "mute", muted: nextMuted });
	}, [hud.muted, sendAction]);

	const startPtt = useCallback(() => {
		setPttHeld(true);
		sendAction({ type: "ptt-start" });
	}, [sendAction]);

	const endPtt = useCallback(() => {
		if (!pttHeld) return;
		setPttHeld(false);
		sendAction({ type: "ptt-end" });
	}, [pttHeld, sendAction]);

	const phaseUi = phasePresentation(hud);
	const bodyText =
		hud.latestCue ||
		hud.activeQuestion ||
		`Say "${hud.wakePhrase}" to ask about your active screen or lesson. OS dictation stays uninterrupted in Standby.`;

	return (
		<div
			data-testid="mini-hud-root"
			className="flex h-dvh w-full flex-col justify-between overflow-hidden border border-border bg-background text-foreground select-none"
		>
			{/* Draggable title bar */}
			<header
				className="flex items-center justify-between gap-2 border-b border-border bg-card/90 px-2.5 py-1.5"
				style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
			>
				<div className="flex min-w-0 items-center gap-1.5">
					<span className={`size-2 shrink-0 rounded-full ${phaseUi.dotClass}`} aria-hidden="true" />
					<span className="truncate text-xs font-semibold tracking-tight">
						&ldquo;{hud.wakePhrase}&rdquo; · {MODE_LABELS[hud.mode]}
					</span>
				</div>

				<div
					className="flex shrink-0 items-center gap-1"
					style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
				>
					<span
						title={hud.screenActive ? `Passive screen share: ${hud.screenSourceLabel ?? "Active"}` : "Screen share off"}
						className={`inline-flex max-w-[112px] items-center gap-1 truncate rounded-full border px-1.5 py-0.5 font-mono text-[10px] ${
							hud.screenActive
								? "border-primary/40 bg-primary/15 text-primary"
								: "border-border bg-muted/40 text-muted-foreground"
						}`}
					>
						<MonitorIcon className="size-2.5 shrink-0" aria-hidden="true" />
						<span className="truncate">{hud.screenActive ? (hud.screenSourceLabel || "Screen") : "Off"}</span>
					</span>
					<button
						type="button"
						onClick={() => sendAction({ type: "expand-main" })}
						title="Focus main LearnHarness window"
						className="inline-flex items-center gap-1 rounded border border-border bg-secondary/70 px-1.5 py-0.5 text-[10px] font-medium text-foreground transition-colors hover:bg-accent"
					>
						<Maximize2Icon className="size-2.5" aria-hidden="true" />
						Expand
					</button>
					<button
						type="button"
						aria-label="Close Mini-HUD"
						onClick={() => void window.lh?.miniHud?.close?.()}
						className="inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					>
						<XIcon className="size-3" aria-hidden="true" />
					</button>
				</div>
			</header>

			{/* Body: demo toast + active question / latest tutor cue */}
			<main className="flex min-h-0 flex-1 flex-col justify-between gap-1.5 overflow-y-auto px-2.5 py-2">
				<div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
					<span className="truncate font-medium">{hud.subject}</span>
					<span className={`shrink-0 rounded-full border px-1.5 py-0.5 font-mono text-[10px] ${phaseUi.pillClass}`}>
						{phaseUi.label}
					</span>
				</div>

				{hud.demoReady && (
					<div
						data-testid="mini-hud-demo-toast"
						className="flex items-center justify-between gap-2 rounded-md border border-success/40 bg-success/10 px-2 py-1 text-[11px]"
					>
						<span className="flex min-w-0 items-center gap-1 truncate text-success">
							<SparklesIcon className="size-3 shrink-0" aria-hidden="true" />
							<span className="truncate">{hud.demoReady.title}</span>
						</span>
						<div className="flex shrink-0 items-center gap-1">
							<button
								type="button"
								onClick={() => {
									const jobId = hud.demoReady?.jobId;
									setHud((prev) => ({ ...prev, demoReady: null }));
									void window.lh?.miniHud?.syncState({ demoReady: null }).catch(() => {});
									sendAction({ type: "open-demo", jobId });
								}}
								className="shrink-0 rounded border border-success/50 bg-success/20 px-1.5 py-0.5 text-[10px] font-medium text-success hover:bg-success/30"
							>
								Open
							</button>
							<button
								type="button"
								aria-label="Dismiss demo notification"
								onClick={() => {
									setHud((prev) => ({ ...prev, demoReady: null }));
									void window.lh?.miniHud?.syncState({ demoReady: null }).catch(() => {});
								}}
								className="inline-flex size-4 shrink-0 items-center justify-center rounded text-success/80 hover:bg-success/20 hover:text-success"
							>
								<XIcon className="size-2.5" aria-hidden="true" />
							</button>
						</div>
					</div>
				)}

				<p className="line-clamp-3 text-xs leading-snug text-foreground/90">{bodyText}</p>
			</main>

			{/* Bottom quick actions */}
			<footer
				className="flex items-center justify-between gap-1.5 border-t border-border bg-card/70 px-2.5 py-1.5"
				style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
			>
				<div className="flex items-center gap-1">
					<button
						type="button"
						onClick={toggleMute}
						className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium transition-colors ${
							hud.muted
								? "border-error/50 bg-error/15 text-error"
								: "border-border bg-secondary/70 text-foreground hover:bg-accent"
						}`}
					>
						{hud.muted ? <MicOffIcon className="size-3" aria-hidden="true" /> : <MicIcon className="size-3" aria-hidden="true" />}
						{hud.muted ? "Muted" : "Mute"}
					</button>
					<button
						type="button"
						onPointerDown={startPtt}
						onPointerUp={endPtt}
						onPointerLeave={endPtt}
						onPointerCancel={endPtt}
						className={`inline-flex items-center rounded border px-2 py-0.5 text-[11px] font-medium transition-colors ${
							pttHeld
								? "border-warning bg-warning/25 text-warning"
								: "border-border bg-secondary/70 text-foreground hover:bg-accent"
						}`}
					>
						{pttHeld ? "Listening…" : "Hold PTT"}
					</button>
					<button
						type="button"
						onClick={() => sendAction({ type: "simulate-wake" })}
						className="inline-flex items-center rounded border border-border bg-secondary/70 px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
					>
						Wake
					</button>
				</div>

				<span className="font-mono text-[10px] text-muted-foreground">
					{hud.streamingAudio ? `Live · ${hud.provider}` : "$0/min"}
				</span>
			</footer>
		</div>
	);
}
