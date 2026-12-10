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
		/(?:separated|delimited|split) by (?:an? )?([a-z -]+)/i.exec(
			text,
		)?.[1] ?? /([a-z]+)[ -](?:separated|delimited)/i.exec(text)?.[1];
	if (words) {
		for (const [pattern, separator] of describedSeparators) {
			if (pattern.test(words)) return separator;
		}
	}
	const joined =
		/concat_ws\s*\(\s*'((?:[^'\\]|\\.)*)'/i.exec(expression ?? "") ??
		/array_join\s*\(.*,\s*'((?:[^'\\]|\\.)*)'\s*\)/i.exec(expression ?? "");
	return joined ? joinedWith(joined[1]) : null;
}

export function holdsList(
	description?: string | null,
	expression?: string | null,
): boolean {
	return listSeparatorIn(description, expression) !== null;
}

// A display hint so a measure renders as currency rather than a bare number.
// Inferred from the name, and for a measure from its expression where the name
// says nothing, since a count is a whole number whatever it is called. A
// dimension holding a list is marked as one before its name is read, since a
// list of sales reps is names and not an amount.
export function formatHintFor(
	name: string,
	kind: "dimension" | "measure",
	expression?: string | null,
	description?: string | null,
): string {
	if (kind === "dimension" && holdsList(description, expression)) {
		return "list";
	}
	const n = name.toLowerCase();
	if (n.endsWith(" pct") || n.includes("percent") || n.includes(" rate"))
		return "percent";
	if (
		n.includes("sales") ||
		n.includes("amount") ||
		n.includes("revenue") ||
		n.includes("due") ||
		n.includes("paid") ||
		n.includes("price") ||
		n.includes("cost") ||
		n.includes("margin") ||
		n.includes("freight") ||
		n.includes("exposure")
	)
		return "currency";
	if (n.includes("count") || n.includes("units")) return "integer";
	if (kind === "measure" && /^\s*count\s*\(/i.test(expression ?? ""))
		return "integer";
	if (kind === "dimension" && (n.includes("date") || n.endsWith(" start")))
		return "date";
	return kind === "measure" ? "decimal" : "text";
}
