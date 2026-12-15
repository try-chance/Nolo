const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

const background = readFileSync(require.resolve("./background.js"), "utf8");
const ruleUtils = require("./rule-utils.js");
const block = { id: 1, action: "redirect", pattern: "||example.com/" };
const original = "https://example.com/private";
const blocked = "chrome-extension://nolo/blocked.html?ruleId=1";

// 每个用例启动独立的后台脚本，只替换浏览器提供的 API。
function startWorker(state = { rules: [block] }, tab = {}) {
	const listeners = {};
	const event = (name) => ({
		addListener(listener) {
			listeners[name] = listener;
		},
	});
	function changeStorage(next) {
		state = next;
		listeners.changed({ rules: {} }, "local");
	}
	const chrome = {
		runtime: {
			getURL: (path) => `chrome-extension://nolo/${path}`,
			onInstalled: event("install"),
			onStartup: event("startup"),
			onMessage: event("message"),
		},
		storage: {
			onChanged: event("changed"),
			local: { get: async () => state, set: changeStorage },
		},
		declarativeNetRequest: {
			getDynamicRules: async () => [],
			updateDynamicRules: async () => {},
		},
		webNavigation: {
			onBeforeNavigate: event("before"),
			onCommitted: event("commit"),
			onErrorOccurred: event("error"),
		},
		tabs: { get: async () => tab, onRemoved: event("remove") },
	};
	const errors = [];
	const worker = vm.createContext({
		chrome,
		importScripts() {},
		NoloRuleUtils: ruleUtils,
		console: { info() {}, error: (...args) => errors.push(args) },
	});
	vm.runInContext(background, worker);

	function send(message, sender = {}) {
		return new Promise((resolve) => listeners.message(message, sender, resolve));
	}
	return {
		send,
		changeStorage,
		storage: chrome.storage.local,
		dnr: chrome.declarativeNetRequest,
		errors,
		navigate(type, url, details = {}) {
			listeners[type]({ tabId: 1, frameId: 0, url, ...details });
		},
		remove: listeners.remove,
		async consume(documentId = "block", tabId = 1) {
			const result = await send(
				{ type: "CONSUME_BLOCKED_REQUEST" },
				{ tab: { id: tabId }, documentId },
			);
			assert.deepEqual(errors, []);
			assert.equal(result.ok, true);
			return result.requestContext?.requestUrl ?? null;
		},
	};
}

for (const [name, state] of [
	["paused", { isGlobalEnabled: false, rules: [block] }],
	["empty", { rules: [] }],
	["allow only", { rules: [{ ...block, action: "allow" }] }],
	["disabled", { rules: [{ ...block, enabled: false }] }],
]) {
	test(`does not retain navigation URLs when blocking is inactive: ${name}`, async () => {
		const { navigate, consume, changeStorage, send } = startWorker(state);
		navigate("before", original);
		await send({ type: "GET_STATE" });
		changeStorage({ rules: [block] });
		navigate("commit", blocked, { documentId: "block" });
		assert.equal(await consume(), null);
	});
}

const exception = {
	action: "allow",
	patternType: "urlFilter",
	pattern: "||example.com/docs/",
	enabled: true,
};

function importMessage(...rules) {
	return { type: "IMPORT_RULES", text: JSON.stringify({ version: 1, rules }) };
}

test("import commits one batch and duplicate or empty imports do not write again", async () => {
	const { send, dnr, storage } = startWorker();
	const updates = [];
	dnr.updateDynamicRules = async (update) => updates.push(update);
	const save = test.mock.fn(storage.set);
	storage.set = save;
	const input = importMessage(exception, exception, {
		...exception,
		pattern: "||example.com/help/",
	});
	const first = await send(input);
	assert.equal(first.ok, true);
	assert.equal(first.added, 2);
	assert.equal(first.skipped, 1);
	assert.equal(updates.length, 1);
	assert.deepEqual(
		updates[0].addRules.map((rule) => rule.id),
		[1, 2, 3],
	);
	assert.equal((await storage.get()).rules.length, 3);
	const again = await send(input);
	assert.equal(again.added, 0);
	assert.equal(again.skipped, 3);
	assert.equal((await send(importMessage())).added, 0);
	assert.equal(save.mock.callCount(), 1);
	assert.equal(updates.length, 1);
	assert.equal((await send({ ...exception, type: "ADD_RULE" })).ok, false);
});

