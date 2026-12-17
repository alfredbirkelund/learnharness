/**
 * Pure data-format version compatibility logic for multi-device sync.
 *
 * Compares data-format.json (at the LH_DATA_DIR root) and graph/format.json
 * against this build's supported schema versions. Absent stamps are treated as
 * legacy-compatible; any version strictly newer than CURRENT_DATA_FORMAT is
 * refused before server reload or data writes can clobber newer data.
 */

import { CURRENT_CHAT_VERSION } from "./contracts/chat.ts";
import { CURRENT_GRAPH_FORMAT_VERSION } from "./contracts/graph.ts";
import { CURRENT_SETTINGS_VERSION } from "./settings.ts";

export interface DataFormatVersions {
	readonly chats: number;
	readonly graph: number;
	readonly settings: number;
}

export type DataFormatArea = keyof DataFormatVersions;

export const DATA_FORMAT_AREAS = ["chats", "graph", "settings"] as const satisfies readonly DataFormatArea[];

export const CURRENT_DATA_FORMAT: DataFormatVersions = Object.freeze({
	chats: CURRENT_CHAT_VERSION,
	graph: CURRENT_GRAPH_FORMAT_VERSION,
	settings: CURRENT_SETTINGS_VERSION,
});

export interface IncompatibleDataFormat {
	readonly area: DataFormatArea;
	readonly found: number;
	readonly supported: number;
	readonly source: "data-format.json" | "graph/format.json";
}

export interface DataFormatCompatibilityResult {
	readonly compatible: boolean;
	readonly supported: DataFormatVersions;
	readonly found: Partial<DataFormatVersions>;
	readonly incompatible: readonly IncompatibleDataFormat[];
	readonly message?: string;
}

function validVersion(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Parse a root data-format.json object. Accepts both `chats` and `chat` aliases. */
export function parseDataFormatStamp(value: unknown): Partial<DataFormatVersions> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const record = value as Record<string, unknown>;
	const out: { chats?: number; graph?: number; settings?: number } = {};
	const chats = validVersion(record.chats);
	const chatAlias = validVersion(record.chat);
	if (chats !== undefined || chatAlias !== undefined) {
		out.chats = Math.max(chats ?? 0, chatAlias ?? 0);
	}
	const graph = validVersion(record.graph);
	if (graph !== undefined) out.graph = graph;
	const settings = validVersion(record.settings);
	if (settings !== undefined) out.settings = settings;
	return out;
}

/** Parse graph/format.json (`{ version: number }`). */
export function parseGraphFormatStamp(value: unknown): number | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	return validVersion((value as Record<string, unknown>).version);
}

/** Evaluate whether pulled or local format stamps are compatible with this build. */
export function evaluateDataFormatCompatibility(
	stamps: { dataFormat?: unknown; graphFormat?: unknown },
	supported: DataFormatVersions = CURRENT_DATA_FORMAT,
): DataFormatCompatibilityResult {
	const rootStamp = parseDataFormatStamp(stamps.dataFormat);
	const graphSidecar = parseGraphFormatStamp(stamps.graphFormat);
	const found: { chats?: number; graph?: number; settings?: number } = { ...rootStamp };
	if (graphSidecar !== undefined) {
		found.graph = Math.max(found.graph ?? 0, graphSidecar);
	}

	const incompatible: IncompatibleDataFormat[] = [];
	for (const area of DATA_FORMAT_AREAS) {
		const version = rootStamp[area];
		if (version !== undefined && version > supported[area]) {
			incompatible.push({ area, found: version, supported: supported[area], source: "data-format.json" });
		}
	}
	if (graphSidecar !== undefined && graphSidecar > supported.graph) {
		const alreadyReported = incompatible.some((item) => item.area === "graph" && item.found >= graphSidecar);
		if (!alreadyReported) {
			incompatible.push({
				area: "graph",
				found: graphSidecar,
				supported: supported.graph,
				source: "graph/format.json",
			});
		}
	}

	if (incompatible.length === 0) {
		return {
			compatible: true,
			supported,
			found,
			incompatible: [],
		};
	}

	const details = incompatible
		.map((item) => `${item.area} v${item.found} (supported <= v${item.supported}, from ${item.source})`)
		.join(", ");
	return {
		compatible: false,
		supported,
		found,
		incompatible,
		message: `Refusing to load newer data format: ${details}. Update LearnHarness before syncing or loading this folder.`,
	};
}

/** Compute the next root data-format.json stamp without ever downgrading existing versions. */
export function mergeDataFormatWithoutDowngrade(
	existing: Partial<DataFormatVersions>,
	supported: DataFormatVersions = CURRENT_DATA_FORMAT,
): DataFormatVersions {
	return {
		chats: Math.max(existing.chats ?? 0, supported.chats),
		graph: Math.max(existing.graph ?? 0, supported.graph),
		settings: Math.max(existing.settings ?? 0, supported.settings),
	};
}
