"use client";

import { useEffect, useMemo, useState } from "react";
import { useValuePages } from "../hooks/useValuePages";
import { DatePicker } from "../components/shared/DatePicker";
import { formatCompact } from "../../lib/format";
import { parseAmount } from "../../lib/query/searchText";
import {
	isLeaf,
	type Leaf,
	type Node,
	type SmartField,
} from "../../lib/query/smartQuery";
import filterStyles from "./Filters.module.css";
import styles from "./SmartFilter.module.css";

// The control for one field in the smart filter, the way a reader sets a
// condition without typing a query: a checklist of values for text, a pair of
// bounds for a number, periods and a calendar for a date. Gives back the
// condition, or null to clear it.

interface PickerProps {
	field: SmartField;
	// The simple condition the field holds now, if any.
	node: Node | null;
	sourceKey: string;
	// Everything else on the page, so the values offered are the ones the
	// other conditions leave.
	filters: unknown[];
	countMeasure: string | null;
	countHint: string;
	onChange: (node: Node | null) => void;
	close: () => void;
}

// A measure is an amount, so it is cut with a comparison. A dimension holding
// numbers, such as a year or a tier, is usually picked from, and sometimes
// cut, so it offers both and opens on its values.
export function SmartFilterPicker(props: PickerProps) {
	if (props.field.measure) return <NumberPicker {...props} />;
	if (props.field.kind === "date") return <DatePickerPanel {...props} />;
	if (props.field.kind === "number")
		return <NumberDimensionPicker {...props} />;
	return <ValuePicker {...props} />;
}

// Whether a condition is a comparison rather than a list of values.
function isComparison(node: Node | null): boolean {
	if (!node) return false;
	if (isLeaf(node)) return ["gt", "gte", "lt", "lte"].includes(node.op);
	return "all" in node && readBounds(node).bound === "between";
}

function NumberDimensionPicker(props: PickerProps) {
	const [mode, setMode] = useState<"values" | "compare">(
		isComparison(props.node) ? "compare" : "values",
	);
	return (
		<div className={styles.pickerStack}>
			<div className={styles.pickerTabs} role="tablist">
				{(
					[
						["values", "Pick values"],
						["compare", "Compare"],
					] as const
				).map(([value, label]) => (
					<button
						key={value}
						type="button"
						role="tab"
						aria-selected={mode === value}
						className={`${styles.pickerTab} ${
							mode === value ? styles.pickerTabOn : ""
						}`}
						onClick={() => setMode(value)}
					>
						{label}
					</button>
				))}
			</div>
			{mode === "values" ? (
				<ValuePicker
					{...props}
					node={isComparison(props.node) ? null : props.node}
				/>
			) : (
				<NumberPicker
					{...props}
					node={isComparison(props.node) ? props.node : null}
				/>
			)}
		</div>
	);
}

const Tick = () => (
	<svg
		width="9"
		height="9"
		viewBox="0 0 16 16"
		fill="none"
		aria-hidden="true"
	>
		<path
			d="M3 8.5l3.5 3.5L13 5"
			stroke="currentColor"
			strokeWidth="2.5"
			strokeLinecap="round"
			strokeLinejoin="round"
		/>
	</svg>
);

// --- Text: pick values ---------------------------------------------------------