test("invalid input never sends a partial change to Chrome or storage", async () => {
	const { send, storage, dnr } = startWorker();
	const before = await send({ type: "GET_STATE" });
	storage.set = test.mock.fn(storage.set);
	dnr.updateDynamicRules = test.mock.fn();
	const result = await send(importMessage(exception, { ...exception, enabled: 1 }));
	assert.equal(result.ok, false);
	assert.match(result.error, /第 2 条/);
	assert.equal((await send({ type: "IMPORT_RULES", text: "{" })).ok, false);
	assert.equal(storage.set.mock.callCount(), 0);
	assert.equal(dnr.updateDynamicRules.mock.callCount(), 0);
	assert.deepEqual(await send({ type: "GET_STATE" }), before);
});

test("paused import validates disabled regexes and keeps the global switch off", async () => {
	const { send, dnr } = startWorker({ rules: [block], isGlobalEnabled: false });
	dnr.isRegexSupported = async ({ regex }) => ({ isSupported: regex !== "[" });
	dnr.updateDynamicRules = test.mock.fn();
	const regex = { ...exception, patternType: "regexFilter", enabled: false, pattern: "[" };
	assert.equal((await send(importMessage(exception, regex))).ok, false);
	const result = await send(importMessage({ ...regex, pattern: "example" }));
	assert.equal(result.ok, true);
	assert.equal(result.state.isGlobalEnabled, false);
	assert.equal(result.state.rules.length, 2);
	assert.equal(result.state.rules[1].enabled, false);
	assert.equal(dnr.updateDynamicRules.mock.callCount(), 0);
});

for (const failure of ["storage", "DNR"]) {
	test(`a failed ${failure} update preserves local and active rules on import`, async () => {
		const { send, storage, dnr } = startWorker();
		const before = await send({ type: "GET_STATE" });
		let active = ruleUtils.buildDynamicRules(before.state);
		const originalRules = active;
		dnr.getDynamicRules = async () => active;
		dnr.updateDynamicRules = async ({ addRules }) => {
			if (failure === "DNR" && addRules.length > 1) throw new Error("Rejected");
			active = addRules;
		};
		if (failure === "storage")
			storage.set = async () => {
				throw new Error("Write failed");
			};
		assert.equal((await send(importMessage(exception))).ok, false);
		assert.deepEqual(await send({ type: "GET_STATE" }), before);
		assert.deepEqual(active, originalRules);
		assert.deepEqual((await storage.get()).rules, [block]);
	});
}

test("a cold worker keeps the first redirect for its document exactly once", async () => {
	const storage = Promise.withResolvers();
	const { navigate, consume } = startWorker(storage.promise);
	navigate("before", original);
	navigate("before", blocked);
	navigate("commit", blocked, { documentId: "block" });
	const other = consume("other");
	const own = consume();
	storage.resolve({ rules: [block] });
	assert.equal(await other, null);
	assert.equal(await own, original);
	assert.equal(await consume(), null);
});

test("pausing clears both pending and unconsumed URLs, even after resuming", async () => {
	const { send, navigate, consume } = startWorker();
	navigate("before", original);
	navigate("before", original, { tabId: 2 });
	navigate("commit", blocked, { tabId: 2, documentId: "block" });
	for (const enabled of [false, true]) {
		assert.equal((await send({ type: "SET_GLOBAL_ENABLED", enabled })).ok, true);
	}
	navigate("commit", blocked, { documentId: "block" });
	assert.equal(await consume(), null);
	assert.equal(await consume("block", 2), null);
	navigate("before", original);
	navigate("commit", blocked, { documentId: "new" });
	assert.equal(await consume("new"), original);
});

test("disabling the last block rule clears a pending navigation", async () => {
	const { send, navigate, consume } = startWorker();
	navigate("before", original);
	assert.equal((await send({ type: "SET_RULE_ENABLED", ruleId: 1, enabled: false })).ok, true);
	navigate("commit", blocked, { documentId: "block" });
	assert.equal(await consume(), null);
});

