importScripts("rule-utils.js");

const {
	areStatesEqual,
	buildDynamicRules,
	getRuleValidationError,
	hasActiveRedirect,
	isValidRuleId,
	mergeRules,
	normalizePatternType,
	normalizeRuleAction,
	normalizeRulePattern,
	normalizeState,
	parseRuleBackup,
	PATTERN_TYPES,
	serializeState,
	STORAGE_KEYS,
} = globalThis.NoloRuleUtils;

// 拦截页 URL 前缀，用于在导航事件中识别 blocked.html
const BLOCKED_PAGE_URL_PREFIX = chrome.runtime.getURL("blocked.html");

// 内存状态缓存（Service Worker 存活期间有效，避免反复读 storage）
let stateCache = null;
// 全局串行任务队列，确保所有状态读写按顺序执行，防止竞态
let workQueue = Promise.resolve();
// 记录本轮由内部发起的 storage 写入次数，用于屏蔽 storage.onChanged 的自反馈
let internalStorageWriteCount = 0;

// 导航提交前区分原网址和重定向目标，提交后仅保留当前拦截文档的记录。
const pendingNavigationsByTab = new Map();
const confirmedContextByTab = new Map();

// 扩展安装或更新时，强制从 storage 重新加载配置并同步 DNR 规则
chrome.runtime.onInstalled.addListener((details) => {
	requestRuleSync(`runtime.onInstalled:${details.reason}`).catch((error) => {
		console.error("[Nolo] Failed to sync rules on install", error);
	});
});

// 浏览器启动时同步一次规则（Service Worker 重启后内存清空，需从 storage 重建）
chrome.runtime.onStartup.addListener(() => {
	requestRuleSync("runtime.onStartup").catch((error) => {
		console.error("[Nolo] Failed to sync rules on startup", error);
	});
});

// 监听外部（非本扩展发起的）storage 变更，重新同步 DNR 规则
// internalStorageWriteCount 用于跳过本扩展自身写入触发的事件，避免死循环
chrome.storage.onChanged.addListener((changes, areaName) => {
	if (areaName !== "local") return;
	if (!STORAGE_KEYS.some((key) => changes[key])) {
		return;
	}

	if (internalStorageWriteCount > 0) {
		internalStorageWriteCount -= 1;
		return;
	}

	stateCache = null;
	requestRuleSync("storage.onChanged").catch((error) => {
		console.error("[Nolo] Failed to sync rules after storage change", error);
	});
});

function cacheState(state) {
	stateCache = state;
	if (!hasActiveRedirect(state)) {
		pendingNavigationsByTab.clear();
		confirmedContextByTab.clear();
	}
}

function clearTabNavigation(tabId) {
	pendingNavigationsByTab.delete(tabId);
	confirmedContextByTab.delete(tabId);
}

// 导航与规则变更共用队列，保证冷启动时先取得配置，再按事件顺序处理。
function onMainFrame(event, handle) {
	event.addListener((details) => {
		if (details.frameId !== 0) return;
		// 已暂停时，连排队的任务也不应持有网址。
		const snapshot = stateCache;
		if (snapshot && !hasActiveRedirect(snapshot)) return;
		enqueueWork(async () => {
			const state = await loadStateFromStorage();
			if (state !== snapshot && !hasActiveRedirect(state)) return;
			return handle(details);
		}).catch((error) => {
			console.error("[Nolo] Failed to process navigation", error);
		});
	});
}

onMainFrame(chrome.webNavigation.onBeforeNavigate, ({ tabId, url }) => {
	const pending = pendingNavigationsByTab.get(tabId);
	if (url.startsWith(BLOCKED_PAGE_URL_PREFIX)) {
		// 重定向也可能触发导航开始事件。保留原网址，按最新目标识别失败事件。
		if (pending) pending.blockedUrl = url;
		return;
	}
	pendingNavigationsByTab.set(tabId, { requestUrl: url, overlapping: Boolean(pending) });
});

onMainFrame(chrome.webNavigation.onCommitted, ({ tabId, url, documentId }) => {
	const pending = pendingNavigationsByTab.get(tabId);
	clearTabNavigation(tabId);
	if (pending && url.startsWith(BLOCKED_PAGE_URL_PREFIX)) {
		confirmedContextByTab.set(tabId, { requestUrl: pending.requestUrl, documentId });
	}
});

