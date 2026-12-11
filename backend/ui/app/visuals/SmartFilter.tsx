"use client";

import {
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { usePageFilters } from "./PageFilters";
import { FilterChip } from "./FilterChip";
import { SmartFilterPicker } from "./SmartFilterPicker";
import { noteUse } from "../hooks/noteUse";
import { formatValue, type FormatHint } from "../../lib/format";
import { periodSuggestions } from "../../lib/query/relativeDates";
import {
	asQuery,
	chipParts,
	conditionText,
	defaultSearchFields,
	describeCondition,
	emptyQuery,
	fieldsOf,
	joinAsAny,
	keyOf,
	negateNode,
	parseQuery,
	queryText,
	removeAt,
	replaceAt,
	replaceToken,
	resolveField,
	searchNode,
	setCondition,
	simpleIndexFor,
	smartFieldsOf,
	splitAny,
	tokenAt,
	writeValue,
	type Node,
	type Query,
	type QueryProblem,
	type SmartField,
} from "../../lib/query/smartQuery";
import type { SourceMeta } from "./types";
import filterStyles from "./Filters.module.css";
import styles from "./SmartFilter.module.css";

// One box for every filter on a page.
//
// A reader can stay with the mouse the whole way: pinned fields sit beside the
// box as buttons, "Add filter" lists every field, and each condition becomes a
// chip that opens the same picker again. A reader who would rather type can
// write the whole query, such as owner=Smith amount>500k (segment=A OR
// segment=B),
// and the chips follow. Either way the page holds one condition tree, kept in
// the page filter state under this control's id, so saved views, links and the
// visuals all read it like any other filter. See lib/query/smartQuery.

interface SmartFilterProps {
	visualId: string;
	sourceKey: string;
	source: SourceMeta | undefined;
	// Fields plain words are looked for in. Empty uses the naming fields.
	searchFields: string[];
	// The measure counted beside values and under the bar.
	countMeasure: string | null;
	placeholder?: string | null;
	pins: string[];
	aliases: string;
	reportId?: string | null;
	pageId?: string | null;
}

const recentLimit = 6;
const recentKey = (visualId: string) => `omniview:smart-recent:${visualId}`;

function readRecent(visualId: string): Query[] {
	try {
		const raw = JSON.parse(
			localStorage.getItem(recentKey(visualId)) ?? "[]",
		);
		return Array.isArray(raw)
			? raw
					.map(asQuery)
					.filter((q): q is Query => q !== null && q.all.length > 0)
			: [];
	} catch {
		return [];
	}
}

function keepRecent(visualId: string, query: Query): void {
	try {
		const text = JSON.stringify(query);
		const kept = readRecent(visualId).filter(
			(q) => JSON.stringify(q) !== text,
		);
		localStorage.setItem(
			recentKey(visualId),
			JSON.stringify([query, ...kept].slice(0, recentLimit)),
		);
	} catch {
		// Storage full or off. Recent queries are a convenience.
	}
}

// --- A popover anchored to an element ------------------------------------------------

function Anchored({
	anchor,
	width,
	onClose,
	label,
	children,
}: {
	anchor: HTMLElement | null;
	width: number;
	onClose: () => void;
	label: string;
	children: React.ReactNode;
}) {
	const panelRef = useRef<HTMLDivElement | null>(null);
	const [box, setBox] = useState<{
		left: number;
		top?: number;
		bottom?: number;
	} | null>(null);

	const place = useCallback(() => {
		const rect = anchor?.getBoundingClientRect();
		if (!rect) return;
		const below = window.innerHeight - rect.bottom;
		const upward = below < 320 && rect.top > below;
		setBox({
			left: Math.max(
				8,
				Math.min(rect.left, window.innerWidth - width - 8),
			),
			...(upward
				? { bottom: window.innerHeight - rect.top + 6 }
				: { top: rect.bottom + 6 }),
		});
	}, [anchor, width]);

	useLayoutEffect(() => {
		place();
		window.addEventListener("scroll", place, true);
		window.addEventListener("resize", place);
		return () => {
			window.removeEventListener("scroll", place, true);
			window.removeEventListener("resize", place);
		};
	}, [place]);

	useEffect(() => {
		const away = (e: MouseEvent) => {
			const target = e.target as globalThis.Node;
			// A calendar opened from the picker is drawn on the page body,
			// outside this panel, and a click in it belongs to the picker.
			const inLayer =
				target instanceof Element &&
				target.closest("[data-floating-layer]") !== null;
			if (
				!inLayer &&
				!panelRef.current?.contains(target) &&
				!anchor?.contains(target)
			) {
				onClose();
			}
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		document.addEventListener("mousedown", away);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", away);
			document.removeEventListener("keydown", onKey);
		};
	}, [anchor, onClose]);

	if (!box || typeof document === "undefined") return null;
	return createPortal(
		<div
			ref={panelRef}
			className={filterStyles.chipPanel}
			data-placement={box.bottom === undefined ? "below" : "above"}
			role="dialog"
			aria-label={label}
			style={{ left: box.left, top: box.top, bottom: box.bottom, width }}
		>
			{children}
		</div>,
		document.body,
	);
}

// --- Suggestions as the reader types ----------------------------------------------------

interface Suggestion {
	id: string;
	group: string;
	label: string;
	detail?: string;
	run: () => void;
}

const valueCache = new Map<string, Promise<string[]>>();

// A few values of each field that contain what was typed, for suggestions.
// Held per question for the life of the page, since the same letters are
// typed again and again.
function valuesLike(
	sourceKey: string,
	field: string,
	search: string,
	filters: unknown[],
): Promise<string[]> {
	const key = JSON.stringify([sourceKey, field, search, filters]);
	const held = valueCache.get(key);
	if (held) return held;
	const asked = fetch("/api/query/values", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ sourceKey, field, search, filters, limit: 4 }),
	})
		.then((r) => (r.ok ? r.json() : { values: [] }))
		.then((body: { values?: string[] }) => body.values ?? [])
		.catch(() => []);
	valueCache.set(key, asked);
	return asked;
}

