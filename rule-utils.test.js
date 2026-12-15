const test = require("node:test");
const assert = require("node:assert/strict");

const {
	areStatesEqual,
	buildDynamicRules,
	exportRuleBackup,
	getRuleActionValidationError,
	getUrlFilterValidationError,
	isValidRuleId,
	mergeRules,
	normalizeRuleAction,
	normalizeRulePattern,
	normalizeState,
	parseRuleBackup,
	serializeState,
} = require("./rule-utils.js");

const redirect = {
	action: "redirect",
	patternType: "urlFilter",
	pattern: "||example.com/",
	enabled: true,
};
const allow = { ...redirect, action: "allow", enabled: false };

test("backups contain only portable rule fields and restore disabled exceptions", () => {
	const text = exportRuleBackup([
		{ ...redirect, id: 47, requestUrl: "https://example.com/private" },
		{ ...allow, id: 51 },
	]);
	assert.deepEqual(JSON.parse(text), { version: 1, rules: [redirect, allow] });
	const restored = mergeRules(normalizeState({}), parseRuleBackup(text));
	assert.deepEqual(restored.rules, [
		{ ...redirect, id: 1 },
		{ ...allow, id: 2 },
	]);
});

test("merging preserves local choices, ignores foreign ids and skips duplicate rows", () => {
	const local = { ...redirect, id: 3, enabled: false };
	const state = normalizeState({ rules: [local], nextRuleId: 12, isGlobalEnabled: false });
	const backup = {
		version: 1,
		isGlobalEnabled: true,
		nextRuleId: 999,
		rules: [
			{ ...redirect, pattern: " ||example.com/ " },
			{ ...allow, id: 3 },
			{ ...allow, enabled: true },
		],
	};
	const incoming = parseRuleBackup(JSON.stringify(backup));
	const merged = mergeRules(state, incoming);
	const expected = {
		rules: [local, { ...allow, id: 12 }],
		nextRuleId: 13,
		isGlobalEnabled: false,
	};
	assert.deepEqual(merged, expected);
	assert.deepEqual(mergeRules(merged, incoming), expected);
	assert.deepEqual(state.rules, [local]);
});

test("a rule's match type is part of its identity", () => {
	const plain = { ...redirect, pattern: "example" };
	const regex = { ...plain, patternType: "regexFilter" };
	const merged = mergeRules(normalizeState({}), [plain, regex]);
	assert.deepEqual(merged.rules, [
		{ ...plain, id: 1 },
		{ ...regex, id: 2 },
	]);
});

test("rejects malformed JSON, unknown versions and invalid backup structures", () => {
	for (const input of ["{", "null", "[]", '{"version":2,"rules":[]}', '{"version":1,"rules":{}}']) {
		assert.throws(() => parseRuleBackup(input), /JSON|备份/);
	}
});

test("rejects the entire backup and identifies the invalid row without echoing its contents", () => {
	for (const bad of [
		null,
		{},
		{ ...redirect, action: ["allow"] },
		{ ...redirect, action: "block" },
		{ ...redirect, enabled: "false" },
		{ ...redirect, patternType: "unknown" },
		{ ...redirect, pattern: 42 },
		{ ...redirect, pattern: "bad private pattern" },
	]) {
		assert.throws(
			() => parseRuleBackup(JSON.stringify({ version: 1, rules: [redirect, bad] })),
			(error) => error.message.includes("第 2 条") && !error.message.includes("private"),
		);
	}
});

test("normalize helpers trim values and validate rule actions", () => {
	assert.equal(normalizeRulePattern(undefined), "");
	assert.equal(normalizeRulePattern("  ||github.com/xxx/  "), "||github.com/xxx/");
	assert.equal(normalizeRuleAction("allow"), "allow");
	assert.equal(normalizeRuleAction("redirect"), "redirect");
	assert.equal(normalizeRuleAction("block"), "");
	assert.equal(getRuleActionValidationError("allow"), "");
	assert.equal(getRuleActionValidationError("block"), "无效的规则类型");
});

test("getUrlFilterValidationError rejects whitespace and non-ascii input", () => {
	assert.equal(getUrlFilterValidationError(""), "请输入 urlFilter 规则");
	assert.equal(getUrlFilterValidationError("||google .com/"), "urlFilter 规则中不能包含空白字符");
	assert.equal(getUrlFilterValidationError("百度"), "urlFilter 规则仅支持 ASCII 字符");
	assert.equal(getUrlFilterValidationError("||*google.com/"), "urlFilter 不能以 ||* 开头");
	assert.equal(getUrlFilterValidationError("||google.com/"), "");
});

test("rule ids only accept positive integers", () => {
	assert.equal(isValidRuleId(1), true);
	assert.equal(isValidRuleId(0), false);
	assert.equal(isValidRuleId(-1), false);
	assert.equal(isValidRuleId(1.5), false);
});

