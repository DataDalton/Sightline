import { NextRequest, NextResponse } from "next/server";
import { assistantCaller } from "../assist/guard";
import { AssistantFailed, converse } from "@/lib/assistant/endpoint";
import { refusedUnless } from "@/lib/platform/capabilityGuard";
import { reachableSet } from "@/lib/platform/sources";
import { getSource } from "@/lib/semantic/registry";
import {
	defaultSearchFields,
	keyOf,
	parseQuery,
	queryText,
	smartFieldsOf,
} from "@/lib/query/smartQuery";
import { periodSuggestions } from "@/lib/query/relativeDates";
import { privateJson, readJson } from "../notifications/guard";

// A request in plain words, such as "customers in Texas with no open orders and
// over a million of opportunity", turned into a smart filter query by the
// assistant as the person asking. The assistant is told field names and the
// query form and never any data, and what it writes is read back by the same
// parser the box uses, so only a query naming real fields reaches the page.

// { sourceKey, text, aliases?, searchFields? }
export async function POST(request: NextRequest) {
	const identity = await assistantCaller(request);
	if (identity instanceof NextResponse) return identity;
	const refused = await refusedUnless(identity, "assistant.use");
	if (refused) return refused;

	const body = ((await readJson(request)) ?? {}) as Record<string, unknown>;
	const sourceKey = String(body.sourceKey ?? "");
	const source = getSource(sourceKey);
	const reachable = await reachableSet(identity);
	if (!source || (reachable && !reachable.has(sourceKey))) {
		return privateJson({ error: "Not found" }, 404);
	}
	const asked = String(body.text ?? "")
		.trim()
		.slice(0, 500);
	if (asked === "") return privateJson({ error: "Nothing was asked" }, 400);

	const fields = smartFieldsOf(source, String(body.aliases ?? ""));
	const searchFields = Array.isArray(body.searchFields)
		? body.searchFields
				.map(String)
				.filter((name) => fields.some((f) => f.name === name))
		: defaultSearchFields(fields);

	const fieldLines = fields
		.map(
			(f) =>
				`${keyOf(f)}\t${f.label}\t${f.measure ? "measure" : f.kind}${f.list ? ", list of items" : ""}`,
		)
		.join("\n");
	const system = [
		"You turn a request for filtering a report into one query in the form below. Reply with the query alone, on one line, with nothing before or after it.",
		"",
		"Form:",
		"- key:value contains the text, key=value is exactly the value, key=(a, b) is any of them. On a list of items, key=value is one whole item.",
		"- key>n, key>=n, key<n, key<=n compare. Amounts may be written 500k or 1.2m. key:a..b is a range.",
		`- A date takes key:2026, key:2026-03, key>2025-06, or a period: ${periodSuggestions.join(", ")}.`,
		"- key:newest is the newest value. key:empty is blank. A leading minus negates: -key=value.",
		"- Conditions side by side all hold. OR between two holds when either does, and brackets group.",
		'- Quote values with spaces: key="North Coast".',
		"- Words without a key are searched in names.",
		"- Use only the keys listed. Keep values as the person wrote them.",
		"",
		"Fields (key, name, kind):",
		fieldLines,
	].join("\n");

	try {
		const turn = await converse(
			identity.userToken,
			[
				{ role: "system", content: system },
				{ role: "user", content: asked },
			],
			[],
			{},
			300,
		);
		const written = (turn.content ?? "")
			.trim()
			.replace(/^`+|`+$/g, "")
			.split("\n")[0]
			.trim();
		const { query, problems } = parseQuery(written, fields, searchFields);
		if (query.all.length === 0) {
			return privateJson(
				{ error: "The assistant could not turn that into a filter." },
				422,
			);
		}
		return privateJson({
			query,
			text: queryText(query, fields),
			problems: problems.map((p) => p.message),
		});
	} catch (error) {
		if (error instanceof AssistantFailed) {
			return privateJson({ error: error.message }, 502);
		}
		console.error("Could not write a filter from a request:", error);
		return privateJson({ error: "Could not write this filter" }, 500);
	}
}