// --- The control --------------------------------------------------------------------------

// A date picker lays its periods out in labelled rows, which need more room
// than a list of values.
function pickerWidth(field: SmartField): number {
	return field.kind === "date" ? 360 : 300;
}

export function SmartFilter({
	visualId,
	sourceKey,
	source,
	searchFields,
	countMeasure,
	placeholder,
	pins,
	aliases,
	reportId,
	pageId,
}: SmartFilterProps) {
	const { byWidget, setWidgetFilter, clausesExcept } = usePageFilters();
	const fields = useMemo(
		() => smartFieldsOf(source, aliases),
		[source, aliases],
	);
	const searched = useMemo(
		() =>
			searchFields.filter((f) => fields.some((s) => s.name === f))
				.length > 0
				? searchFields.filter((f) => fields.some((s) => s.name === f))
				: defaultSearchFields(fields),
		[searchFields, fields],
	);
	const fieldByName = useMemo(
		() => new Map(fields.map((f) => [f.name, f])),
		[fields],
	);

	const held = byWidget[visualId]?.[0];
	const query = useMemo<Query>(
		() =>
			held?.op === "tree"
				? (asQuery(held.tree) ?? emptyQuery)
				: emptyQuery,
		[held],
	);

	const setQuery = useCallback(
		(next: Query) => {
			setWidgetFilter(
				visualId,
				next.all.length > 0
					? [{ field: "", op: "tree", tree: next }]
					: [],
			);
			// Which fields readers reach for, so the filter can pin them.
			const before = new Set(query.all.flatMap(fieldsOf));
			if (reportId && pageId) {
				for (const field of new Set(next.all.flatMap(fieldsOf))) {
					if (
						!before.has(field) &&
						fieldByName.get(field) &&
						!fieldByName.get(field)?.measure
					) {
						noteUse({
							reportId,
							pageId,
							visualId,
							action: "filter",
							field,
						});
					}
				}
			}
		},
		[setWidgetFilter, visualId, query, reportId, pageId, fieldByName],
	);

	// Remembered a moment after it settles, so a query typed in steps is kept
	// once rather than at every step.
	useEffect(() => {
		if (query.all.length === 0) return;
		const timer = setTimeout(() => keepRecent(visualId, query), 2500);
		return () => clearTimeout(timer);
	}, [query, visualId]);

	// Everything on the page except one of this query's own conditions, so a
	// picker offers the values the rest leaves.
	const othersFor = useCallback(
		(index: number | null): unknown[] => {
			const rest = index === null ? query : removeAt(query, index);
			return [
				...clausesExcept(visualId),
				...(rest.all.length > 0
					? [{ field: "", op: "tree", tree: rest }]
					: []),
			];
		},
		[clausesExcept, visualId, query],
	);

	// Pinned fields: the author's, or the ones readers of this report filter
	// on most.
	const [popular, setPopular] = useState<string[]>([]);
	const authoredPins = useMemo(
		() =>
			pins.filter(
				(p) => fieldByName.get(p) && !fieldByName.get(p)?.measure,
			),
		[pins, fieldByName],
	);
	useEffect(() => {
		if (authoredPins.length > 0 || !reportId) return;
		let live = true;
		fetch(
			`/api/report-use/?reportId=${encodeURIComponent(reportId)}&visualId=${encodeURIComponent(visualId)}`,
		)
			.then((r) => (r.ok ? r.json() : { fields: [] }))
			.then((body: { fields?: string[] }) => {
				if (live) setPopular(body.fields ?? []);
			})
			.catch(() => {});
		return () => {
			live = false;
		};
	}, [authoredPins.length, reportId, visualId]);
	const pinned = useMemo(
		() =>
			(authoredPins.length > 0
				? authoredPins
				: popular.filter((p) => fieldByName.has(p)).slice(0, 3)
			).map((p) => fieldByName.get(p) as SmartField),
		[authoredPins, popular, fieldByName],
	);
	// The hint's example, written with a field and a value from this page's
	// own data, so it shows a condition that would actually match. The field
	// is the first pinned text field, else the first text field that is not a
	// list. A number field adds a comparison to the query mode example.
	const exampleField = useMemo(
		() =>
			pinned.find((f) => f.kind === "text" && !f.list) ??
			fields.find((f) => f.kind === "text" && !f.list && !f.measure),
		[pinned, fields],
	);
	const numberField = useMemo(
		() => fields.find((f) => f.kind === "number"),
		[fields],
	);
	const [exampleValue, setExampleValue] = useState<string | null>(null);
	useEffect(() => {
		if (!exampleField) return;
		let live = true;
		valuesLike(sourceKey, exampleField.name, "", []).then((values) => {
			if (live) setExampleValue(values[0] ?? null);
		});
		return () => {
			live = false;
		};
	}, [sourceKey, exampleField]);
	const example =
		exampleField && exampleValue
			? `${keyOf(exampleField)}=${writeValue(exampleValue)}`
			: null;
	const queryExample = example
		? numberField
			? `${example} ${keyOf(numberField)}>100`
			: example
		: "Field=value, with OR, NOT and brackets";

	const pinnedIndexes = new Set(
		pinned.map((f) => simpleIndexFor(query, f.name)).filter((i) => i >= 0),
	);

	// --- Typing ---------------------------------------------------------------------------------
	const inputRef = useRef<HTMLInputElement | null>(null);
	const boxRef = useRef<HTMLDivElement | null>(null);
	const addRef = useRef<HTMLButtonElement | null>(null);
	const [text, setText] = useState("");
	const [caret, setCaret] = useState(0);
	const [focused, setFocused] = useState(false);
	const [mode, setMode] = useState<"chips" | "query">("chips");
	const [problems, setProblems] = useState<QueryProblem[]>([]);
	const [active, setActive] = useState(0);
	// Set once the reader moves through the suggestions with the arrow keys,
	// which is when Enter means the highlighted one rather than what is typed.
	const [navigated, setNavigated] = useState(false);
	const [picking, setPicking] = useState<{
		field: SmartField;
		index: number | null;
	} | null>(null);
	const [menuOpen, setMenuOpen] = useState(false);
	const [asking, setAsking] = useState<string | null>(null);
	const listId = useId();

	// In query mode the box holds the whole query, kept in step with the tree
	// whenever the tree changes from elsewhere.
	const written = useMemo(() => queryText(query, fields), [query, fields]);
	const [seenWritten, setSeenWritten] = useState(written);
	if (seenWritten !== written) {
		setSeenWritten(written);
		if (mode === "query") setText(written);
	}

	const commit = useCallback(
		(raw: string) => {
			const trimmed = raw.trim();
			if (mode === "query") {
				const parsed = parseQuery(trimmed, fields, searched);
				setProblems(parsed.problems);
				if (parsed.problems.length === 0) setQuery(parsed.query);
				return;
			}
			if (trimmed === "") return;
			const parsed = parseQuery(trimmed, fields, searched);
			setProblems(parsed.problems);
			if (parsed.problems.length > 0) return;
			setQuery({ all: [...query.all, ...parsed.query.all] });
			setText("");
			setCaret(0);
		},
		[mode, fields, searched, setQuery, query],
	);

	// --- Suggestions ------------------------------------------------------------------------------
	const token = tokenAt(text, caret);
	const tokenField = token.key ? resolveField(token.key, fields).field : null;
	const [found, setFound] = useState<{ field: string; values: string[] }[]>(
		[],
	);
	const [recent, setRecent] = useState<Query[]>([]);

	useEffect(() => {
		if (focused) setRecent(readRecent(visualId));
	}, [focused, visualId]);

	const suggestFields = useMemo(() => {
		const out = [...pinned.map((f) => f.name), ...searched];
		return [...new Set(out)]
			.filter((n) => fieldByName.get(n)?.kind === "text")
			.slice(0, 4);
	}, [pinned, searched, fieldByName]);

	useEffect(() => {
		const partial = token.partial.trim();
		const target =
			tokenField && !tokenField.measure && tokenField.kind === "text"
				? [tokenField.name]
				: token.key
					? []
					: suggestFields;
		if (
			!focused ||
			partial.length < (token.key ? 0 : 2) ||
			target.length === 0 ||
			mode === "query"
		) {
			setFound([]);
			return;
		}
		let live = true;
		const timer = setTimeout(() => {
			const filters = othersFor(null);
			void Promise.all(
				target.map(async (field) => ({
					field,
					values: await valuesLike(
						sourceKey,
						field,
						partial,
						filters,
					),
				})),
			).then((rows) => {
				if (live) setFound(rows.filter((r) => r.values.length > 0));
			});
		}, 220);
		return () => {
			live = false;
			clearTimeout(timer);
		};
		// othersFor changes with the query, which the key below covers.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [
		focused,
		token.partial,
		token.key,
		tokenField,
		suggestFields,
		sourceKey,
		mode,
		written,
	]);

	const addNode = useCallback(
		(node: Node) => {
			setQuery({ all: [...query.all, node] });
			setText("");
			setCaret(0);
			setProblems([]);
			inputRef.current?.focus();
		},
		[query, setQuery],
	);

	const suggestions: Suggestion[] = useMemo(() => {
		const out: Suggestion[] = [];
		if (mode === "query" && !token.key && token.partial === "") return out;
		const partial = token.partial.trim().toLowerCase();

		// A value for the field being typed.
		if (tokenField && token.op) {
			const minus = token.negate ? "-" : "";
			const key = keyOf(tokenField);
			const complete = (value: string) => () => {
				const next = replaceToken(
					text,
					token,
					`${minus}${key}${token.op}${value}`,
				);
				if (mode === "query") {
					setText(next.text);
					setCaret(next.caret);
					requestAnimationFrame(() =>
						inputRef.current?.setSelectionRange(
							next.caret,
							next.caret,
						),
					);
				} else {
					commit(next.text);
				}
			};
			if (tokenField.kind === "date") {
				for (const period of periodSuggestions.filter((p) =>
					p.startsWith(partial),
				)) {
					out.push({
						id: `p:${period}`,
						group: tokenField.label,
						label: period,
						run: complete(period),
					});
				}
			}
			for (const row of found.filter(
				(r) => r.field === tokenField.name,
			)) {
				for (const value of row.values) {
					out.push({
						id: `v:${value}`,
						group: tokenField.label,
						label: value,
						run: complete(writeValue(value)),
					});
				}
			}
			for (const word of ["newest", "empty"]) {
				if (word.startsWith(partial) && !tokenField.measure) {
					out.push({
						id: `w:${word}`,
						group: tokenField.label,
						label: word,
						detail: word === "empty" ? "blank" : "the latest value",
						run: complete(word),
					});
				}
			}
			return out.slice(0, 12);
		}

		// Nothing typed yet: recent queries and every field.
		if (text.trim() === "") {
			for (const [i, past] of recent.entries()) {
				const shown = queryText(past, fields);
				out.push({
					id: `r:${i}`,
					group: "Recent",
					label: shown,
					run: () => {
						setQuery(past);
						setText(mode === "query" ? shown : "");
					},
				});
			}
			const ordered = [
				...pinned,
				...fields.filter((f) => !pinned.includes(f)),
			];
			for (const field of ordered) {
				out.push({
					id: `f:${field.name}`,
					group: pinned.includes(field)
						? "Pinned"
						: (field.folder ??
							(field.measure ? "Figures" : "Fields")),
					label: field.label,
					detail: keyOf(field),
					run: () =>
						setPicking({
							field,
							index:
								simpleIndexFor(query, field.name) >= 0
									? simpleIndexFor(query, field.name)
									: null,
						}),
				});
			}
			return out;
		}

		// A word being typed: fields it names, values it matches, a search
		// for it, and the assistant for a sentence.
		if (partial !== "" && !token.key) {
			const matching = fields
				.filter(
					(f) =>
						f.label.toLowerCase().includes(partial) ||
						f.aliases.some((a) => a.startsWith(partial)) ||
						f.name.toLowerCase().includes(partial),
				)
				.slice(0, 6);
			for (const field of matching) {
				out.push({
					id: `f:${field.name}`,
					group: "Fields",
					label: field.label,
					detail: keyOf(field),
					run: () => {
						const next = replaceToken(text, token, "");
						setText(next.text.trim());
						setPicking({
							field,
							index:
								simpleIndexFor(query, field.name) >= 0
									? simpleIndexFor(query, field.name)
									: null,
						});
					},
				});
			}
			for (const row of found) {
				const field = fieldByName.get(row.field);
				if (!field) continue;
				for (const value of row.values) {
					out.push({
						id: `m:${row.field}:${value}`,
						group: "Values",
						label: value,
						detail: field.label,
						run: () => {
							const node: Node = {
								field: field.name,
								op: field.list ? "has_item" : "eq",
								values: [value],
							};
							const rest = replaceToken(
								text,
								token,
								"",
							).text.trim();
							if (rest !== "") {
								const parsed = parseQuery(
									rest,
									fields,
									searched,
								);
								if (parsed.problems.length === 0) {
									setQuery({
										all: [
											...query.all,
											...parsed.query.all,
											node,
										],
									});
									setText("");
									return;
								}
							}
							addNode(node);
						},
					});
				}
			}
			if (searched.length > 0) {
				out.push({
					id: "search",
					group: "Search",
					label: `Find "${token.partial.trim()}"`,
					detail: "in names",
					run: () => {
						const node = searchNode(token.partial.trim(), searched);
						if (node) {
							const rest = replaceToken(
								text,
								token,
								"",
							).text.trim();
							const parsed = rest
								? parseQuery(rest, fields, searched)
								: { query: emptyQuery, problems: [] };
							if (parsed.problems.length === 0) {
								setQuery({
									all: [
										...query.all,
										...parsed.query.all,
										node,
									],
								});
								setText("");
								setProblems([]);
							}
						}
					},
				});
			}
		}
		const words = text.trim().split(/\s+/).filter(Boolean);
		if (words.length >= 3 && !/[:=<>]/.test(text)) {
			out.push({
				id: "ask",
				group: "Assistant",
				label: `Turn "${text.trim()}" into a filter`,
				run: () => void ask(text.trim()),
			});
		}
		return out;
		// ask is stable for a given set of inputs below.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [
		mode,
		token,
		tokenField,
		text,
		found,
		recent,
		fields,
		pinned,
		query,
		searched,
		fieldByName,
		commit,
		addNode,
		setQuery,
	]);

	useEffect(() => {
		setActive(0);
		setNavigated(false);
	}, [text, mode]);

	const ask = async (request: string) => {
		setAsking(request);
		setProblems([]);
		try {
			const response = await fetch("/api/smart-filter", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					sourceKey,
					text: request,
					aliases,
					searchFields: searched,
				}),
			});
			const body = (await response.json().catch(() => ({}))) as {
				query?: unknown;
				error?: string;
			};
			const parsed = asQuery(body.query);
			if (!response.ok || !parsed) {
				setProblems([
					{
						from: 0,
						to: request.length,
						message:
							body.error ??
							"The assistant could not turn that into a filter",
					},
				]);
				return;
			}
			setQuery({
				all: [...(mode === "query" ? [] : query.all), ...parsed.all],
			});
			setText(
				mode === "query"
					? queryText({ all: [...parsed.all] }, fields)
					: "",
			);
		} finally {
			setAsking(null);
		}
	};

	const showList = focused && !picking && !menuOpen && suggestions.length > 0;

	const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
		if (e.key === "ArrowDown" && showList) {
			e.preventDefault();
			setActive((i) => Math.min(i + 1, suggestions.length - 1));
			setNavigated(true);
			return;
		}
		if (e.key === "ArrowUp" && showList) {
			e.preventDefault();
			setActive((i) => Math.max(i - 1, 0));
			setNavigated(true);
			return;
		}
		if (e.key === "Enter") {
			e.preventDefault();
			// A highlighted suggestion is taken when the reader moved to it,
			// or when nothing is typed. Otherwise Enter applies the text.
			if (
				showList &&
				suggestions[active] &&
				(navigated || text.trim() === "")
			) {
				suggestions[active].run();
				return;
			}
			commit(text);
			return;
		}
		if (
			e.key === "Tab" &&
			showList &&
			token.partial.trim() !== "" &&
			suggestions[active]
		) {
			e.preventDefault();
			suggestions[active].run();
			return;
		}
		if (
			e.key === "Backspace" &&
			text === "" &&
			mode === "chips" &&
			query.all.length > 0
		) {
			const last = query.all.length - 1;
			if (!pinnedIndexes.has(last)) setQuery(removeAt(query, last));
			return;
		}
		if (e.key === "Escape") {
			inputRef.current?.blur();
		}
	};

	// --- Nothing matches ------------------------------------------------------------------------
	// The page's count under the query is read only to notice when nothing
	// matches, so the bar can offer the query without each condition.
	const pageClauses = useMemo(() => othersFor(null), [othersFor]);
	const [total, setTotal] = useState<{
		count: number | null;
		empty: boolean;
	} | null>(null);
	const [rescue, setRescue] = useState<
		{ index: number; count: number | null }[]
	>([]);
	const probeField = searched[0] ?? source?.dimensions[0]?.name ?? null;

	useEffect(() => {
		if (query.all.length === 0 || (!countMeasure && !probeField)) {
			setTotal(null);
			setRescue([]);
			return;
		}
		let live = true;
		const probe = async (
			filters: unknown[],
		): Promise<{ count: number | null; empty: boolean }> => {
			const response = await fetch("/api/query", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(
					countMeasure
						? {
								sourceKey,
								dimensions: [],
								measures: [countMeasure],
								filters,
								limit: 1,
							}
						: {
								sourceKey,
								dimensions: [probeField],
								measures: [],
								filters,
								limit: 1,
							},
				),
			});
			if (!response.ok) throw new Error("probe failed");
			const body = (await response.json()) as {
				rows: Record<string, unknown>[];
			};
			if (countMeasure) {
				const n = Number(body.rows[0]?.[countMeasure] ?? 0);
				return { count: Number.isFinite(n) ? n : 0, empty: !(n > 0) };
			}
			return { count: null, empty: body.rows.length === 0 };
		};
		const timer = setTimeout(() => {
			void (async () => {
				try {
					const whole = await probe(pageClauses);
					if (!live) return;
					setTotal(whole);
					if (!whole.empty || query.all.length < 2) {
						setRescue([]);
						return;
					}
					// Which one condition, taken away, brings rows back.
					const back: { index: number; count: number | null }[] = [];
					for (const [index] of query.all.entries()) {
						if (back.length >= 3 || !live) break;
						const without = await probe(othersFor(index));
						if (!without.empty)
							back.push({ index, count: without.count });
					}
					if (live) setRescue(back);
				} catch {
					if (live) setTotal(null);
				}
			})();
		}, 450);
		return () => {
			live = false;
			clearTimeout(timer);
		};
		// pageClauses carries the query and the rest of the page.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [JSON.stringify(pageClauses), countMeasure, sourceKey, probeField]);

	const countField = countMeasure
		? source?.measures.find((m) => m.name === countMeasure)
		: undefined;
	const countHint =
		(countField?.formatHint as FormatHint | null) ?? "integer";

	// --- Drawing ---------------------------------------------------------------------------------
	const chipFor = (node: Node, index: number) => {
		const parts = chipParts(node, fields);
		const field = parts.field ? fieldByName.get(parts.field) : undefined;
		const simple = field && simpleIndexFor(query, field.name) === index;
		const label = parts.negated
			? `Not ${parts.label.toLowerCase()}`
			: parts.label;
		return (
			<FilterChip
				key={`${index}:${JSON.stringify(node)}`}
				label={label}
				value={parts.value}
				onClear={() => setQuery(removeAt(query, index))}
				width={simple && field ? pickerWidth(field) : 340}
			>
				{(close) => (
					<>
						<div className={styles.chipSentence}>
							{describeCondition(node, fields)}
						</div>
						{simple && field ? (
							<SmartFilterPicker
								field={field}
								node={node}
								sourceKey={sourceKey}
								filters={othersFor(index)}
								countMeasure={countMeasure}
								countHint={countHint}
								onChange={(next) =>
									setQuery(
										next
											? replaceAt(query, index, next)
											: removeAt(query, index),
									)
								}
								close={close}
							/>
						) : (
							<ConditionText
								node={node}
								fields={fields}
								searchFields={searched}
								onChange={(next) => {
									setQuery(
										next
											? replaceAt(query, index, next)
											: removeAt(query, index),
									);
									close();
								}}
							/>
						)}
						<div className={styles.chipActions}>
							<button
								type="button"
								className={styles.pickerQuiet}
								onClick={() => {
									setQuery(
										replaceAt(
											query,
											index,
											negateNode(node),
										),
									);
									close();
								}}
							>
								{parts.negated
									? "Keep these instead"
									: "Leave these out instead"}
							</button>
							{"any" in node && node.search === undefined && (
								<button
									type="button"
									className={styles.pickerQuiet}
									onClick={() => {
										setQuery(splitAny(query, index));
										close();
									}}
								>
									Split apart
								</button>
							)}
							{index < query.all.length - 1 && (
								<button
									type="button"
									className={styles.pickerQuiet}
									onClick={() => {
										setQuery(
											joinAsAny(query, index, index + 1),
										);
										close();
									}}
								>
									Either this or the next
								</button>
							)}
						</div>
					</>
				)}
			</FilterChip>
		);
	};

	const problemLine = problems.length > 0 && (
		<div className={styles.problems} role="alert">
			{problems.map((problem, i) => (
				<span key={i} className={styles.problem}>
					{problem.message}
					{problem.fix && (
						<button
							type="button"
							className={styles.fix}
							onClick={() => {
								const fix = problem.fix as NonNullable<
									QueryProblem["fix"]
								>;
								const next =
									text.slice(0, fix.from) +
									fix.text +
									text.slice(fix.to);
								setText(next);
								setProblems([]);
								inputRef.current?.focus();
							}}
						>
							Use {problem.fix.text}
						</button>
					)}
				</span>
			))}
		</div>
	);

	return (
		<div className={styles.smart} ref={boxRef}>
			<div className={styles.row}>
				{pinned.map((field) => {
					const index = simpleIndexFor(query, field.name);
					const node = index >= 0 ? query.all[index] : null;
					const parts = node ? chipParts(node, fields) : null;
					return (
						<FilterChip
							key={`pin:${field.name}`}
							label={field.label}
							value={
								parts
									? parts.negated
										? `Not ${parts.value}`
										: parts.value
									: null
							}
							onClear={() =>
								setQuery(setCondition(query, field.name, null))
							}
							width={pickerWidth(field)}
						>
							{(close) => (
								<SmartFilterPicker
									field={field}
									node={node}
									sourceKey={sourceKey}
									filters={othersFor(
										index >= 0 ? index : null,
									)}
									countMeasure={countMeasure}
									countHint={countHint}
									onChange={(next) =>
										setQuery(
											setCondition(
												query,
												field.name,
												next,
											),
										)
									}
									close={close}
								/>
							)}
						</FilterChip>
					);
				})}

				{mode === "chips" &&
					query.all.map((node, index) =>
						pinnedIndexes.has(index) ? null : chipFor(node, index),
					)}

				<div
					className={`${styles.inputWrap} ${mode === "query" ? styles.inputWrapQuery : ""}`}
				>
					<svg
						className={styles.inputIcon}
						width="13"
						height="13"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						strokeWidth="2.2"
						strokeLinecap="round"
						aria-hidden="true"
					>
						{mode === "query" ? (
							<path d="M8 6l-5 6 5 6M16 6l5 6-5 6" />
						) : (
							<>
								<circle cx="11" cy="11" r="7" />
								<path d="M20 20l-3.5-3.5" />
							</>
						)}
					</svg>
					<input
						ref={inputRef}
						type="text"
						className={styles.input}
						role="combobox"
						aria-expanded={showList}
						aria-controls={listId}
						aria-autocomplete="list"
						aria-activedescendant={
							showList ? `${listId}-${active}` : undefined
						}
						aria-label={
							mode === "query"
								? "Filter query"
								: "Filter or search"
						}
						placeholder={
							asking
								? "Writing the filter"
								: mode === "query"
									? queryExample
									: (placeholder ??
										(example
											? `Filter or search, such as ${example}`
											: "Filter or search"))
						}
						value={text}
						spellCheck={false}
						onChange={(e) => {
							setText(e.target.value);
							setCaret(
								e.target.selectionStart ??
									e.target.value.length,
							);
							setProblems([]);
						}}
						onSelect={(e) =>
							setCaret(
								(e.target as HTMLInputElement).selectionStart ??
									0,
							)
						}
						onFocus={() => setFocused(true)}
						// A press in the box while a field's values are open
						// goes back to the list of everything, rather than
						// needing a click elsewhere to close them first.
						onMouseDown={() => {
							setPicking(null);
							setMenuOpen(false);
							setFocused(true);
						}}
						onBlur={() => setTimeout(() => setFocused(false), 120)}
						onKeyDown={onKeyDown}
					/>
					{mode === "query" && text !== written && (
						<button
							type="button"
							className={styles.apply}
							onClick={() => commit(text)}
						>
							Apply
						</button>
					)}
				</div>

				<button
					ref={addRef}
					type="button"
					className={styles.addButton}
					aria-expanded={menuOpen}
					onClick={() => setMenuOpen((v) => !v)}
				>
					<svg
						width="12"
						height="12"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						strokeWidth="2.5"
						strokeLinecap="round"
						aria-hidden="true"
					>
						<path d="M12 5v14M5 12h14" />
					</svg>
					Add filter
				</button>
				<button
					type="button"
					className={`${styles.modeButton} ${mode === "query" ? styles.modeButtonOn : ""}`}
					aria-pressed={mode === "query"}
					title={
						mode === "query"
							? "Back to chips"
							: "Write the whole filter as a query"
					}
					onClick={() => {
						const next = mode === "query" ? "chips" : "query";
						setMode(next);
						setText(next === "query" ? written : "");
						setProblems([]);
					}}
				>
					Query
				</button>
			</div>

			{problemLine}

			{query.all.length > 0 && total?.empty && (
				<div className={styles.meta} aria-live="polite">
					<span className={styles.empty}>
						Nothing matches.
						{rescue.map(({ index, count }) => {
							const parts = chipParts(query.all[index], fields);
							return (
								<button
									key={index}
									type="button"
									className={styles.fix}
									onClick={() =>
										setQuery(removeAt(query, index))
									}
								>
									Without {parts.label}: {parts.value}
									{count !== null
										? ` there are ${formatValue(count, countHint)}`
										: " there are results"}
								</button>
							);
						})}
					</span>
				</div>
			)}

			{showList && typeof document !== "undefined" && (
				<Anchored
					anchor={inputRef.current?.parentElement ?? null}
					width={380}
					onClose={() => setFocused(false)}
					label="Suggestions"
				>
					<div
						className={styles.suggestions}
						id={listId}
						role="listbox"
					>
						{suggestions.map((s, i) => (
							<div key={s.id}>
								{(i === 0 ||
									suggestions[i - 1].group !== s.group) && (
									<div className={styles.group}>
										{s.group}
									</div>
								)}
								<button
									type="button"
									id={`${listId}-${i}`}
									role="option"
									aria-selected={i === active}
									className={`${styles.suggestion} ${i === active ? styles.suggestionOn : ""}`}
									onMouseDown={(e) => e.preventDefault()}
									onMouseEnter={() => setActive(i)}
									onClick={() => s.run()}
								>
									<span className={styles.suggestionLabel}>
										{s.label}
									</span>
									{s.detail && (
										<span
											className={styles.suggestionDetail}
										>
											{s.detail}
										</span>
									)}
								</button>
							</div>
						))}
					</div>
				</Anchored>
			)}

			{menuOpen && (
				<Anchored
					anchor={addRef.current}
					width={320}
					onClose={() => setMenuOpen(false)}
					label="Add filter"
				>
					<FieldMenu
						fields={fields}
						pinned={pinned}
						onPick={(field) => {
							setMenuOpen(false);
							const index = simpleIndexFor(query, field.name);
							setPicking({
								field,
								index: index >= 0 ? index : null,
							});
						}}
					/>
				</Anchored>
			)}

			{picking && (
				<Anchored
					anchor={inputRef.current?.parentElement ?? null}
					width={pickerWidth(picking.field)}
					onClose={() => setPicking(null)}
					label={picking.field.label}
				>
					<div className={styles.pickerTitle}>
						{picking.field.label}
					</div>
					<SmartFilterPicker
						field={picking.field}
						node={
							picking.index !== null
								? query.all[picking.index]
								: null
						}
						sourceKey={sourceKey}
						filters={othersFor(picking.index)}
						countMeasure={countMeasure}
						countHint={countHint}
						onChange={(next) => {
							const updated =
								picking.index !== null
									? next
										? replaceAt(query, picking.index, next)
										: removeAt(query, picking.index)
									: next
										? { all: [...query.all, next] }
										: query;
							setQuery(updated);
							// Further changes edit the condition just made.
							if (picking.index === null && next) {
								setPicking({
									field: picking.field,
									index: updated.all.length - 1,
								});
							}
						}}
						close={() => setPicking(null)}
					/>
				</Anchored>
			)}
		</div>
	);
}

