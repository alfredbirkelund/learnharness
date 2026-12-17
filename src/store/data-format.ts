/**
 * Filesystem adapter for data-format.json and graph/format.json compatibility checks.
 *
 * Reads both root data-format.json and graph/format.json (if present) without
 * modifying any files on read. `writeDataFormatIfCompatible` atomically writes
 * or upgrades data-format.json only when compatible and never downgrades.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import {
	CURRENT_DATA_FORMAT,
	evaluateDataFormatCompatibility,
	mergeDataFormatWithoutDowngrade,
	type DataFormatCompatibilityResult,
	type DataFormatVersions,
} from "../core/data-format.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

export const DATA_FORMAT_FILENAME = "data-format.json";

function readJsonIfPresent(file: string): unknown {
	let raw: string;
	try {
		raw = fs.readFileSync(/* turbopackIgnore: true */ file, "utf-8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}

/** Check whether `dataDir`'s data-format.json and graph/format.json are supported.
 *  Strictly read-only (safe on golden fixtures and pre-boot pulls). */
export function checkDataFormatCompatibility(
	dataDir: string = PATHS.data,
	supported: DataFormatVersions = CURRENT_DATA_FORMAT,
): DataFormatCompatibilityResult {
	const rootFile = path.join(/* turbopackIgnore: true */ dataDir, DATA_FORMAT_FILENAME);
	const graphFile = path.join(/* turbopackIgnore: true */ dataDir, "graph", "format.json");
	const dataFormat = readJsonIfPresent(rootFile);
	const graphFormat = readJsonIfPresent(graphFile);
	return evaluateDataFormatCompatibility({ dataFormat, graphFormat }, supported);
}

/** Atomically stamp or upgrade data-format.json if compatible, without ever downgrading.
 *  Returns the compatibility check result (and `written: false` if incompatible). */
export function writeDataFormatIfCompatible(
	dataDir: string = PATHS.data,
	supported: DataFormatVersions = CURRENT_DATA_FORMAT,
): DataFormatCompatibilityResult & { written: boolean } {
	const check = checkDataFormatCompatibility(dataDir, supported);
	if (!check.compatible) {
		return { ...check, written: false };
	}
	const next = mergeDataFormatWithoutDowngrade(check.found, supported);
	const rootFile = path.join(/* turbopackIgnore: true */ dataDir, DATA_FORMAT_FILENAME);
	fs.mkdirSync(/* turbopackIgnore: true */ dataDir, { recursive: true });
	writeFileAtomicSync(rootFile, `${JSON.stringify(next, null, "\t")}\n`, { allowInPlaceFallback: true });
	return { ...check, written: true };
}
