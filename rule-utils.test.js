const test = require("node:test");
const assert = require("node:assert/strict");

const {
	areStatesEqual,
	buildDynamicRules,
	getRuleActionValidationError,
	getUrlFilterValidationError,
	isValidRuleId,
	isValidSiteId,
	normalizeRuleAction,
	normalizeRulePattern,
	normalizeState,
	normalizeUrlFilter,
	serializeState,
} = require("./rule-utils.js");

test("normalize helpers trim values and validate rule actions", () => {
	assert.equal(normalizeUrlFilter("  ||google.com/  "), "||google.com/");
	assert.equal(normalizeRulePattern("  ||github.com/xxx/  "), "||github.com/xxx/");
	assert.equal(normalizeRuleAction("allow"), "allow");
	assert.equal(normalizeRuleAction("redirect"), "redirect");
	assert.equal(normalizeRuleAction("block"), "");
	assert.equal(getRuleActionValidationError("allow"), "");
	assert.equal(getRuleActionValidationError("block"), "无效的规则类型");
});

test("getUrlFilterValidationError rejects whitespace and non-ascii input", () => {
	assert.equal(getUrlFilterValidationError(""), "请输入 urlFilter 规则");
	assert.equal(
		getUrlFilterValidationError("||google .com/"),
		"urlFilter 规则中不能包含空白字符",
	);
	assert.equal(
		getUrlFilterValidationError("百度"),
		"urlFilter 规则仅支持 ASCII 字符",
	);
	assert.equal(
		getUrlFilterValidationError("||*google.com/"),
		"urlFilter 不能以 ||* 开头",
	);
	assert.equal(getUrlFilterValidationError("||google.com/"), "");
});

test("rule ids only accept positive integers", () => {
	assert.equal(isValidRuleId(1), true);
	assert.equal(isValidRuleId(0), false);
	assert.equal(isValidRuleId(-1), false);
	assert.equal(isValidRuleId(1.5), false);
	assert.equal(isValidSiteId(1), true);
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

test("normalizeState migrates legacy blockedSites into redirect rules", () => {
	const normalized = normalizeState({
		blockedSites: [
			{ id: 1, urlFilter: " ||google.com/ ", enabled: true },
			{ id: 2, urlFilter: "||github.com/", enabled: false },
		],
		isGlobalEnabled: true,
		nextSiteId: 5,
	});

	assert.deepEqual(normalized, {
		rules: [
			{
				id: 1,
				action: "redirect",
				patternType: "urlFilter",
				pattern: "||google.com/",
				enabled: true,
			},
			{
				id: 2,
				action: "redirect",
				patternType: "urlFilter",
				pattern: "||github.com/",
				enabled: false,
			},
		],
		isGlobalEnabled: true,
		nextRuleId: 5,
	});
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