// Every field, grouped and searchable, for adding a condition with the mouse.
function FieldMenu({
	fields,
	pinned,
	onPick,
}: {
	fields: SmartField[];
	pinned: SmartField[];
	onPick: (field: SmartField) => void;
}) {
	const [search, setSearch] = useState("");
	const term = search.trim().toLowerCase();
	const shown = fields.filter(
		(f) =>
			term === "" ||
			f.label.toLowerCase().includes(term) ||
			f.aliases.some((a) => a.startsWith(term)),
	);
	const groups = new Map<string, SmartField[]>();
	for (const field of shown) {
		const group =
			pinned.includes(field) && term === ""
				? "Pinned"
				: (field.folder ?? (field.measure ? "Figures" : "Fields"));
		groups.set(group, [...(groups.get(group) ?? []), field]);
	}
	const kindIcon = (field: SmartField) =>
		field.measure || field.kind === "number"
			? "#"
			: field.kind === "date"
				? "◷"
				: field.list
					? "≡"
					: "Aa";
	return (
		<>
			<input
				type="text"
				className={filterStyles.input}
				placeholder="Find a field"
				value={search}
				autoFocus
				onChange={(e) => setSearch(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Enter" && shown[0]) onPick(shown[0]);
				}}
			/>
			<div className={`${filterStyles.list} ${styles.fieldList}`}>
				{[...groups].map(([group, list]) => (
					<div key={group}>
						<div className={styles.group}>{group}</div>
						{list.map((field) => (
							<button
								key={field.name}
								type="button"
								className={filterStyles.option}
								onClick={() => onPick(field)}
							>
								<span
									className={styles.kind}
									aria-hidden="true"
								>
									{kindIcon(field)}
								</span>
								<span className={filterStyles.optionLabel}>
									{field.label}
								</span>
								{field.aliases[0] && (
									<span className={styles.suggestionDetail}>
										{field.aliases[0]}
									</span>
								)}
							</button>
						))}
					</div>
				))}
				{shown.length === 0 && (
					<div className={filterStyles.state}>No field matches</div>
				)}
			</div>
		</>
	);
}

