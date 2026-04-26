importScripts("rule-utils.js");

const {
	areStatesEqual,
	buildDynamicRules,
	getRuleValidationError,
	isValidRuleId,
	normalizePatternType,
	normalizeRuleAction,
	normalizeRulePattern,
	normalizeState,
	serializeState,
	STORAGE_KEYS,
} = globalThis.NoloRuleUtils;

// 拦截页 URL 前缀，用于在导航事件中识别 blocked.html
const BLOCKED_PAGE_URL_PREFIX = chrome.runtime.getURL("blocked.html");

// 内存状态缓存（Service Worker 存活期间有效，避免反复读 storage）
let stateCache = null;
// 正在进行中的 storage 读取 Promise（防止并发重复读）
let stateLoadPromise = null;
// 全局串行任务队列，确保所有状态读写按顺序执行，防止竞态
let workQueue = Promise.resolve();
// 记录本轮由内部发起的 storage 写入次数，用于屏蔽 storage.onChanged 的自反馈
let internalStorageWriteCount = 0;

// 导航进行中的暂存 Map：tabId → 原始请求 URL（onBeforeNavigate 写入，等待确认）
const pendingNavigationsByTab = new Map();
// 已确认命中拦截的上下文 Map：tabId → { requestUrl, matchedAt }（供 blocked.html 单次消费）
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

// 阶段一：导航开始时捕获原始 URL，存入 pending Map
// 此时 DNR 规则尚未执行，可以拿到真实目标地址
chrome.webNavigation.onBeforeNavigate.addListener((details) => {
	if (details.frameId !== 0) return; // 只关注主框架
	if (details.url.startsWith(BLOCKED_PAGE_URL_PREFIX)) return; // 忽略跳转到 blocked.html 本身
	pendingNavigationsByTab.set(details.tabId, details.url);
});

// 阶段二：导航提交后检查是否落到 blocked.html
// 若是，则将原始 URL 从 pending 提升至 confirmed，供 blocked.js 消费
// 若否，则清理 pending 中的过期记录
chrome.webNavigation.onCommitted.addListener((details) => {
	if (details.frameId !== 0) return;
	if (!details.url.startsWith(BLOCKED_PAGE_URL_PREFIX)) {
		// 用户导航到非拦截页：同时清理 pending 和 confirmed，防止残留条目泄漏内存
		pendingNavigationsByTab.delete(details.tabId);
		confirmedContextByTab.delete(details.tabId);
		return;
	}
	const originalUrl = pendingNavigationsByTab.get(details.tabId);
	pendingNavigationsByTab.delete(details.tabId);
	if (originalUrl) {
		confirmedContextByTab.set(details.tabId, {
			requestUrl: originalUrl,
			matchedAt: Date.now(),
		});
	}
});

// 标签页关闭时同步清理两个 Map，防止内存泄漏
chrome.tabs.onRemoved.addListener((tabId) => {
	pendingNavigationsByTab.delete(tabId);
	confirmedContextByTab.delete(tabId);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	handleMessage(message, sender)
		.then(sendResponse)
		.catch((error) => {
			console.error("[Nolo] Message handling failed", {
				message,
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
	workQueue = workQueue.catch(() => { }).then(task);
	return workQueue;
}


// 消息路由：处理来自 popup 和 blocked.html 的所有消息
async function handleMessage(message) {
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

		case "ADD_RULE":
		case "ADD_SITE":
			return applyStateMutation("message.addRule", (state) => {
				const rule = {
					id: state.nextRuleId,
					action: normalizeRuleAction(message.action ?? "redirect"),
					patternType: normalizePatternType(message.patternType ?? "urlFilter"),
					pattern: normalizeRulePattern(message.pattern ?? message.urlFilter),
					enabled: true,
				};
				const validationError = getRuleValidationError(rule);
				if (validationError) {
					throw new Error(validationError);
				}

				const exists = state.rules.some((existingRule) => {
					return (
						existingRule.action === rule.action &&
						existingRule.patternType === rule.patternType &&
						existingRule.pattern === rule.pattern
					);
				});
				if (exists) {
					throw new Error("这条规则已经存在");
				}

				return {
					...state,
					rules: [...state.rules, rule],
					nextRuleId: state.nextRuleId + 1,
				};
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

		// 从 confirmed Map 中「阅后即焚」地读取拦截上下文（保证数据只被消费一次）
		case "CONSUME_BLOCKED_REQUEST": {
			if (!Number.isInteger(message.tabId) || message.tabId < 0) {
				return {
					ok: false,
					error: "无效的标签页 ID",
				};
			}

			const context = confirmedContextByTab.get(message.tabId) ?? null;
			confirmedContextByTab.delete(message.tabId);
			return { ok: true, requestContext: context };
		}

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
			stateCache = nextState;
			await persistState(nextState);

			return {
				ok: true,
				state: serializeState(nextState),
			};
		} catch (error) {
			stateCache = currentState;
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

	if (!forceRefresh && stateLoadPromise) {
		return stateLoadPromise;
	}

	stateLoadPromise = chrome.storage.local
		.get(STORAGE_KEYS)
		.then((data) => {
			const nextState = normalizeState(data);
			stateCache = nextState;
			return nextState;
		})
		.finally(() => {
			stateLoadPromise = null;
		});

	return stateLoadPromise;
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