test("normalizeState keeps only valid unique rules and repairs nextRuleId", () => {
	const normalized = normalizeState({
		rules: [
			{
				id: 3,
				action: "redirect",
				patternType: "urlFilter",
				pattern: " ||google.com/ ",
				enabled: true,
			},
			{
				id: 3,
				action: "redirect",
				patternType: "urlFilter",
				pattern: "||duplicate.com/",
				enabled: true,
			},
			{
				id: 0,
				action: "redirect",
				patternType: "urlFilter",
				pattern: "||invalid-id.com/",
				enabled: true,
			},
			{
				id: 4,
				action: "redirect",
				patternType: "urlFilter",
				pattern: "bad input with spaces",
				enabled: true,
			},
			{
				id: 5,
				action: "block",
				patternType: "urlFilter",
				pattern: "||invalid-action.com/",
				enabled: true,
			},
			{
				id: 7,
				action: "allow",
				patternType: "urlFilter",
				pattern: "||github.com/xxx/yyy^",
				enabled: false,
			},
		],
		isGlobalEnabled: false,
		nextRuleId: 2,
	});

	assert.deepEqual(normalized, {
		rules: [
			{
				id: 3,
				action: "redirect",
				patternType: "urlFilter",
				pattern: "||google.com/",
				enabled: true,
			},
			{
				id: 7,
				action: "allow",
				patternType: "urlFilter",
				pattern: "||github.com/xxx/yyy^",
				enabled: false,
			},
		],
		isGlobalEnabled: false,
		nextRuleId: 8,
	});
});

test("normalizeState ignores legacy storage keys", () => {
	const normalized = normalizeState({
		blockedSites: [{ id: 1, urlFilter: "||google.com/", enabled: true }],
		isGlobalEnabled: false,
		nextSiteId: 5,
	});

	assert.deepEqual(normalized, {
		rules: [],
		isGlobalEnabled: false,
		nextRuleId: 1,
	});
});

test("normalizeState preserves the next rule id after all rules are removed", () => {
	assert.equal(normalizeState({ rules: [], nextRuleId: 17 }).nextRuleId, 17);
});

test("serializeState returns a detached plain-data copy", () => {
	const source = {
		rules: [
			{
				id: 1,
				action: "redirect",
				patternType: "urlFilter",
				pattern: "||google.com/",
				enabled: true,
			},
		],
		isGlobalEnabled: true,
		nextRuleId: 2,
	};

	const serialized = serializeState(source);
	serialized.rules[0].pattern = "changed";

	assert.equal(source.rules[0].pattern, "||google.com/");
});

test("areStatesEqual compares normalized state snapshots", () => {
	assert.equal(
		areStatesEqual(
			{
				rules: [
					{
						id: 1,
						action: "redirect",
						patternType: "urlFilter",
						pattern: "||google.com/",
						enabled: true,
					},
				],
				isGlobalEnabled: true,
				nextRuleId: 2,
			},
			{
				rules: [
					{
						id: 1,
						action: "redirect",
						patternType: "urlFilter",
						pattern: "||google.com/",
						enabled: true,
					},
				],
				isGlobalEnabled: true,
				nextRuleId: 2,
			},
		),
		true,
	);
	assert.equal(
		areStatesEqual(
			{
				rules: [
					{
						id: 1,
						action: "redirect",
						patternType: "urlFilter",
						pattern: "||google.com/",
						enabled: true,
					},
				],
				isGlobalEnabled: true,
				nextRuleId: 2,
			},
			{
				rules: [
					{
						id: 1,
						action: "allow",
						patternType: "urlFilter",
						pattern: "||google.com/",
						enabled: true,
					},
				],
				isGlobalEnabled: true,
				nextRuleId: 2,
			},
		),
		false,
	);
});

test("buildDynamicRules emits redirect and higher-priority allow rules", () => {
	const rules = buildDynamicRules({
		rules: [
			{
				id: 1,
				action: "redirect",
				patternType: "urlFilter",
				pattern: "||github.com/xxx/",
				enabled: true,
			},
			{
				id: 2,
				action: "allow",
				patternType: "urlFilter",
				pattern: "||github.com/xxx/yyy^",
				enabled: true,
			},
			{
				id: 3,
				action: "redirect",
				patternType: "urlFilter",
				pattern: "||disabled.com/",
				enabled: false,
			},
		],
		isGlobalEnabled: true,
		nextRuleId: 4,
	});

	assert.deepEqual(rules, [
		{
			id: 1,
			priority: 10,
			action: {
				type: "redirect",
				redirect: {
					extensionPath: "/blocked.html?ruleId=1",
				},
			},
			condition: {
				urlFilter: "||github.com/xxx/",
				resourceTypes: ["main_frame"],
			},
		},
		{
			id: 2,
			priority: 100,
			action: {
				type: "allow",
			},
			condition: {
				urlFilter: "||github.com/xxx/yyy^",
				resourceTypes: ["main_frame"],
			},
		},
	]);

	assert.deepEqual(
		buildDynamicRules({
			rules: [
				{
					id: 1,
					action: "redirect",
					patternType: "urlFilter",
					pattern: "||google.com/",
					enabled: true,
				},
			],
			isGlobalEnabled: false,
			nextRuleId: 2,
		}),
		[],
	);
});