// A condition that is more than one field, edited as text.
function ConditionText({
	node,
	fields,
	searchFields,
	onChange,
}: {
	node: Node;
	fields: SmartField[];
	searchFields: string[];
	onChange: (node: Node | null) => void;
}) {
	const [text, setText] = useState(() => conditionText(node, fields));
	const [problem, setProblem] = useState<string | null>(null);
	return (
		<form
			className={styles.pickerStack}
			onSubmit={(e) => {
				e.preventDefault();
				const parsed = parseQuery(`(${text})`, fields, searchFields);
				if (parsed.problems.length > 0) {
					setProblem(parsed.problems[0].message);
					return;
				}
				const all = parsed.query.all;
				onChange(
					all.length === 0
						? null
						: all.length === 1
							? all[0]
							: { all },
				);
			}}
		>
			<input
				type="text"
				className={`${filterStyles.input} ${styles.mono}`}
				value={text}
				spellCheck={false}
				autoFocus
				aria-label="Condition"
				onChange={(e) => {
					setText(e.target.value);
					setProblem(null);
				}}
			/>
			{problem && <div className={styles.problem}>{problem}</div>}
			<div className={styles.pickerRow}>
				<span className={styles.pickerSpacer} />
				<button type="submit" className={styles.pickerApply}>
					Apply
				</button>
			</div>
		</form>
	);
}