function ValuePicker({
	field,
	node,
	sourceKey,
	filters,
	countMeasure,
	countHint,
	onChange,
	close,
}: PickerProps) {
	const leaf = node && isLeaf(node) ? node : null;
	const picked =
		leaf &&
		(leaf.op === "eq" || leaf.op === "has_item" || leaf.op === "neq")
			? (leaf.values ?? [])
			: [];
	const excluding =
		leaf !== null && (leaf.op === "neq") !== (leaf.negate === true);
	const [search, setSearch] = useState("");
	const [debounced, setDebounced] = useState("");
	const [text, setText] = useState(
		leaf?.op === "contains" ? (leaf.value ?? "") : "",
	);

	useEffect(() => {
		const timer = setTimeout(() => setDebounced(search), 250);
		return () => clearTimeout(timer);
	}, [search]);

	const { values, counts, more, loading, error, sentinelRef } = useValuePages(
		{
			sourceKey,
			field: field.name,
			search: debounced,
			filters,
			countMeasure,
		},
	);

	// Chosen values stay listed when a search would hide them, so a reader
	// can always see and undo a choice.
	const listed = useMemo(() => {
		const shown = new Set(values);
		return [...picked.filter((v) => !shown.has(v)), ...values];
	}, [values, picked]);

	const write = (next: string[], exclude: boolean) => {
		if (next.length === 0) {
			onChange(null);
			return;
		}
		const base: Leaf = {
			field: field.name,
			op: field.list ? "has_item" : "eq",
			values: next,
		};
		onChange(exclude ? { ...base, negate: true } : base);
	};

	const toggle = (value: string) =>
		write(
			picked.includes(value)
				? picked.filter((v) => v !== value)
				: [...picked, value],
			excluding,
		);

	const blank = leaf?.op === "is_empty" || leaf?.op === "is_not_empty";

	return (
		<>
			<div
				className={filterStyles.segmented}
				role="group"
				aria-label="Match"
			>
				{[
					{ on: false, label: field.list ? "Includes" : "Is" },
					{ on: true, label: field.list ? "Leaves out" : "Is not" },
				].map((choice) => (
					<button
						key={choice.label}
						type="button"
						className={`${filterStyles.segment} ${
							excluding === choice.on
								? filterStyles.segmentOn
								: ""
						}`}
						aria-pressed={excluding === choice.on}
						onClick={() =>
							picked.length > 0 && write(picked, choice.on)
						}
					>
						{choice.label}
					</button>
				))}
			</div>

			<input
				type="text"
				className={filterStyles.input}
				placeholder={`Search ${field.label.toLowerCase()}`}
				value={search}
				autoFocus
				onChange={(e) => setSearch(e.target.value)}
			/>

			{error ? (
				<div className={filterStyles.state}>{error}</div>
			) : loading && listed.length === 0 ? (
				<div className={filterStyles.state}>Loading values</div>
			) : listed.length === 0 ? (
				<div className={filterStyles.state}>No matching values</div>
			) : (
				<div
					className={filterStyles.list}
					role="listbox"
					aria-multiselectable="true"
				>
					{listed.map((value) => {
						const on = picked.includes(value);
						const at = values.indexOf(value);
						const count = at >= 0 ? counts?.[at] : null;
						return (
							<button
								key={value}
								type="button"
								role="option"
								aria-selected={on}
								className={filterStyles.option}
								onClick={() => toggle(value)}
							>
								<span
									className={`${filterStyles.checkbox} ${
										on ? filterStyles.checked : ""
									}`}
									aria-hidden="true"
								>
									<Tick />
								</span>
								<span className={filterStyles.optionLabel}>
									{value}
								</span>
								{count !== null && count !== undefined && (
									<span className={styles.count}>
										{formatCompact(
											count,
											countHint as never,
										)}
									</span>
								)}
							</button>
						);
					})}
					{more && (
						<div
							ref={sentinelRef}
							className={filterStyles.more}
							role="status"
						>
							{loading ? "Loading more" : "Scroll for more"}
						</div>
					)}
				</div>
			)}

			<form
				className={styles.pickerRow}
				onSubmit={(e) => {
					e.preventDefault();
					const value = text.trim();
					onChange(
						value
							? { field: field.name, op: "contains", value }
							: null,
					);
					close();
				}}
			>
				<input
					type="text"
					className={filterStyles.input}
					placeholder="Or any containing text"
					value={text}
					onChange={(e) => setText(e.target.value)}
				/>
				<button type="submit" className={styles.pickerApply}>
					Apply
				</button>
			</form>

			<div className={styles.pickerRow}>
				<button
					type="button"
					className={`${styles.pickerQuiet} ${
						blank && leaf?.op === "is_empty"
							? styles.pickerQuietOn
							: ""
					}`}
					onClick={() => {
						onChange({ field: field.name, op: "is_empty" });
						close();
					}}
				>
					Blank
				</button>
				<button
					type="button"
					className={`${styles.pickerQuiet} ${
						blank && leaf?.op === "is_not_empty"
							? styles.pickerQuietOn
							: ""
					}`}
					onClick={() => {
						onChange({ field: field.name, op: "is_not_empty" });
						close();
					}}
				>
					Not blank
				</button>
				<span className={styles.pickerSpacer} />
				{node && (
					<button
						type="button"
						className={styles.pickerQuiet}
						onClick={() => {
							onChange(null);
							close();
						}}
					>
						Clear
					</button>
				)}
			</div>
		</>
	);
}

