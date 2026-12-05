const { isValidRuleId } = globalThis.NoloRuleUtils;

// 无法获取原始地址时的占位文字
const BLOCKED_REQUEST_MISSING_MESSAGE = "暂时没有拿到本次拦截的原始地址";

const matchedFilter = document.getElementById("matchedFilter");
const blockedUrl = document.getElementById("blockedUrl");
const blockedHint = document.getElementById("blockedHint");

initialize().catch((error) => {
	console.error("[Nolo] Initialization failed", error);
	renderFallback(
		"页面初始化遇到错误",
		"未捕获的扩展内部错误导致执行中断。",
	);
});

// 页面初始化入口，所有未捕获错误均降级到 renderFallback
async function initialize() {
	const ruleId = getRuleIdFromQuery();
	if (ruleId === null) {
		renderFallback(
			"当前页面没有拿到 ruleId，无法定位命中的规则。",
			"当前版本无法确认本次拦截对应的规则。",
		);
		return;
	}

	// 并发获取命中规则信息和被拦截请求上下文，减少串行等待时间
	const [rule, requestContext] = await Promise.all([
		findRuleByRuleId(ruleId).catch((error) => {
			console.warn("[Nolo] findRuleByRuleId error", error);
			return null;
		}),
		consumeBlockedRequest().catch((error) => {
			console.warn("[Nolo] consumeBlockedRequest error", error);
			return null;
		}),
	]);
	// 刷新或后退时只恢复当前历史条目对应的网址。
	const originalUrl = requestContext?.requestUrl || history.state?.requestUrl;
	if (requestContext?.requestUrl) {
		try {
			history.replaceState({ requestUrl: requestContext.requestUrl }, "");
		} catch (error) {
			console.warn("[Nolo] Failed to save block page details", error);
		}
	}

	matchedFilter.textContent =
		rule?.pattern || rule?.urlFilter || "未找到对应的规则";
	blockedUrl.textContent = originalUrl || BLOCKED_REQUEST_MISSING_MESSAGE;
	blockedHint.textContent = requestContext
		? "原始地址来自 background 记录的最近一次被重定向请求。"
		: originalUrl
			? "原始地址来自当前拦截页缓存，刷新页面后仍可继续显示。"
			: "如果这里没有显示地址，重新触发一次拦截即可刷新上下文。";
}

// 从当前页面 URL 的 query string 中提取 ruleId
function getRuleIdFromQuery() {
	const searchParams = new URLSearchParams(window.location.search);
	const ruleId = Number(searchParams.get("ruleId"));
	return isValidRuleId(ruleId) ? ruleId : null;
}

// 向 background 查询规则信息，复用其内存缓存，避免直接读 storage
async function findRuleByRuleId(ruleId) {
	const response = await sendMessage({ type: "GET_RULE_BY_ID", ruleId });
	if (!response?.ok) return null;
	return response.rule ?? response.site ?? null;
}

// 向 background 请求消费一次拦截上下文（阅后即焚，重复请求会返回 null）
async function consumeBlockedRequest() {
	const response = await sendMessage({
		type: "CONSUME_BLOCKED_REQUEST",
	});

	if (!response?.ok) {
		return null;
	}

	return response.requestContext || null;
}

// 初始化失败时的降级渲染，直接展示错误原因
function renderFallback(filterMessage, hintMessage) {
	matchedFilter.textContent = filterMessage;
	blockedUrl.textContent = BLOCKED_REQUEST_MISSING_MESSAGE;
	blockedHint.textContent = hintMessage;
}

// 将 chrome.runtime.sendMessage 包装为 Promise，统一错误处理
function sendMessage(message) {
	return new Promise((resolve, reject) => {
		chrome.runtime.sendMessage(message, (response) => {
			if (chrome.runtime.lastError) {
				reject(new Error(chrome.runtime.lastError.message));
				return;
			}

			resolve(response);
		});
	});
}
