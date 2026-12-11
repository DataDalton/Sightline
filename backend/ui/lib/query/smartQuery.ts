// The smart filter's query: text a reader types, such as
//
//   so:smith territory="North Coast" (segment:new OR segment:existing)
//   opportunity>500k -status:closed date:last90d
//
// and the condition tree the query layer runs, which is what the page keeps.
//
// The tree is the record and the text is only ever written from it, so a
// field renamed upstream, a link, a saved view and the chips on screen all
// agree with what is being run. The tree uses the query layer's own shape
// (lib/query/spec FilterNode), plus two markers the server ignores: "search"
// on a node that came from plain words, so it reads back as those words, and
// nothing else.
//
// Pure, so the bar, the page descriptions and the assistant's checks read a
// query the same way, and so every rule here is tested on its own.

import { columnKind, parseAmount } from "./searchText";
import { parsePeriod, periodText, periodWords } from "./relativeDates";

// --- Fields ------------------------------------------------------------------

export type SmartKind = "text" | "number" | "date";

export interface SmartField {
	// The key the query layer knows the field by.
	name: string;
	// What a reader calls it.
	label: string;
	kind: SmartKind;
	// A measure is a figure per group, so it takes comparisons only.
	measure: boolean;
	// Several items per value, split on the field's own separator.
	list: boolean;
	// Short names a query may use instead of the full one, such as so.
	aliases: string[];
	folder?: string | null;
}

const normal = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

// A name written as one word: "Sales Owners" becomes salesOwners.
export function fieldKey(name: string): string {
	const words = name
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[^a-zA-Z0-9]+/g, " ")
		.trim()
		.split(" ")
		.filter(Boolean);
	return words
		.map((word, i) => {
			const lower = word.toLowerCase();
			return i === 0 ? lower : lower[0].toUpperCase() + lower.slice(1);
		})
		.join("");
}

// Short names for fields: the initials of a name of two or more words, such
// as so for Sales Owners, kept only where they point at one field and
// are not the whole name of another. Names an author gave come first and are
// always kept. Authored names are written "so=Sales Owners, tr=Territories".
export function withAliases(
	fields: Omit<SmartField, "aliases">[],
	authored = "",
): SmartField[] {
	const given = new Map<string, string[]>();
	for (const part of authored.split(",")) {
		const at = part.indexOf("=");
		if (at <= 0) continue;
		const alias = normal(part.slice(0, at));
		const target = part.slice(at + 1).trim();
		const field = fields.find(
			(f) =>
				f.name === target ||
				normal(f.name) === normal(target) ||
				normal(f.label) === normal(target),
		);
		if (!alias || !field) continue;
		given.set(field.name, [...(given.get(field.name) ?? []), alias]);
	}
	const taken = new Set([...given.values()].flat());

	const initials = new Map<string, string>();
	const counts = new Map<string, number>();
	for (const field of fields) {
		const words = field.label
			.replace(/[^a-zA-Z0-9]+/g, " ")
			.trim()
			.split(" ")
			.filter(Boolean);
		if (words.length < 2) continue;
		const short = words.map((w) => w[0].toLowerCase()).join("");
		initials.set(field.name, short);
		counts.set(short, (counts.get(short) ?? 0) + 1);
	}
	const whole = new Set(
		fields.flatMap((f) => [normal(f.name), normal(f.label)]),
	);

	return fields.map((field) => {
		const own = given.get(field.name) ?? [];
		const short = initials.get(field.name);
		const usable =
			short &&
			counts.get(short) === 1 &&
			!whole.has(short) &&
			!taken.has(short);
		return { ...field, aliases: usable ? [...own, short] : own };
	});
}

// The name a query is written with: the first short name, or the name as one
// word.
export function keyOf(field: SmartField): string {
	return field.aliases[0] ?? fieldKey(field.label);
}

// How far apart two words are, for "did you mean".
function distance(a: string, b: string): number {
	const row = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		let previous = row[0];
		row[0] = i;
		for (let j = 1; j <= b.length; j++) {
			const held = row[j];
			row[j] = Math.min(
				row[j] + 1,
				row[j - 1] + 1,
				previous + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
			previous = held;
		}
	}
	return row[b.length];
}

// The field a key in a query names. An exact short name or name wins, then a
// name the key is the unique start of. Null when nothing or more than one
// field fits, with the closest name offered for "did you mean".
export function resolveField(
	key: string,
	fields: SmartField[],
): { field: SmartField | null; suggestion: SmartField | null } {
	const k = normal(key);
	if (k === "") return { field: null, suggestion: null };
	const exact =
		fields.find((f) => f.aliases.includes(k)) ??
		fields.find((f) => normal(f.name) === k || normal(f.label) === k);
	if (exact) return { field: exact, suggestion: null };

	const starts = fields.filter(
		(f) => normal(f.name).startsWith(k) || normal(f.label).startsWith(k),
	);
	if (starts.length === 1) return { field: starts[0], suggestion: null };

	let best: SmartField | null = null;
	let bestScore = Infinity;
	for (const field of fields) {
		for (const name of [...field.aliases, normal(field.label)]) {
			const score = distance(k, name.slice(0, Math.max(k.length, 2)));
			if (score < bestScore) {
				bestScore = score;
				best = field;
			}
		}
	}
	const near = bestScore <= Math.max(1, Math.floor(k.length / 3));
	return {
		field: null,
		suggestion: near ? best : (starts[0] ?? null),
	};
}

