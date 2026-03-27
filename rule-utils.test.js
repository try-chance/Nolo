const test = require("node:test");
const assert = require("node:assert/strict");

const {
	areStatesEqual,
	buildDynamicRules,
	getUrlFilterValidationError,
	isValidSiteId,
	normalizeState,
	normalizeUrlFilter,
	serializeState,
} = require("./rule-utils.js");

test("normalizeUrlFilter trims surrounding whitespace", () => {
	assert.equal(normalizeUrlFilter("  ||google.com/  "), "||google.com/");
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

test("isValidSiteId only accepts positive integers", () => {
	assert.equal(isValidSiteId(1), true);
	assert.equal(isValidSiteId(0), false);
	assert.equal(isValidSiteId(-1), false);
	assert.equal(isValidSiteId(1.5), false);
});

test("normalizeState keeps only valid unique rules and repairs nextSiteId", () => {
	const normalized = normalizeState({
		blockedSites: [
			{ id: 3, urlFilter: " ||google.com/ ", enabled: true },
			{ id: 3, urlFilter: "||duplicate.com/", enabled: true },
			{ id: 0, urlFilter: "||invalid-id.com/", enabled: true },
			{ id: 4, urlFilter: "bad input with spaces", enabled: true },
			{ id: 7, urlFilter: "||github.com/", enabled: false },
		],
		isGlobalEnabled: false,
		nextSiteId: 2,
	});

	assert.deepEqual(normalized, {
		blockedSites: [
			{ id: 3, urlFilter: "||google.com/", enabled: true },
			{ id: 7, urlFilter: "||github.com/", enabled: false },
		],
		isGlobalEnabled: false,
		nextSiteId: 8,
	});
});

test("serializeState returns a detached plain-data copy", () => {
	const source = {
		blockedSites: [{ id: 1, urlFilter: "||google.com/", enabled: true }],
		isGlobalEnabled: true,
		nextSiteId: 2,
	};

	const serialized = serializeState(source);
	serialized.blockedSites[0].urlFilter = "changed";

	assert.equal(source.blockedSites[0].urlFilter, "||google.com/");
});

test("areStatesEqual compares normalized state snapshots", () => {
	assert.equal(
		areStatesEqual(
			{
				blockedSites: [{ id: 1, urlFilter: "||google.com/", enabled: true }],
				isGlobalEnabled: true,
				nextSiteId: 2,
			},
			{
				blockedSites: [{ id: 1, urlFilter: "||google.com/", enabled: true }],
				isGlobalEnabled: true,
				nextSiteId: 2,
			},
		),
		true,
	);
	assert.equal(
		areStatesEqual(
			{
				blockedSites: [{ id: 1, urlFilter: "||google.com/", enabled: true }],
				isGlobalEnabled: true,
				nextSiteId: 2,
			},
			{
				blockedSites: [{ id: 1, urlFilter: "||github.com/", enabled: true }],
				isGlobalEnabled: true,
				nextSiteId: 2,
			},
		),
		false,
	);
});

test("buildDynamicRules only emits enabled rules when global blocking is on", () => {
	const rules = buildDynamicRules({
		blockedSites: [
			{ id: 1, urlFilter: "||google.com/", enabled: true },
			{ id: 2, urlFilter: "||github.com/", enabled: false },
		],
		isGlobalEnabled: true,
		nextSiteId: 3,
	});

	assert.deepEqual(rules, [
		{
			id: 1,
			priority: 1,
			action: {
				type: "redirect",
				redirect: {
					extensionPath: "/blocked.html?ruleId=1",
				},
			},
			condition: {
				urlFilter: "||google.com/",
				resourceTypes: ["main_frame"],
			},
		},
	]);

	assert.deepEqual(
		buildDynamicRules({
			blockedSites: [{ id: 1, urlFilter: "||google.com/", enabled: true }],
			isGlobalEnabled: false,
			nextSiteId: 2,
		}),
		[],
	);
});
