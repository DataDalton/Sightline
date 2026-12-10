// What can separate the items of a list field. Stored as the character itself.
// Characters that mean something to LIKE, such as % and _, are left out, since
// an item is matched with LIKE between two separators.
export const listSeparators: { value: string; label: string }[] = [
	{ value: ";", label: "Semicolon" },
	{ value: ",", label: "Comma" },
	{ value: "|", label: "Pipe" },
	{ value: "/", label: "Slash" },
	{ value: "\n", label: "New line" },
	{ value: " ", label: "Space" },
];

const knownSeparators = new Set(listSeparators.map((s) => s.value));

// The separator a list field is read with. Anything not in the list above,
// including nothing stored, reads as a semicolon.
export function listSeparatorOf(stored: string | null | undefined): string {
	return stored && knownSeparators.has(stored) ? stored : ";";
}

const describedSeparators: [RegExp, string][] = [
	[/semicolon/i, ";"],
	[/\bcomma/i, ","],
	[/\bpipe|vertical bar/i, "|"],
	[/\bslash/i, "/"],
	[/new ?line|line break/i, "\n"],
	[/\bspace/i, " "],
];

// The separator a joining expression writes between items, such as the ", "
// in concat_ws(', ', a, b). Spaces around a separator are padding, and a
// separator of spaces alone is a space.
function joinedWith(literal: string): string | null {
	const value = literal.replace(/\\n/g, "\n");
	// Spaces only, since trim would also take away a new line.
	const trimmed = value.replace(/^ +| +$/g, "");
	const separator = trimmed === "" && value !== "" ? " " : trimmed;
	return knownSeparators.has(separator) ? separator : null;
}

// What separates the items of a dimension holding several items in one value,
// such as "Ann Lee; Bo Diaz", or null when it holds one. Read from the
// definition: the description saying the values are separated or delimited by
// a character, or the expression joining them with one.
export function listSeparatorIn(
	description?: string | null,
	expression?: string | null,
): string | null {
	// "separated by commas" names it after the verb and "comma-separated"
	// before it. The first is tried first, so "Codes delimited by pipes" does
	// not read "Codes" as the separator.
	const text = description ?? "";
	const words =
		/(?:separated|delimited|split) by (?:an? )?([a-z ,-]+)/i.exec(
			text,
		)?.[1] ?? /([a-z]+)[ -](?:separated|delimited)/i.exec(text)?.[1];
	// A phrase naming a colon or a dash, such as "a space, a colon, and a
	// space", joins two parts of one label rather than items of a list.
	if (words && !/\b(?:colon|dash|hyphen|tab)/i.test(words)) {
		for (const [pattern, separator] of describedSeparators) {
			if (pattern.test(words)) return separator;
		}
	}
	// concat_ws over separate columns, such as a first and last name, makes
	// one label. Only one over an array, such as collect_set(rep), is a list.
	const expr = expression ?? "";
	const overArray =
		/\b(?:collect_set|collect_list|array_\w+|sort_array|split)\s*\(/i.test(
			expr,
		);
	const joined =
		(overArray
			? /concat_ws\s*\(\s*'((?:[^'\\]|\\.)*)'/i.exec(expr)
			: null) ??
		/array_join\s*\(.*,\s*'((?:[^'\\]|\\.)*)'\s*\)/i.exec(expr);
	return joined ? joinedWith(joined[1]) : null;
}

// Whether a column's type holds text, such as string or varchar(40).
export function isTextType(dataType?: string | null): boolean {
	return /^(string|varchar|char|text)\b/i.test((dataType ?? "").trim());
}

export function holdsList(
	description?: string | null,
	expression?: string | null,
): boolean {
	return listSeparatorIn(description, expression) !== null;
}

// Column types the warehouse reports, read loosely so decimal(18,2) and
// timestamp_ntz count as their family.
const integerType = /^(bigint|int|integer|smallint|tinyint|long|short)\b/i;
const dateType = /^(date|timestamp)/i;
const booleanType = /^bool/i;

// A display hint so a figure renders as currency, a percentage, a whole number
// or a date rather than a bare number.
//
// The column's type decides first where it is known, since a name only hints:
// "Paid Invoices" is a count and "Paid Date" a date, though both say paid. A
// dimension holding a list is marked as one before anything else, and a
// dimension stored as text is never given a number format from its name, since
// "Sales Rep" holds names. An identifier such as "Payment ID" is text whatever
// its type, so it reads without thousands separators. After the type, the name
// decides, and for a measure the expression, since a count is a whole number
// whatever it is called.
export function formatHintFor(
	name: string,
	kind: "dimension" | "measure",
	expression?: string | null,
	description?: string | null,
	dataType?: string | null,
): string {
	if (kind === "dimension" && holdsList(description, expression)) {
		return "list";
	}
	const n = name.toLowerCase();
	const type = (dataType ?? "").trim();
	const datedName = n.includes("date") || n.endsWith(" start");
	const percentName =
		/\bpct\b/.test(n) || n.includes("percent") || n.includes(" rate");

	if (dateType.test(type)) return "date";
	if (booleanType.test(type)) return "text";
	if (kind === "dimension") {
		if (isTextType(type)) return datedName ? "date" : "text";
		if (/\b(id|number|code|key|year|tier|level|rank)$/.test(n))
			return "text";
	}
	if (percentName) return "percent";
	if (/\bratio\b/.test(n)) return "decimal";
	if (kind === "measure" && integerType.test(type)) return "integer";
	// A quantity of units or items, but not "business units", which names
	// the grouping a figure is split by.
	// An average of a quantity keeps its fraction.
	const averaged = /\b(mean|median|average|avg)\b/.test(n);
	const counted =
		!averaged &&
		(/\bcount\b/.test(n) ||
			/(?<!business )\bunits\b/.test(n) ||
			/\b(quantity|qty)\b/.test(n));
	if (counted) return "integer";

	if (
		/\bsales?\b/.test(n) ||
		n.includes("amount") ||
		n.includes("revenue") ||
		n.includes("due") ||
		n.includes("paid") ||
		n.includes("price") ||
		n.includes("cost") ||
		n.includes("margin") ||
		n.includes("freight") ||
		n.includes("exposure") ||
		n.includes("billed") ||
		n.includes("credit") ||
		n.includes("rebill") ||
		n.includes("accru") ||
		/\bar\b/.test(n)
	)
		return "currency";
	if (kind === "measure" && /^\s*count\s*\(/i.test(expression ?? ""))
		return "integer";
	if (kind === "dimension" && datedName) return "date";
	return kind === "measure" ? "decimal" : "text";
}