// --- The tree ----------------------------------------------------------------

export interface Leaf {
	field: string;
	op: string;
	value?: string;
	values?: string[];
	negate?: boolean;
}

export type Node =
	| Leaf
	| { all: Node[]; search?: string }
	| { any: Node[]; search?: string }
	| { not: Node };

export const isLeaf = (node: Node): node is Leaf => "field" in node;

// The page keeps one tree, always an "all" of the conditions a reader sees as
// chips.
export interface Query {
	all: Node[];
}

export const emptyQuery: Query = { all: [] };

// --- Reading text --------------------------------------------------------------

export interface QueryProblem {
	// Where in the text, as character offsets.
	from: number;
	to: number;
	message: string;
	// Text that would fix it, such as the field the reader probably meant.
	fix?: { from: number; to: number; text: string };
}

type Token =
	| { t: "("; at: number }
	| { t: ")"; at: number }
	| { t: "or"; at: number }
	| { t: "and"; at: number }
	| { t: "not"; at: number }
	| {
			t: "term";
			at: number;
			end: number;
			negate: boolean;
			key: string | null;
			keyEnd: number;
			op: string | null;
			raw: string;
			quoted: boolean;
			list: string[] | null;
	  };

const opPattern = /^(>=|<=|!=|!:|[:=<>])/;
const isSpace = (c: string) => /\s/.test(c);

// A quoted string from the opening quote. Backslash escapes the next
// character. Returns the text and the index just past the closing quote, or
// the end of the input when it is never closed.
function readQuoted(text: string, start: number): [string, number] {
	let out = "";
	let i = start + 1;
	while (i < text.length && text[i] !== '"') {
		if (text[i] === "\\" && i + 1 < text.length) {
			out += text[i + 1];
			i += 2;
			continue;
		}
		out += text[i];
		i++;
	}
	return [out, Math.min(i + 1, text.length)];
}

// Values in brackets after an operator: (a, "b c", d).
function readList(text: string, start: number): [string[], number] {
	const values: string[] = [];
	let current = "";
	let i = start + 1;
	while (i < text.length && text[i] !== ")") {
		const c = text[i];
		if (c === '"') {
			const [quoted, next] = readQuoted(text, i);
			current += quoted;
			i = next;
			continue;
		}
		if (c === ",") {
			values.push(current.trim());
			current = "";
			i++;
			continue;
		}
		current += c;
		i++;
	}
	values.push(current.trim());
	return [values.filter((v) => v !== ""), Math.min(i + 1, text.length)];
}

function tokenize(text: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		if (isSpace(c)) {
			i++;
			continue;
		}
		if (c === "(" || c === ")") {
			tokens.push({ t: c, at: i });
			i++;
			continue;
		}
		if (c === "|") {
			tokens.push({ t: "or", at: i });
			i++;
			continue;
		}
		if (c === "&") {
			tokens.push({ t: "and", at: i });
			i++;
			continue;
		}
		// A leading minus or bang negates what follows, a bracket included.
		let negate = false;
		let start = i;
		if ((c === "-" || c === "!") && i + 1 < text.length) {
			const next = text[i + 1];
			if (next === "(") {
				tokens.push({ t: "not", at: i });
				i++;
				continue;
			}
			if (!isSpace(next)) {
				negate = true;
				i++;
				start = i;
			}
		}

		// The key, when the term has one: a word or a quoted name before an
		// operator.
		let key: string | null = null;
		let keyEnd = start;
		let j = start;
		if (text[j] === '"') {
			const [quoted, next] = readQuoted(text, j);
			if (opPattern.test(text.slice(next))) {
				key = quoted;
				j = next;
			}
		} else {
			let k = j;
			while (
				k < text.length &&
				!isSpace(text[k]) &&
				!'()"'.includes(text[k]) &&
				!opPattern.test(text.slice(k))
			) {
				k++;
			}
			if (k > j && opPattern.test(text.slice(k))) {
				key = text.slice(j, k);
				j = k;
			}
		}

		let op: string | null = null;
		if (key !== null) {
			keyEnd = j;
			op = (opPattern.exec(text.slice(j)) as RegExpExecArray)[1];
			j += op.length;
		}

		// The value: quoted, a bracketed list after an operator, or a run of
		// characters up to a space or a closing bracket.
		let raw = "";
		let quoted = false;
		let list: string[] | null = null;
		if (text[j] === '"') {
			const [inner, next] = readQuoted(text, j);
			raw = inner;
			quoted = true;
			j = next;
		} else if (key !== null && text[j] === "(") {
			const [values, next] = readList(text, j);
			list = values;
			raw = values.join(", ");
			j = next;
		} else {
			let k = j;
			while (k < text.length && !isSpace(text[k]) && text[k] !== ")") {
				if (text[k] === "(" && key === null) break;
				k++;
			}
			raw = text.slice(j, k);
			j = k;
		}

		if (key === null && !quoted && !negate) {
			const word = raw.toLowerCase();
			if (word === "or" || word === "and" || word === "not") {
				tokens.push({ t: word, at: start });
				i = j;
				continue;
			}
		}
		if (key === null && raw === "" && !quoted) {
			// A stray character the loop cannot place. Skipped so the rest
			// of the query still reads.
			i = Math.max(j, i + 1);
			continue;
		}
		tokens.push({
			t: "term",
			at: negate ? start - 1 : start,
			end: j,
			negate,
			key,
			keyEnd,
			op,
			raw,
			quoted,
			list,
		});
		i = j;
	}
	return tokens;
}

