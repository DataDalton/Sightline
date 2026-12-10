import assert from "node:assert/strict";
import { test } from "node:test";
import { formatHintFor, listSeparatorIn, listSeparatorOf } from "./formatHint";

test("a measure counted by its expression is a whole number", () => {
	assert.equal(
		formatHintFor("Active Members", "measure", "COUNT(DISTINCT member_id)"),
		"integer",
	);
	assert.equal(formatHintFor("Rows", "measure", " count(*)"), "integer");
});

test("the name still decides before the expression", () => {
	assert.equal(
		formatHintFor("Member Pct", "measure", "COUNT(*) / 2"),
		"percent",
	);
	assert.equal(
		formatHintFor("Average Size", "measure", "AVG(size)"),
		"decimal",
	);
	assert.equal(formatHintFor("Average Size", "measure"), "decimal");
});

test("a dimension described as separated by semicolons is a list", () => {
	assert.equal(
		formatHintFor(
			"Sales Reps",
			"dimension",
			"REPS",
			"The reps covering the account, separated by semicolons",
		),
		"list",
	);
	assert.equal(
		formatHintFor(
			"Owners",
			"dimension",
			"concat_ws('; ', owner_a, owner_b)",
		),
		"list",
	);
	assert.equal(
		formatHintFor("Region", "dimension", "REGION", "Sales region"),
		"text",
	);
	assert.equal(
		formatHintFor(
			"Total",
			"measure",
			"SUM(x)",
			"Items separated by semicolons",
		),
		"decimal",
	);
});

test("a list's separator is read from how its definition describes it", () => {
	assert.equal(listSeparatorIn("Owners, separated by semicolons"), ";");
	assert.equal(listSeparatorIn("Owners, separated by a comma"), ",");
	assert.equal(listSeparatorIn("Comma-separated owner names"), ",");
	assert.equal(listSeparatorIn("Codes delimited by pipes"), "|");
	assert.equal(listSeparatorIn("Codes separated by spaces"), " ");
	assert.equal(
		listSeparatorIn("One owner per line, separated by new lines"),
		"\n",
	);
	assert.equal(listSeparatorIn("Sales split by quarter"), null);
	assert.equal(listSeparatorIn("Sales region"), null);
});

test("a list's separator is read from the expression joining it", () => {
	assert.equal(listSeparatorIn(null, "concat_ws('; ', a, b)"), ";");
	assert.equal(listSeparatorIn(null, "concat_ws(', ', a, b)"), ",");
	assert.equal(
		listSeparatorIn(null, "array_join(collect_set(x), ' | ')"),
		"|",
	);
	assert.equal(listSeparatorIn(null, "concat_ws(' ', a, b)"), " ");
	assert.equal(listSeparatorIn(null, "concat_ws('\\n', a, b)"), "\n");
	assert.equal(listSeparatorIn(null, "concat_ws(' - ', a, b)"), null);
});

test("an unknown stored separator reads as a semicolon", () => {
	assert.equal(listSeparatorOf(null), ";");
	assert.equal(listSeparatorOf("%"), ";");
	assert.equal(listSeparatorOf("|"), "|");
});
