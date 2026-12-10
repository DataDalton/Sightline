import type { Identity } from "../auth/identity";
import { readableSources, catalogAccessEnabled } from "../auth/sourceAccess";
import { isDatabricksApp } from "../runtime";
import { listSources } from "../semantic/registry";
import type { SemanticField } from "../semantic/types";

// The sources a caller may build on.
//
// Reachability comes from the catalogue: a SELECT grant on the data is the
// statement that somebody may read it. A source registered for one report is
// therefore available to anyone who could already have read it, which is the
// same set of people and the same rows.

// Which sources to filter by, or null for no filtering at all.
//
// The same three cases executeQuery runs under, in the same order, because
// offering a source is a promise that querying it will work. A rule of its own
// here would either offer sources that answer with an error or hide ones the
// reader can read.
//
//   a forwarded token   ask the catalogue under it
//   local development   no filtering: the query runs as the developer's own
//                       credentials, and those decide at query time
//   deployed, no token  nothing, because no query could run either
export async function reachableSet(
	identity: Identity,
): Promise<Set<string> | null> {
	if (identity.userToken) {
		return catalogAccessEnabled() ? await readableSources(identity) : null;
	}
	if (!isDatabricksApp) return null;
	return new Set();
}

// The sources an owner can be confirmed to read while they are away, or null
// where every source counts as confirmed.
//
// Asked of the catalogue whenever a token is present, whichever access model
// decides who reaches a report. A confirmation lets a check run later as the
// app, so it has to rest on the owner's own grant on the data. Under the
// grants model reachableSet answers null without asking, and treating that as
// confirmation would let the app keep reading a source the owner has lost.
//
// Without a token, local development runs every query under the developer's
// own credentials, and a deployed app has no way to confirm anything.
export async function confirmableSources(
	identity: Identity,
): Promise<Set<string> | null> {
	if (identity.userToken) {
		try {
			return await readableSources(identity);
		} catch (error) {
			console.warn("Source access could not be confirmed:", error);
			return new Set();
		}
	}
	return isDatabricksApp ? new Set() : null;
}

function fieldOf(f: SemanticField) {
	return {
		name: f.name,
		displayName: f.displayName,
		dataType: f.dataType,
		formatHint: f.formatHint,
		listSeparator: f.listSeparator ?? null,
		folder: f.folder,
		description: f.description,
		tags: f.tags,
	};
}

// Sources this caller may query, with the field metadata a picker needs.
export async function readableSourceList(identity: Identity) {
	const all = listSources();
	const reachable = await reachableSet(identity);

	return all
		.filter((s) => !reachable || reachable.has(s.sourceKey))
		.map((s) => ({
			sourceKey: s.sourceKey,
			title: s.title,
			description: s.description,
			kind: s.kind,
			defaultTimeField: s.defaultTimeField,
			dimensions: s.dimensions.map(fieldOf),
			measures: s.measures.map(fieldOf),
		}));
}