// A query with every condition on one field rewritten for that field's new
// name, or taken out when the field is gone. Conditions written with a short
// name or the field's reader label are left alone, since a rename of the
// stored name does not change those.
export function renameFieldInQuery(
	text: string,
	from: string,
	to: string | null,
): string {
	const target = normal(from);
	const edits: { from: number; to: number; text: string }[] = [];
	for (const token of tokenize(text)) {
		if (token.t !== "term" || token.key === null) continue;
		if (normal(token.key) !== target) continue;
		if (to === null) {
			edits.push({ from: token.at, to: token.end, text: "" });
		} else {
			const keyStart = token.negate ? token.at + 1 : token.at;
			edits.push({
				from: keyStart,
				to: token.keyEnd,
				text: fieldKey(to),
			});
		}
	}
	if (edits.length === 0) return text;
	let out = text;
	for (const edit of edits.sort((a, b) => b.from - a.from)) {
		out = out.slice(0, edit.from) + edit.text + out.slice(edit.to);
	}
	return to === null ? out.replace(/\s+/g, " ").trim() : out;
}

// Short names written "so=Sales Owners, tr=Territories", with the ones for
// one field pointed at its new name, or dropped when the field is gone.
export function renameFieldInAliases(
	text: string,
	from: string,
	to: string | null,
): string {
	const target = normal(from);
	let changed = false;
	const parts = text.split(",").flatMap((part) => {
		const at = part.indexOf("=");
		if (at <= 0 || normal(part.slice(at + 1)) !== target) return [part];
		changed = true;
		return to === null ? [] : [`${part.slice(0, at).trim()}=${to}`];
	});
	if (!changed) return text;
	return parts
		.map((part) => part.trim())
		.filter(Boolean)
		.join(", ");
}

type Parsed =
	| { kind: "term"; token: Extract<Token, { t: "term" }> }
	| { kind: "all"; items: Parsed[] }
	| { kind: "any"; items: Parsed[] }
	| { kind: "not"; item: Parsed };

// OR binds loosest, then AND, written or implied by a space, then NOT.
function parseTokens(tokens: Token[], problems: QueryProblem[]): Parsed[] {
	let i = 0;
	const at = () => tokens[i];

	const unary = (): Parsed | null => {
		const token = at();
		if (!token) return null;
		if (token.t === "not") {
			i++;
			const item = unary();
			return item ? { kind: "not", item } : null;
		}
		if (token.t === "(") {
			i++;
			const inner = orExpr();
			if (at()?.t === ")") i++;
			else {
				problems.push({
					from: token.at,
					to: token.at + 1,
					message: "This bracket is never closed",
				});
			}
			return inner;
		}
		if (token.t === "term") {
			i++;
			return { kind: "term", token };
		}
		return null;
	};

	const andExpr = (): Parsed | null => {
		const items: Parsed[] = [];
		while (i < tokens.length) {
			const token = at();
			if (token.t === ")" || token.t === "or") break;
			if (token.t === "and") {
				i++;
				continue;
			}
			const item = unary();
			if (item) items.push(item);
			else i++;
		}
		if (items.length === 0) return null;
		return items.length === 1 ? items[0] : { kind: "all", items };
	};

	const orExpr = (): Parsed | null => {
		const items: Parsed[] = [];
		const first = andExpr();
		if (first) items.push(first);
		while (at()?.t === "or") {
			i++;
			const next = andExpr();
			if (next) items.push(next);
		}
		if (items.length === 0) return null;
		return items.length === 1 ? items[0] : { kind: "any", items };
	};

	const top: Parsed[] = [];
	while (i < tokens.length) {
		const token = at();
		if (token.t === ")") {
			problems.push({
				from: token.at,
				to: token.at + 1,
				message: "This bracket closes nothing",
			});
			i++;
			continue;
		}
		const parsed = orExpr();
		if (!parsed) {
			i++;
			continue;
		}
		if (parsed.kind === "all") top.push(...parsed.items);
		else top.push(parsed);
	}
	return top;
}

// A calendar date or part of one, as the first and last day it covers.
function dateSpan(text: string): [string, string] | null {
	const year = /^(\d{4})$/.exec(text);
	if (year) return [`${year[1]}-01-01`, `${year[1]}-12-31`];
	const month = /^(\d{4})-(\d{1,2})$/.exec(text);
	if (month) {
		const y = Number(month[1]);
		const m = Number(month[2]);
		if (m < 1 || m > 12) return null;
		const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
		const mm = String(m).padStart(2, "0");
		return [`${y}-${mm}-01`, `${y}-${mm}-${last}`];
	}
	const full = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
	if (full) {
		const date = new Date(
			Date.UTC(Number(full[1]), Number(full[2]) - 1, Number(full[3])),
		);
		if (Number.isNaN(date.getTime())) return null;
		const iso = date.toISOString().slice(0, 10);
		return [iso, iso];
	}
	return null;
}

const blankWords = new Set(["empty", "blank", "none", "null"]);
const newestWords = new Set(["newest", "latest"]);

// A number as the query layer takes it, from an amount as people write one.
function amount(text: string): string | null {
	const n = parseAmount(text);
	return n === null ? null : String(n);
}

