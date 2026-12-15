const {
	exportRuleBackup,
	getRuleActionValidationError,
	getUrlFilterValidationError,
	isValidRuleId,
	normalizeRuleAction,
	normalizeRulePattern,
} = globalThis.NoloRuleUtils;

// DOM 节点引用
const globalToggle = document.getElementById("globalToggle");
const actionInputs = Array.from(document.querySelectorAll("[name='ruleAction']"));
const input = document.getElementById("siteInput");
const addBtn = document.getElementById("addBtn");
const siteList = document.getElementById("siteList");
const statusMessage = document.getElementById("statusMessage");
const backupFile = document.getElementById("backupFile");
const exportButton = document.getElementById("exportRules");

// Popup 内的串行任务锁，防止用户快速连点发出并发请求
let popupLock = Promise.resolve();

runPopupAction(initialize);

// 页面初始化：从 background 拉取最新配置并渲染列表
async function initialize() {
	try {
		const response = await sendMessage({ type: "GET_STATE" });
		if (!response?.ok) {
			setStatus(response?.error || "读取配置失败，请重试", "error");
			return;
		}

		applyState(response.state);
	} catch (error) {
		console.error("[Nolo] Failed to initialize popup", error);
		setStatus("读取配置失败，请重试", "error");
	}
}

// 更新状态提示文字，type 可为 "error" | "success" | ""（清空）
function setStatus(message = "", type = "") {
	statusMessage.textContent = message;
	statusMessage.className = "status";
	if (message && type) {
		statusMessage.classList.add(type);
	}
}

// 将最新状态应用到 UI（开关 + 规则列表同步刷新）
function applyState(state) {
	globalToggle.checked = state.isGlobalEnabled;
	exportButton.disabled = state.rules.length === 0;
	renderList(state.rules);
}

// 从事件目标的 data-rule-id 属性中安全提取 ruleId
function getRuleIdFromEventTarget(target) {
	const ruleId = Number(target.dataset.ruleId);
	return isValidRuleId(ruleId) ? ruleId : null;
}

// 将用户操作加入串行队列，保证不会并发发送多个修改请求
function runPopupAction(task) {
	popupLock = popupLock.catch(() => {}).then(task);
	return popupLock;
}

globalToggle.addEventListener("change", () => {
	const nextEnabled = globalToggle.checked;

	runPopupAction(async () => {
		try {
			const response = await sendMessage({
				type: "SET_GLOBAL_ENABLED",
				enabled: nextEnabled,
			});

			if (!response?.ok) {
				globalToggle.checked = !nextEnabled;
				setStatus(response?.error || "保存全局开关失败，请重试", "error");
				return;
			}

			applyState(response.state);
			setStatus(nextEnabled ? "已开启全局屏蔽" : "已关闭全局屏蔽", "success");
		} catch (error) {
			console.error("[Nolo] Failed to update global toggle", error);
			globalToggle.checked = !nextEnabled;
			setStatus("保存全局开关失败，请重试", "error");
		}
	});
});

document.getElementById("importRules").onclick = () => backupFile.click();

backupFile.addEventListener("change", () => {
	const file = backupFile.files[0];
	if (!file) return;
	backupFile.value = "";
	runPopupAction(async () => {
		try {
			const response = await sendMessage({ type: "IMPORT_RULES", text: await file.text() });
			if (!response.ok) {
				setStatus(response.error, "error");
				return;
			}
			applyState(response.state);
			setStatus(`已导入 ${response.added} 条规则，跳过 ${response.skipped} 条重复规则`, "success");
		} catch {
			setStatus("导入失败，请检查备份文件后重试", "error");
		}
	});
});

exportButton.onclick = () => {
	runPopupAction(async () => {
		try {
			const response = await sendMessage({ type: "GET_STATE" });
			if (!response.ok) {
				setStatus(response.error, "error");
				return;
			}
			const data = exportRuleBackup(response.state.rules);
			const link = document.createElement("a");
			link.download = "nolo-backup.json";
			link.href = URL.createObjectURL(new Blob([data], { type: "application/json" }));
			link.click();
			setTimeout(() => URL.revokeObjectURL(link.href), 0);
			setStatus("已发起备份下载", "success");
		} catch {
			setStatus("导出失败，请重试", "error");
		}
	});
};

addBtn.onclick = addRule;

input.addEventListener("keydown", (event) => {
	if (event.key === "Enter") {
		event.preventDefault();
		addRule();
	}
});