// --- Numbers: bounds ---------------------------------------------------------

type Bound = "between" | "gt" | "gte" | "lt" | "lte" | "eq";

const boundLabels: Record<Bound, string> = {
	between: "Between",
	gte: "At least",
	gt: "Over",
	lte: "At most",
	lt: "Under",
	eq: "Exactly",
};

// The bounds a condition already holds, to open the picker on.
function readBounds(node: Node | null): {
	bound: Bound;
	low: string;
	high: string;
} {
	if (node && !isLeaf(node) && "all" in node && node.all.length === 2) {
		const [a, b] = node.all;
		if (isLeaf(a) && isLeaf(b) && a.op === "gte" && b.op === "lte") {
			return {
				bound: "between",
				low: a.value ?? "",
				high: b.value ?? "",
			};
		}
	}
	if (node && isLeaf(node) && !node.negate) {
		if (node.op === "eq") {
			return { bound: "eq", low: node.values?.[0] ?? "", high: "" };
		}
		if (["gt", "gte", "lt", "lte"].includes(node.op)) {
			return { bound: node.op as Bound, low: node.value ?? "", high: "" };
		}
	}
	return { bound: "between", low: "", high: "" };
}

function NumberPicker({ field, node, onChange, close }: PickerProps) {
	const start = readBounds(node);
	const [bound, setBound] = useState<Bound>(start.bound);
	const [low, setLow] = useState(start.low);
	const [high, setHigh] = useState(start.high);
	const lowNumber = parseAmount(low);
	const highNumber = parseAmount(high);
	const bad =
		(low.trim() !== "" && lowNumber === null) ||
		(bound === "between" && high.trim() !== "" && highNumber === null);

	const apply = () => {
		const name = field.name;
		if (bound === "between") {
			const parts: Leaf[] = [];
			if (lowNumber !== null) {
				parts.push({
					field: name,
					op: "gte",
					value: String(lowNumber),
				});
			}
			if (highNumber !== null) {
				parts.push({
					field: name,
					op: "lte",
					value: String(highNumber),
				});
			}
			onChange(
				parts.length === 0
					? null
					: parts.length === 1
						? parts[0]
						: { all: parts },
			);
		} else if (lowNumber === null) {
			onChange(null);
		} else if (bound === "eq") {
			onChange({ field: name, op: "eq", values: [String(lowNumber)] });
		} else {
			onChange({ field: name, op: bound, value: String(lowNumber) });
		}
		close();
	};

	return (
		<form
			className={styles.pickerStack}
			onSubmit={(e) => {
				e.preventDefault();
				if (!bad) apply();
			}}
		>
			<div
				className={filterStyles.segmented}
				role="group"
				aria-label="Compare"
			>
				{(Object.keys(boundLabels) as Bound[]).map((b) => (
					<button
						key={b}
						type="button"
						className={`${filterStyles.segment} ${filterStyles.presetSegment} ${
							bound === b ? filterStyles.segmentOn : ""
						}`}
						aria-pressed={bound === b}
						onClick={() => setBound(b)}
					>
						{boundLabels[b]}
					</button>
				))}
			</div>
			<div className={styles.pickerRow}>
				<input
					type="text"
					inputMode="decimal"
					className={filterStyles.input}
					placeholder={
						bound === "between" ? "From" : "Amount, such as 500k"
					}
					value={low}
					autoFocus
					aria-label={
						bound === "between" ? "From" : boundLabels[bound]
					}
					onChange={(e) => setLow(e.target.value)}
				/>
				{bound === "between" && (
					<>
						<span className={filterStyles.rangeDash}>to</span>
						<input
							type="text"
							inputMode="decimal"
							className={filterStyles.input}
							placeholder="To"
							value={high}
							aria-label="To"
							onChange={(e) => setHigh(e.target.value)}
						/>
					</>
				)}
			</div>
			{bad && (
				<div className={filterStyles.hint}>
					Write a number, such as 2500 or 1.5m
				</div>
			)}
			<div className={styles.pickerRow}>
				{!field.measure && (
					<button
						type="button"
						className={styles.pickerQuiet}
						onClick={() => {
							onChange({ field: field.name, op: "is_latest" });
							close();
						}}
					>
						Newest
					</button>
				)}
				<span className={styles.pickerSpacer} />
				{node && (
					<button
						type="button"
						className={styles.pickerQuiet}
						onClick={() => {
							onChange(null);
							close();
						}}
					>
						Clear
					</button>
				)}
				<button
					type="submit"
					className={styles.pickerApply}
					disabled={bad}
				>
					Apply
				</button>
			</div>
		</form>
	);
}