// One term with a field, as conditions. Returns null with a problem added
// when the value does not suit the field.
function termNode(
	token: Extract<Token, { t: "term" }>,
	field: SmartField,
	problems: QueryProblem[],
): Node | null {
	const op = token.op as string;
	const value = token.raw.trim();
	const fail = (message: string): null => {
		problems.push({ from: token.at, to: token.end, message });
		return null;
	};
	const leaf = (node: Leaf): Leaf =>
		token.negate ? { ...node, negate: true } : node;
	const name = field.name;
	const negated = (node: Node): Node =>
		token.negate ? negateNode(node) : node;

	if (value === "" && !token.quoted && !token.list) {
		return fail(`Give ${field.label} a value after ${op}`);
	}

	const word = value.toLowerCase();
	if (
		!token.quoted &&
		!token.list &&
		(op === ":" || op === "=" || op === "!=")
	) {
		if (blankWords.has(word)) {
			const notBlank = (op === "!=") !== token.negate;
			return { field: name, op: notBlank ? "is_not_empty" : "is_empty" };
		}
		if (word === "*") {
			return {
				field: name,
				op: token.negate ? "is_empty" : "is_not_empty",
			};
		}
		if (newestWords.has(word) && !field.measure) {
			return leaf({ field: name, op: "is_latest" });
		}
	}

	// A range, a..b, with either end left open.
	const range =
		token.quoted || token.list ? null : /^(.*?)\.\.(.*)$/.exec(value);
	if (range && (op === ":" || op === "=")) {
		const parts: Leaf[] = [];
		for (const [side, text] of [
			["gte", range[1]],
			["lte", range[2]],
		] as const) {
			if (text === "") continue;
			if (field.kind === "date") {
				const span = dateSpan(text);
				if (!span)
					return fail(`"${text}" is not a date, such as 2026-03-31`);
				parts.push({
					field: name,
					op: side,
					value: side === "gte" ? span[0] : span[1],
				});
			} else {
				const n = amount(text);
				if (n === null) return fail(`"${text}" is not a number`);
				parts.push({ field: name, op: side, value: n });
			}
		}
		if (parts.length === 0) return fail("Give the range at least one end");
		return negated(parts.length === 1 ? parts[0] : { all: parts });
	}

	if (field.kind === "date" && !token.list) {
		const period = parsePeriod(value);
		if (period && (op === ":" || op === "=")) {
			return leaf({
				field: name,
				op: "within",
				value: periodText(period),
			});
		}
		const span = dateSpan(value);
		if (span) {
			if (op === ":" || op === "=" || op === "!=") {
				const node: Node =
					span[0] === span[1]
						? { field: name, op: "eq", values: [span[0]] }
						: {
								all: [
									{ field: name, op: "gte", value: span[0] },
									{ field: name, op: "lte", value: span[1] },
								],
							};
				return op === "!=" ? { not: node } : negated(node);
			}
			const bound =
				op === ">"
					? { op: "gt", v: span[1] }
					: op === ">="
						? { op: "gte", v: span[0] }
						: op === "<"
							? { op: "lt", v: span[0] }
							: op === "<="
								? { op: "lte", v: span[1] }
								: null;
			if (bound)
				return leaf({ field: name, op: bound.op, value: bound.v });
		}
		if (op !== ":" && op !== "=" && op !== "!=" && op !== "!:") {
			return fail(`"${value}" is not a date, such as 2026-03 or last90d`);
		}
	}

	if (op === ">" || op === ">=" || op === "<" || op === "<=") {
		const compare = { ">": "gt", ">=": "gte", "<": "lt", "<=": "lte" }[op];
		if (field.kind === "number" || field.measure) {
			const n = amount(value);
			if (n === null) return fail(`"${value}" is not a number`);
			return leaf({ field: name, op: compare, value: n });
		}
		return leaf({ field: name, op: compare, value });
	}

	if (field.kind === "number" || field.measure) {
		const values = token.list ?? [value];
		const numbers = values.map(amount);
		if (numbers.some((n) => n === null)) {
			return fail(`${field.label} takes a number`);
		}
		return leaf({
			field: name,
			op: op === "!=" || op === "!:" ? "neq" : "eq",
			values: numbers as string[],
		});
	}

	// Text. A list of values, or "=", is an exact match, of a whole item on a
	// list field. ":" is a contains, with * as a wildcard.
	const exact = op === "=" || op === "!=" || token.list !== null;
	const not = op === "!=" || op === "!:";
	if (exact) {
		const values = token.list ?? [value];
		if (values.length === 0) return fail(`Give ${field.label} a value`);
		const node: Leaf = field.list
			? { field: name, op: "has_item", values }
			: { field: name, op: "eq", values };
		return not !== token.negate ? { ...node, negate: true } : node;
	}
	const wild = value.includes("*");
	const node: Leaf = wild
		? value.endsWith("*") && !value.slice(0, -1).includes("*")
			? { field: name, op: "starts_with", value: value.slice(0, -1) }
			: value.startsWith("*") && !value.slice(1).includes("*")
				? { field: name, op: "ends_with", value: value.slice(1) }
				: { field: name, op: "like", value: value.replace(/\*/g, "%") }
		: { field: name, op: "contains", value };
	return not !== token.negate ? { ...node, negate: true } : node;
}

// Plain words as a search across the fields the filter searches: every word
// has to be found, each in any of them. A quoted phrase is one word.
export function searchNode(
	text: string,
	searchFields: string[],
	quoted = false,
): Node | null {
	const words = quoted
		? [text.trim()].filter(Boolean)
		: text.trim().split(/\s+/).filter(Boolean);
	if (words.length === 0 || searchFields.length === 0) return null;
	const marker = quoted ? `"${text.trim()}"` : text.trim();
	const perWord = words.map(
		(word): Node => ({
			any: searchFields.map((field) => ({
				field,
				op: "contains",
				value: word,
			})),
		}),
	);
	if (perWord.length === 1) {
		return { ...(perWord[0] as { any: Node[] }), search: marker };
	}
	return { all: perWord, search: marker };
}