onMainFrame(chrome.webNavigation.onErrorOccurred, async ({ tabId, url, documentId }) => {
	if (documentId && confirmedContextByTab.get(tabId)?.documentId === documentId) {
		confirmedContextByTab.delete(tabId);
		return;
	}
	const pending = pendingNavigationsByTab.get(tabId);
	if (!pending) return;
	if (pending.blockedUrl) {
		if (url !== pending.blockedUrl) return;
	} else if (pending.overlapping) {
		// 服务器重定向失败只报告最终 URL。仅在导航重叠时向浏览器确认新请求是否仍有效。
		const tab = await chrome.tabs.get(tabId).catch(() => null);
		if (tab?.pendingUrl || tab?.url?.startsWith(BLOCKED_PAGE_URL_PREFIX)) return;
	}
	pendingNavigationsByTab.delete(tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
	enqueueWork(() => clearTabNavigation(tabId));
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	handleMessage(message, sender)
		.then(sendResponse)
		.catch((error) => {
			console.error("[Nolo] Message handling failed", {
				type: message?.type,
				error,
			});
			sendResponse({
				ok: false,
				error: "扩展内部错误，请重试",
			});
		});

	return true;
});

// 强制刷新配置并重新同步 DNR 规则，通常在 storage 外部变更或扩展启动时调用
function requestRuleSync(reason) {
	return enqueueWork(async () => {
		const state = await loadStateFromStorage(true);
		await syncRulesForState(state, reason);
		return state;
	});
}

// 将任务加入全局串行队列，忽略前一个任务的错误（catch 防止队列中断）
function enqueueWork(task) {
	workQueue = workQueue.catch(() => {}).then(task);
	return workQueue;
}

// 消息路由：处理来自 popup 和 blocked.html 的所有消息
async function handleMessage(message, sender) {
	switch (message?.type) {
		case "GET_STATE": {
			return enqueueWork(async () => {
				const state = await loadStateFromStorage();
				return {
					ok: true,
					state: serializeState(state),
				};
			});
		}

		case "IMPORT_RULES":
			return importRules(message.text);

		case "ADD_RULE":
		case "ADD_SITE":
			return applyStateMutation("message.addRule", (state) => {
				const rule = {
					action: normalizeRuleAction(message.action ?? "redirect"),
					patternType: normalizePatternType(message.patternType ?? "urlFilter"),
					pattern: normalizeRulePattern(message.pattern ?? message.urlFilter),
					enabled: true,
				};
				const validationError = getRuleValidationError(rule);
				if (validationError) {
					throw new Error(validationError);
				}

				const next = mergeRules(state, [rule]);
				if (next.rules.length === state.rules.length) {
					throw new Error("这条规则已经存在");
				}
				return next;
			});

		case "SET_GLOBAL_ENABLED":
			if (typeof message.enabled !== "boolean") {
				return {
					ok: false,
					error: "无效的全局开关状态",
				};
			}

			return applyStateMutation("message.setGlobalEnabled", (state) => {
				return {
					...state,
					isGlobalEnabled: message.enabled,
				};
			});

		case "SET_RULE_ENABLED":
		case "SET_SITE_ENABLED": {
			const ruleId = Number(message.ruleId ?? message.siteId);
			if (!isValidRuleId(ruleId) || typeof message.enabled !== "boolean") {
				return {
					ok: false,
					error: "无效的规则参数",
				};
			}

			return applyStateMutation("message.setRuleEnabled", (state) => {
				const nextRules = state.rules.map((rule) => {
					if (rule.id !== ruleId) {
						return rule;
					}

					return {
						...rule,
						enabled: message.enabled,
					};
				});

				const exists = nextRules.some((rule) => rule.id === ruleId);
				if (!exists) {
					throw new Error("未找到对应规则");
				}

				return {
					...state,
					rules: nextRules,
				};
			});
		}

		case "DELETE_RULE":
		case "DELETE_SITE": {
			const ruleId = Number(message.ruleId ?? message.siteId);
			if (!isValidRuleId(ruleId)) {
				return {
					ok: false,
					error: "无效的规则 ID",
				};
			}

			return applyStateMutation("message.deleteRule", (state) => {
				const nextRules = state.rules.filter((rule) => {
					return rule.id !== ruleId;
				});

				if (nextRules.length === state.rules.length) {
					throw new Error("未找到对应规则");
				}

				return {
					...state,
					rules: nextRules,
				};
			});
		}

		// 发送方信息来自 Chrome，同一标签页内的其他文档不能取走这次记录。
		case "CONSUME_BLOCKED_REQUEST":
			return enqueueWork(() => {
				const tabId = sender.tab?.id;
				const context = confirmedContextByTab.get(tabId);
				if (!context || context.documentId !== sender.documentId) {
					return { ok: true, requestContext: null };
				}
				confirmedContextByTab.delete(tabId);
				return { ok: true, requestContext: { requestUrl: context.requestUrl } };
			});

		// 通过 background 的状态缓存按 ruleId 查找规则，避免直接读取 storage
		case "GET_RULE_BY_ID":
		case "GET_SITE_BY_RULE_ID": {
			if (!isValidRuleId(message.ruleId)) {
				return { ok: false, error: "无效的规则 ID" };
			}

			return enqueueWork(async () => {
				const state = await loadStateFromStorage();
				const rule = state.rules.find((item) => item.id === message.ruleId) ?? null;
				const site = rule
					? {
							id: rule.id,
							urlFilter: rule.pattern,
							enabled: rule.enabled,
						}
					: null;
				return { ok: true, rule, site };
			});
		}

		default:
			return {
				ok: false,
				error: "未知消息类型",
			};
	}
}

async function importRules(text) {
	let rules;
	try {
		rules = parseRuleBackup(text);
	} catch (error) {
		return { ok: false, error: error.message };
	}
	// 暂停或停用的正则不会提交给 DNR，导入时也要验证它们。
	for (const [index, rule] of rules.entries()) {
		if (rule.patternType !== PATTERN_TYPES.REGEX_FILTER) continue;
		const { isSupported } = await chrome.declarativeNetRequest.isRegexSupported({
			regex: rule.pattern,
			isCaseSensitive: false,
		});
		if (!isSupported) return { ok: false, error: `第 ${index + 1} 条规则的正则表达式不受支持` };
	}

	let added;
	const result = await applyStateMutation("message.importRules", (state) => {
		const next = mergeRules(state, rules);
		added = next.rules.length - state.rules.length;
		return next;
	});
	return result.ok ? { ...result, added, skipped: rules.length - added } : result;
}

// 对状态进行可回滚的安全变更：先同步 DNR 规则，再持久化，失败时回滚
async function applyStateMutation(reason, mutate) {
	return enqueueWork(async () => {
		const currentState = await loadStateFromStorage();
		let nextState;

		try {
			nextState = normalizeState(mutate(currentState));
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : "配置更新失败",
			};
		}

		if (areStatesEqual(currentState, nextState)) {
			return {
				ok: true,
				state: serializeState(currentState),
			};
		}

		try {
			await syncRulesForState(nextState, reason);
			// DNR 已生效，写入期间到达的导航应排队等待结果，不能沿用旧开关。
			stateCache = null;
			await persistState(nextState);
			cacheState(nextState);

			return {
				ok: true,
				state: serializeState(nextState),
			};
		} catch (error) {
			console.error("[Nolo] Failed to apply state mutation", {
				reason,
				error,
			});

			try {
				await syncRulesForState(currentState, `${reason}:rollback`);
			} catch (rollbackError) {
				console.error("[Nolo] Failed to roll back dynamic rules", {
					reason,
					rollbackError,
				});
			}

			return {
				ok: false,
				error: "更新规则失败，请重试",
			};
		}
	});
}