// --- Dates: periods and a calendar ------------------------------------------------

// Grouped the way people reach for them: a window that rolls with the day,
// the current period so far, and the whole period before it.
const periodGroups: {
	label: string;
	periods: { value: string; label: string }[];
}[] = [
	{
		label: "Rolling",
		periods: [
			{ value: "last7d", label: "7 days" },
			{ value: "last30d", label: "30 days" },
			{ value: "last90d", label: "90 days" },
			{ value: "last12m", label: "12 months" },
		],
	},
	{
		label: "To date",
		periods: [
			{ value: "mtd", label: "Month" },
			{ value: "qtd", label: "Quarter" },
			{ value: "ytd", label: "Year" },
		],
	},
	{
		label: "Previous",
		periods: [
			{ value: "lastmonth", label: "Month" },
			{ value: "lastquarter", label: "Quarter" },
			{ value: "lastyear", label: "Year" },
		],
	},
];

function DatePickerPanel({ field, node, onChange, close }: PickerProps) {
	const start = readBounds(node);
	const within =
		node && isLeaf(node) && node.op === "within" ? node.value : null;
	const [from, setFrom] = useState(
		start.bound === "between" || start.bound === "gte" ? start.low : "",
	);
	const [to, setTo] = useState(
		start.bound === "between"
			? start.high
			: start.bound === "lte"
				? start.low
				: "",
	);

	const applyRange = () => {
		const parts: Leaf[] = [];
		if (from) parts.push({ field: field.name, op: "gte", value: from });
		if (to) parts.push({ field: field.name, op: "lte", value: to });
		onChange(
			parts.length === 0
				? null
				: parts.length === 1
					? parts[0]
					: { all: parts },
		);
		close();
	};

	return (
		<div className={styles.pickerStack}>
			{periodGroups.map((group) => (
				<div
					key={group.label}
					className={styles.periodGroup}
					role="group"
					aria-label={group.label}
				>
					<span className={styles.periodLabel}>{group.label}</span>
					<div className={styles.periodChips}>
						{group.periods.map((period) => (
							<button
								key={period.value}
								type="button"
								className={`${styles.periodChip} ${
									within === period.value
										? styles.periodChipOn
										: ""
								}`}
								aria-pressed={within === period.value}
								onClick={() => {
									onChange({
										field: field.name,
										op: "within",
										value: period.value,
									});
									close();
								}}
							>
								{period.label}
							</button>
						))}
					</div>
				</div>
			))}
			<div className={styles.periodDivider} />
			<div className={styles.periodGroup}>
				<span className={styles.periodLabel}>Between</span>
				<div className={styles.dateRange}>
					<DatePicker
						value={from}
						onChange={setFrom}
						max={to || undefined}
						ariaLabel="From"
						placeholder="From"
					/>
					<span className={styles.dateArrow} aria-hidden="true">
						→
					</span>
					<DatePicker
						value={to}
						onChange={setTo}
						min={from || undefined}
						ariaLabel="To"
						placeholder="To"
					/>
				</div>
			</div>
			<div className={styles.pickerRow}>
				<button
					type="button"
					className={styles.pickerQuiet}
					onClick={() => {
						onChange({ field: field.name, op: "is_latest" });
						close();
					}}
				>
					Newest only
				</button>
				<span className={styles.pickerSpacer} />
				{node && (
					<button
						type="button"
						className={styles.pickerQuiet}
						onClick={() => {
							onChange(null);
							close();
						}}
					>
						Clear
					</button>
				)}
				<button
					type="button"
					className={styles.pickerApply}
					onClick={applyRange}
					disabled={!from && !to}
				>
					Apply range
				</button>
			</div>
		</div>
	);
}