test("a pause that fails to save does not discard the current navigation", async () => {
	const { navigate, consume, send, storage, errors } = startWorker();
	storage.set = async () => {
		throw new Error("Storage write failed");
	};
	navigate("before", original);
	const response = await send({ type: "SET_GLOBAL_ENABLED", enabled: false });
	assert.equal(response.ok, false);
	assert.equal(errors.splice(0).length, 1);
	navigate("commit", blocked, { documentId: "block" });
	assert.equal(await consume(), original);
});

test("a redirect can arrive after resuming DNR but before storage finishes", async () => {
	const { navigate, consume, send, storage } = startWorker({
		rules: [block],
		isGlobalEnabled: false,
	});
	const writing = Promise.withResolvers();
	const saved = Promise.withResolvers();
	const save = storage.set;
	storage.set = async (state) => {
		writing.resolve();
		await saved.promise;
		save(state);
	};
	const resume = send({ type: "SET_GLOBAL_ENABLED", enabled: true });
	await writing.promise;
	navigate("before", original);
	navigate("commit", blocked, { documentId: "block" });
	saved.resolve();
	assert.equal((await resume).ok, true);
	assert.equal(await consume(), original);
});

for (const [name, url] of [
	["direct", original],
	["after a server redirect", "https://other.example/unreachable"],
]) {
	test(`a failed navigation leaves no URL: ${name}`, async () => {
		const { navigate, consume } = startWorker();
		navigate("before", original);
		navigate("error", url);
		navigate("commit", blocked, { documentId: "block" });
		assert.equal(await consume(), null);
	});
}

test("an external change to allow-only rules clears an unconsumed URL", async () => {
	const { navigate, consume, changeStorage, send } = startWorker();
	navigate("before", original);
	navigate("commit", blocked, { documentId: "block" });
	await send({ type: "GET_STATE" });
	changeStorage({ rules: [{ ...block, action: "allow" }] });
	assert.equal(await consume(), null);
});

test("a stale error or subframe failure cannot discard the next redirect", async () => {
	const next = "https://example.com/next";
	const { navigate, consume } = startWorker({ rules: [block] }, { pendingUrl: next });
	navigate("before", original);
	navigate("before", next);
	navigate("error", original);
	navigate("error", next, { frameId: 2 });
	navigate("before", blocked);
	navigate("error", next);
	navigate("commit", blocked, { documentId: "block" });
	assert.equal(await consume(), next);
});

test("an overlapping navigation that failed after a server redirect leaves no URL", async () => {
	const { navigate, consume } = startWorker();
	navigate("before", original);
	navigate("before", "https://example.com/next");
	navigate("error", "https://other.example/unreachable");
	navigate("commit", blocked, { documentId: "block" });
	assert.equal(await consume(), null);
});

test("an old error arriving as the new block page commits preserves its URL", async () => {
	const { navigate, consume } = startWorker({ rules: [block] }, { url: blocked });
	const next = "https://example.com/next";
	navigate("before", original);
	navigate("before", next);
	navigate("error", original);
	navigate("commit", blocked, { documentId: "block" });
	assert.equal(await consume(), next);
});

test("an aborted block page cannot donate its URL to a later document", async () => {
	const { navigate, consume } = startWorker();
	navigate("before", original);
	navigate("before", blocked);
	navigate("error", blocked);
	navigate("commit", blocked, { documentId: "block" });
	assert.equal(await consume(), null);
});

test("only a failure of the committed document invalidates its unconsumed URL", async () => {
	const { navigate, consume } = startWorker();
	for (const tabId of [1, 2]) {
		navigate("before", original, { tabId });
		navigate("commit", blocked, { tabId, documentId: `doc-${tabId}` });
		navigate("error", blocked, { tabId, documentId: "doc-1" });
	}
	assert.equal(await consume("doc-1", 1), null);
	assert.equal(await consume("doc-2", 2), original);
});

test("closing a tab during a cold start discards its pending URL", async () => {
	const storage = Promise.withResolvers();
	const { navigate, remove, consume } = startWorker(storage.promise);
	navigate("before", original);
	remove(1);
	storage.resolve({ rules: [block] });
	navigate("commit", blocked, { documentId: "block" });
	assert.equal(await consume(), null);
});