// 从 chrome.storage.local 加载配置，有缓存时直接返回
// forceRefresh=true 用于外部 storage 变更后强制重建缓存
async function loadStateFromStorage(forceRefresh = false) {
	if (!forceRefresh && stateCache) {
		return stateCache;
	}

	const data = await chrome.storage.local.get(STORAGE_KEYS);
	cacheState(normalizeState(data));
	return stateCache;
}

// 将状态写入 chrome.storage.local
// 写入前递增计数器，防止自身触发的 onChanged 进入死循环
async function persistState(state) {
	internalStorageWriteCount += 1;
	try {
		await chrome.storage.local.set({
			rules: state.rules,
			isGlobalEnabled: state.isGlobalEnabled,
			nextRuleId: state.nextRuleId,
		});
	} catch (error) {
		internalStorageWriteCount -= 1;
		throw error;
	}
}

// 将新规则集同步到 Chrome DNR 引擎（全量替换：先删全部旧规则，再添加新规则）
async function syncRulesForState(state, reason) {
	const existingRules = await chrome.declarativeNetRequest.getDynamicRules();
	const existingRuleIds = existingRules.map((rule) => rule.id);
	const nextRules = buildDynamicRules(state);
	const update = {};

	if (existingRuleIds.length > 0) {
		update.removeRuleIds = existingRuleIds;
	}

	if (nextRules.length > 0) {
		update.addRules = nextRules;
	}

	if (Object.keys(update).length > 0) {
		await chrome.declarativeNetRequest.updateDynamicRules(update);
	}

	console.info("[Nolo] Dynamic rules synced", {
		reason,
		count: nextRules.length,
		isGlobalEnabled: state.isGlobalEnabled,
	});
}