function addRule() {
	const action = normalizeRuleAction(getSelectedRuleAction());
	const urlFilter = normalizeRulePattern(input.value);
	const actionError = getRuleActionValidationError(action);
	if (actionError) {
		setStatus(actionError, "error");
		return;
	}

	const validationError = getUrlFilterValidationError(urlFilter);
	if (validationError) {
		setStatus(validationError, "error");
		input.focus();
		return;
	}

	runPopupAction(async () => {
		try {
			const response = await sendMessage({
				type: "ADD_RULE",
				action,
				patternType: "urlFilter",
				pattern: urlFilter,
			});

			if (!response?.ok) {
				setStatus(response?.error || "保存规则失败，请重试", "error");
				input.select();
				return;
			}

			applyState(response.state);
			input.value = "";
			input.focus();
			setStatus(`已添加${getActionLabel(action)}规则`, "success");
		} catch (error) {
			console.error("[Nolo] Failed to add rule", error);
			setStatus("保存规则失败，请重试", "error");
		}
	});
}

function getSelectedRuleAction() {
	const checkedInput = actionInputs.find((item) => item.checked);
	return checkedInput?.value || "redirect";
}

function getActionLabel(action) {
	return action === "allow" ? "放行" : "拦截";
}

// 将规则列表渲染为 <li> 节点，使用事件委托统一处理子元素的交互
function renderList(rules) {
	siteList.replaceChildren();

	rules.forEach((item) => {
		const li = document.createElement("li");
		const action = item.action;
		const patternText = item.pattern;

		const main = document.createElement("div");
		main.className = "rule-main";

		const badge = document.createElement("span");
		badge.className = `rule-badge ${action}`;
		badge.textContent = getActionLabel(action);

		const pattern = document.createElement("code");
		pattern.textContent = patternText;

		main.append(badge, pattern);

		const actions = document.createElement("div");
		actions.className = "item-ops";

		const toggle = document.createElement("input");
		toggle.type = "checkbox";
		toggle.className = "site-toggle";
		toggle.dataset.ruleId = `${item.id}`;
		toggle.checked = Boolean(item.enabled);
		toggle.setAttribute(
			"aria-label",
			`${item.enabled ? "停用" : "启用"}${getActionLabel(action)}规则：${patternText}`,
		);

		const deleteButton = document.createElement("button");
		deleteButton.type = "button";
		deleteButton.className = "del-btn";
		deleteButton.dataset.ruleId = `${item.id}`;
		deleteButton.textContent = "×";
		deleteButton.setAttribute("aria-label", `删除规则：${patternText}`);

		actions.append(toggle, deleteButton);
		li.append(main, actions);
		siteList.appendChild(li);
	});
}

siteList.addEventListener("change", (event) => {
	const target = event.target;
	if (!(target instanceof HTMLInputElement)) {
		return;
	}
	if (!target.classList.contains("site-toggle")) {
		return;
	}

	const ruleId = getRuleIdFromEventTarget(target);
	if (ruleId === null) {
		return;
	}

	const nextEnabled = target.checked;

	runPopupAction(async () => {
		try {
			const response = await sendMessage({
				type: "SET_RULE_ENABLED",
				ruleId,
				enabled: nextEnabled,
			});

			if (!response?.ok) {
				await initialize();
				setStatus(response?.error || "更新规则失败，请重试", "error");
				return;
			}

			applyState(response.state);
			setStatus(nextEnabled ? "已启用规则" : "已停用规则", "success");
		} catch (error) {
			console.error("[Nolo] Failed to toggle site", error);
			await initialize();
			setStatus("更新规则失败，请重试", "error");
		}
	});
});

siteList.addEventListener("click", (event) => {
	const target = event.target;
	if (!(target instanceof HTMLElement)) {
		return;
	}
	if (!target.classList.contains("del-btn")) {
		return;
	}

	const ruleId = getRuleIdFromEventTarget(target);
	if (ruleId === null) {
		return;
	}

	runPopupAction(async () => {
		try {
			const response = await sendMessage({
				type: "DELETE_RULE",
				ruleId,
			});

			if (!response?.ok) {
				setStatus(response?.error || "更新规则失败，请重试", "error");
				return;
			}

			applyState(response.state);
			setStatus("已删除规则", "success");
		} catch (error) {
			console.error("[Nolo] Failed to delete site", error);
			setStatus("更新规则失败，请重试", "error");
		}
	});
});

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