function toNode(
	parsed: Parsed,
	fields: SmartField[],
	searchFields: string[],
	problems: QueryProblem[],
): Node | null {
	if (parsed.kind === "not") {
		const inner = toNode(parsed.item, fields, searchFields, problems);
		if (!inner) return null;
		return negateNode(inner);
	}
	if (parsed.kind === "all" || parsed.kind === "any") {
		const items = parsed.items
			.map((item) => toNode(item, fields, searchFields, problems))
			.filter((n): n is Node => n !== null);
		if (items.length === 0) return null;
		if (items.length === 1) return items[0];
		return parsed.kind === "all" ? { all: items } : { any: items };
	}

	const token = parsed.token;
	if (token.key === null) {
		if (searchFields.length === 0) {
			problems.push({
				from: token.at,
				to: token.end,
				message: "Name a field for this, such as field:value",
			});
			return null;
		}
		const node = searchNode(token.raw, searchFields, token.quoted);
		if (!node) return null;
		return token.negate ? { not: node } : node;
	}

	const { field, suggestion } = resolveField(token.key, fields);
	if (!field) {
		const start = token.negate ? token.at + 1 : token.at;
		problems.push({
			from: start,
			to: token.keyEnd,
			message: suggestion
				? `No field "${token.key}". Did you mean ${suggestion.label}?`
				: `No field "${token.key}"`,
			...(suggestion
				? {
						fix: {
							from: start,
							to: token.keyEnd,
							text: keyOf(suggestion),
						},
					}
				: {}),
		});
		return null;
	}
	return termNode(token, field, problems);
}

// Reads a query. Whatever can be read is kept, so one mistyped field does not
// throw away the rest, and each problem says where it is.
export function parseQuery(
	text: string,
	fields: SmartField[],
	searchFields: string[] = [],
): { query: Query; problems: QueryProblem[] } {
	const problems: QueryProblem[] = [];
	const top = parseTokens(tokenize(text), problems);
	const all = top
		.map((parsed) => toNode(parsed, fields, searchFields, problems))
		.filter((n): n is Node => n !== null);
	return { query: { all }, problems };
}

// --- Writing text ---------------------------------------------------------------

const needsQuotes = (text: string) =>
	text === "" ||
	/[\s()",|&]/.test(text) ||
	/^[-!]/.test(text) ||
	/^(or|and|not)$/i.test(text) ||
	opPattern.test(text) ||
	text.includes("..");

const quote = (text: string) =>
	needsQuotes(text) ? `"${text.replace(/(["\\])/g, "\\$1")}"` : text;

function keyFor(name: string, fields: SmartField[]): string {
	const field = fields.find((f) => f.name === name);
	if (field) return keyOf(field);
	const key = fieldKey(name);
	return key === "" ? quote(name) : key;
}

function valuesText(values: string[]): string {
	return values.length === 1
		? quote(values[0])
		: `(${values.map(quote).join(", ")})`;
}

// A range on one field written as one term, when a node is one.
function rangeOf(
	node: Node,
): { field: string; from: string; to: string } | null {
	if (!("all" in node) || node.all.length !== 2) return null;
	const [a, b] = node.all;
	if (!isLeaf(a) || !isLeaf(b) || a.negate || b.negate) return null;
	if (a.field !== b.field || a.op !== "gte" || b.op !== "lte") return null;
	return { field: a.field, from: a.value ?? "", to: b.value ?? "" };
}

function leafText(leaf: Leaf, fields: SmartField[]): string {
	const key = keyFor(leaf.field, fields);
	const minus = leaf.negate ? "-" : "";
	const values =
		leaf.values ?? (leaf.value !== undefined ? [leaf.value] : []);
	switch (leaf.op) {
		case "eq":
		case "has_item":
			return `${minus}${key}=${valuesText(values)}`;
		case "neq":
			return `${leaf.negate ? "" : "-"}${key}=${valuesText(values)}`;
		case "contains":
			return `${minus}${key}:${quote(leaf.value ?? "")}`;
		case "starts_with":
			return `${minus}${key}:${quote(`${leaf.value ?? ""}*`)}`;
		case "ends_with":
			return `${minus}${key}:${quote(`*${leaf.value ?? ""}`)}`;
		case "like":
			return `${minus}${key}:${quote((leaf.value ?? "").replace(/%/g, "*"))}`;
		case "gt":
			return `${minus}${key}>${quote(leaf.value ?? "")}`;
		case "gte":
			return `${minus}${key}>=${quote(leaf.value ?? "")}`;
		case "lt":
			return `${minus}${key}<${quote(leaf.value ?? "")}`;
		case "lte":
			return `${minus}${key}<=${quote(leaf.value ?? "")}`;
		case "within":
			return `${minus}${key}:${leaf.value ?? ""}`;
		case "is_latest":
			return `${minus}${key}:newest`;
		case "is_empty":
			return `${minus}${key}:empty`;
		case "is_not_empty":
			return `${leaf.negate ? "" : "-"}${key}:empty`;
		default:
			return `${minus}${key}:${quote(leaf.value ?? values.join(", "))}`;
	}
}

function nodeText(node: Node, fields: SmartField[], nested: boolean): string {
	if (isLeaf(node)) return leafText(node, fields);
	if ("not" in node) {
		const inner = node.not;
		const text = nodeText(inner, fields, true);
		return isLeaf(inner) ||
			rangeOf(inner) ||
			(!("all" in inner) && !("any" in inner))
			? `-${text}`
			: `-${text.startsWith("(") ? text : `(${text})`}`;
	}
	if (node.search !== undefined) return node.search;
	const range = rangeOf(node);
	if (range) {
		return `${keyFor(range.field, fields)}:${quote(range.from)}..${quote(range.to)}`;
	}
	if ("all" in node) {
		const text = node.all.map((n) => nodeText(n, fields, true)).join(" ");
		return nested ? `(${text})` : text;
	}
	const text = node.any.map((n) => nodeText(n, fields, true)).join(" OR ");
	return `(${text})`;
}

// The text for a query, which reads back to the same tree.
export function queryText(query: Query, fields: SmartField[]): string {
	return query.all.map((node) => nodeText(node, fields, false)).join(" ");
}

// The text for one condition.
export function conditionText(node: Node, fields: SmartField[]): string {
	return nodeText(node, fields, false);
}

// --- Saying it in words ---------------------------------------------------------

function labelFor(name: string, fields: SmartField[]): string {
	return fields.find((f) => f.name === name)?.label ?? name;
}

function listWords(values: string[], joiner: "or" | "and"): string {
	if (values.length <= 1) return values[0] ?? "";
	return `${values.slice(0, -1).join(", ")} ${joiner} ${values[values.length - 1]}`;
}

const compareWords: Record<string, [string, string]> = {
	gt: ["is over", "is after"],
	gte: ["is at least", "is on or after"],
	lt: ["is under", "is before"],
	lte: ["is at most", "is on or before"],
};

function leafWords(leaf: Leaf, fields: SmartField[]): string {
	const field = fields.find((f) => f.name === leaf.field);
	const label = field?.label ?? leaf.field;
	const dated = field?.kind === "date";
	const values =
		leaf.values ?? (leaf.value !== undefined ? [leaf.value] : []);
	const not = leaf.negate === true;
	switch (leaf.op) {
		case "eq":
			return `${label} ${not ? "is not" : "is"} ${listWords(values, not ? "and" : "or")}`;
		case "neq":
			return `${label} ${not ? "is" : "is not"} ${listWords(values, not ? "or" : "and")}`;
		case "has_item":
			return `${label} ${not ? "does not include" : "includes"} ${listWords(values, not ? "and" : "or")}`;
		case "contains":
			return `${label} ${not ? "does not contain" : "contains"} "${leaf.value ?? ""}"`;
		case "starts_with":
			return `${label} ${not ? "does not start with" : "starts with"} "${leaf.value ?? ""}"`;
		case "ends_with":
			return `${label} ${not ? "does not end with" : "ends with"} "${leaf.value ?? ""}"`;
		case "like":
			return `${label} ${not ? "does not match" : "matches"} "${(leaf.value ?? "").replace(/%/g, "*")}"`;
		case "within": {
			const period = parsePeriod(leaf.value ?? "");
			return `${label} ${not ? "is not in" : "is in"} ${period ? periodWords(period) : leaf.value}`;
		}
		case "is_latest":
			return `${label} ${not ? "is not" : "is"} the newest`;
		case "is_empty":
			return `${label} ${not ? "is not blank" : "is blank"}`;
		case "is_not_empty":
			return `${label} ${not ? "is blank" : "is not blank"}`;
		default: {
			const words = compareWords[leaf.op];
			if (words) {
				const phrase = words[dated ? 1 : 0];
				return not
					? `${label} does not ${phrase.replace(/^is /, "be ")} ${leaf.value ?? ""}`
					: `${label} ${phrase} ${leaf.value ?? ""}`;
			}
			return `${label} ${leaf.op} ${values.join(", ")}`;
		}
	}
}

function nodeWords(node: Node, fields: SmartField[]): string {
	if (isLeaf(node)) return leafWords(node, fields);
	if ("not" in node) return `not (${nodeWords(node.not, fields)})`;
	if (node.search !== undefined) {
		return `${"all" in node && node.all.length > 1 ? "every word of" : ""} "${node.search.replace(/^"|"$/g, "")}" is found`.trim();
	}
	const range = rangeOf(node);
	if (range) {
		const dated =
			fields.find((f) => f.name === range.field)?.kind === "date";
		return dated
			? `${labelFor(range.field, fields)} is from ${range.from} to ${range.to}`
			: `${labelFor(range.field, fields)} is between ${range.from} and ${range.to}`;
	}
	if ("all" in node) {
		return listWords(
			node.all.map((n) => nodeWords(n, fields)),
			"and",
		);
	}
	return `either ${node.any.map((n) => nodeWords(n, fields)).join(" or ")}`;
}

// The query as a sentence: "Sales Owners includes Ann Lee, and
// Opportunity is over 500000".
export function describeQuery(query: Query, fields: SmartField[]): string {
	const parts = query.all.map((node) => nodeWords(node, fields));
	if (parts.length === 0) return "";
	const sentence =
		parts.length === 1
			? parts[0]
			: `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
	return sentence[0].toUpperCase() + sentence.slice(1);
}

// One condition in words, for a chip's tooltip and for page descriptions.
export function describeCondition(node: Node, fields: SmartField[]): string {
	const text = nodeWords(node, fields);
	return text[0]?.toUpperCase() + text.slice(1);
}

// What a chip shows: the field and its value, short.
export function chipParts(
	node: Node,
	fields: SmartField[],
): { label: string; value: string; negated: boolean; field: string | null } {
	if (isLeaf(node)) {
		const field = fields.find((f) => f.name === node.field);
		const label = field?.label ?? node.field;
		const values =
			node.values ?? (node.value !== undefined ? [node.value] : []);
		const shown =
			values.length > 2
				? `${values.slice(0, 2).join(", ")} +${values.length - 2}`
				: values.join(", ");
		const negated =
			(node.negate === true) !==
			(node.op === "neq" || node.op === "is_not_empty");
		const value =
			node.op === "is_latest"
				? "Newest"
				: node.op === "is_empty" || node.op === "is_not_empty"
					? "Blank"
					: node.op === "within"
						? (() => {
								const period = parsePeriod(node.value ?? "");
								const words = period
									? periodWords(period)
									: (node.value ?? "");
								return words[0].toUpperCase() + words.slice(1);
							})()
						: node.op === "contains"
							? `contains ${shown}`
							: node.op === "starts_with"
								? `${shown}…`
								: node.op === "ends_with"
									? `…${shown}`
									: node.op === "like"
										? shown.replace(/%/g, "*")
										: node.op in compareWords
											? `${{ gt: ">", gte: "≥", lt: "<", lte: "≤" }[node.op]} ${shown}`
											: shown;
		return { label, value, negated, field: node.field };
	}
	if ("not" in node) {
		const inner = chipParts(node.not, fields);
		return { ...inner, negated: !inner.negated };
	}
	if (node.search !== undefined) {
		return {
			label: "Search",
			value: node.search,
			negated: false,
			field: null,
		};
	}
	const range = rangeOf(node);
	if (range) {
		return {
			label: labelFor(range.field, fields),
			value: `${range.from} to ${range.to}`,
			negated: false,
			field: range.field,
		};
	}
	const fieldsIn = new Set(fieldsOf(node));
	const label =
		fieldsIn.size === 1
			? labelFor([...fieldsIn][0], fields)
			: "any" in node
				? "Any of"
				: "All of";
	return {
		label,
		value: nodeWords(node, fields),
		negated: false,
		field: fieldsIn.size === 1 ? [...fieldsIn][0] : null,
	};
}

// --- Working with conditions --------------------------------------------------

// Every field a node reads.
export function fieldsOf(node: Node): string[] {
	if (isLeaf(node)) return [node.field];
	if ("not" in node) return fieldsOf(node.not);
	return ("all" in node ? node.all : node.any).flatMap(fieldsOf);
}

// The single condition on a field that a picker edits: a top-level leaf, a
// range, or an OR of values on that field. Null when the field is not
// conditioned that simply.
export function simpleIndexFor(query: Query, field: string): number {
	return query.all.findIndex((node) => {
		if (isLeaf(node)) return node.field === field;
		if ("not" in node) return isLeaf(node.not) && node.not.field === field;
		if ("search" in node && node.search !== undefined) return false;
		if (rangeOf(node)?.field === field) return true;
		return false;
	});
}

// Puts a condition on a field in place of whatever simple condition the
// field had, or adds it at the end. Null removes it.
export function setCondition(
	query: Query,
	field: string,
	node: Node | null,
): Query {
	const index = simpleIndexFor(query, field);
	const all = [...query.all];
	if (index >= 0) {
		if (node) all[index] = node;
		else all.splice(index, 1);
	} else if (node) {
		all.push(node);
	}
	return { all };
}

export function removeAt(query: Query, index: number): Query {
	return { all: query.all.filter((_, i) => i !== index) };
}

export function replaceAt(query: Query, index: number, node: Node): Query {
	return { all: query.all.map((n, i) => (i === index ? node : n)) };
}

// The opposite of a condition, written as simply as it can be.
export function negateNode(node: Node): Node {
	if (isLeaf(node) && !node.negate) {
		if (node.op === "is_empty") return { ...node, op: "is_not_empty" };
		if (node.op === "is_not_empty") return { ...node, op: "is_empty" };
	}
	if (isLeaf(node)) {
		const { negate, ...rest } = node;
		return negate ? rest : { ...rest, negate: true };
	}
	if ("not" in node) return node.not;
	return { not: node };
}

// Two chips as one, either of them holding.
export function joinAsAny(query: Query, a: number, b: number): Query {
	if (a === b || !query.all[a] || !query.all[b]) return query;
	const pick = (node: Node) =>
		"any" in node && node.search === undefined ? node.any : [node];
	const joined: Node = {
		any: [...pick(query.all[a]), ...pick(query.all[b])],
	};
	const all = query.all.filter((_, i) => i !== b);
	all[a < b ? a : a - 1] = joined;
	return { all };
}

// An OR chip split back into its parts.
export function splitAny(query: Query, index: number): Query {
	const node = query.all[index];
	if (!node || !("any" in node) || node.search !== undefined) return query;
	const all = [...query.all];
	all.splice(index, 1, ...node.any);
	return { all };
}

// --- Checking a stored tree -------------------------------------------------------

// A tree read back from storage or a link, kept only where it is the shape
// this writes, so a damaged value cannot reach the query layer.
export function asQuery(raw: unknown): Query | null {
	const node = (value: unknown, depth: number): Node | null => {
		if (depth > 8 || !value || typeof value !== "object") return null;
		const o = value as Record<string, unknown>;
		if (typeof o.field === "string" && typeof o.op === "string") {
			const out: Leaf = { field: o.field, op: o.op };
			if (typeof o.value === "string") out.value = o.value;
			if (Array.isArray(o.values)) {
				out.values = o.values.filter(
					(v): v is string => typeof v === "string",
				);
			}
			if (o.negate === true) out.negate = true;
			return out;
		}
		if ("not" in o) {
			const inner = node(o.not, depth + 1);
			return inner ? { not: inner } : null;
		}
		for (const key of ["all", "any"] as const) {
			if (Array.isArray(o[key])) {
				const items = (o[key] as unknown[])
					.map((v) => node(v, depth + 1))
					.filter((n): n is Node => n !== null);
				if (items.length === 0) return null;
				const search =
					typeof o.search === "string" ? { search: o.search } : {};
				return key === "all"
					? { all: items, ...search }
					: { any: items, ...search };
			}
		}
		return null;
	};
	if (!raw || typeof raw !== "object") return null;
	const all = (raw as { all?: unknown }).all;
	if (!Array.isArray(all)) return null;
	return {
		all: all.map((v) => node(v, 1)).filter((n): n is Node => n !== null),
	};
}

// --- Where the caret is ------------------------------------------------------------

export interface CaretToken {
	from: number;
	to: number;
	negate: boolean;
	// Set once the reader has typed a key and an operator.
	key: string | null;
	op: string | null;
	// What is typed after the operator, or the whole word without one.
	partial: string;
}

// The term the caret sits in, which suggestions complete.
export function tokenAt(text: string, caret: number): CaretToken {
	let from = caret;
	let inQuote = false;
	for (let i = 0; i < caret; i++) if (text[i] === '"') inQuote = !inQuote;
	while (from > 0) {
		const c = text[from - 1];
		if (!inQuote && (isSpace(c) || c === "(" || c === ")")) break;
		if (c === '"') {
			// Keep walking through a quoted part.
			const open = text.lastIndexOf('"', from - 2);
			if (open < 0) break;
			from = open;
			continue;
		}
		from--;
	}
	let to = caret;
	while (to < text.length && !isSpace(text[to]) && text[to] !== ")") to++;
	let term = text.slice(from, to);
	let negate = false;
	if (/^[-!][^\s(]/.test(term)) {
		negate = true;
		term = term.slice(1);
	}
	const match =
		/^("(?:[^"\\]|\\.)*"|[^:=<>!"]+)(>=|<=|!=|!:|[:=<>])(.*)$/.exec(term);
	if (!match) {
		return {
			from,
			to,
			negate,
			key: null,
			op: null,
			partial: term.replace(/^"/, ""),
		};
	}
	return {
		from,
		to,
		negate,
		key: match[1].replace(/^"|"$/g, ""),
		op: match[2],
		partial: match[3].replace(/^\(|^"/, ""),
	};
}

// The text with the caret's term replaced, and where the caret goes after it.
export function replaceToken(
	text: string,
	token: CaretToken,
	replacement: string,
): { text: string; caret: number } {
	const before = text.slice(0, token.from);
	const after = text.slice(token.to);
	const spacer =
		after.startsWith(" ") ||
		replacement.endsWith(":") ||
		replacement.endsWith("=")
			? ""
			: " ";
	const next = `${before}${replacement}${spacer}${after.replace(/^ /, "")}`;
	return {
		text: next,
		caret: before.length + replacement.length + spacer.length,
	};
}

// A value as it is written after an operator.
export function writeValue(value: string): string {
	return quote(value);
}

// --- Fields from a source ----------------------------------------------------------

interface SourceFieldLike {
	name: string;
	displayName?: string | null;
	dataType: string | null;
	formatHint: string | null;
	folder?: string | null;
}

// What a field holds, from its type, falling back to its format and then its
// name where a metric view reports no type.
function kindOf(field: SourceFieldLike, measure: boolean): SmartKind {
	if (measure) return "number";
	const kind = columnKind(field.dataType, false);
	if (field.dataType) return kind;
	if (field.formatHint === "date") return "date";
	if (
		["integer", "decimal", "currency", "percent"].includes(
			field.formatHint ?? "",
		)
	) {
		return "number";
	}
	return "text";
}

// A source's dimensions and measures as fields a query can name.
export function smartFieldsOf(
	source:
		| { dimensions: SourceFieldLike[]; measures: SourceFieldLike[] }
		| null
		| undefined,
	aliases = "",
): SmartField[] {
	if (!source) return [];
	const plain = [
		...source.dimensions.map((f) => ({ f, measure: false })),
		...source.measures.map((f) => ({ f, measure: true })),
	].map(({ f, measure }) => ({
		name: f.name,
		label: f.displayName || f.name,
		kind: kindOf(f, measure),
		measure,
		list: f.formatHint === "list",
		folder: f.folder ?? null,
	}));
	return withAliases(plain, aliases);
}

// The fields plain words look in when the author chose none: the ones that
// name or identify something, which is what people type.
export function defaultSearchFields(fields: SmartField[]): string[] {
	const text = fields.filter((f) => !f.measure && f.kind === "text");
	const naming = text.filter((f) =>
		/name|number|\bid\b|code|title/i.test(f.label),
	);
	return (naming.length > 0 ? naming : text).slice(0, 8).map((f) => f.name);
}
