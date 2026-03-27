const { getUrlFilterValidationError, normalizeUrlFilter } =
	globalThis.NoloRuleUtils;

// DOM 节点引用
const globalToggle = document.getElementById("globalToggle");
const input = document.getElementById("siteInput");
const addBtn = document.getElementById("addBtn");
const siteList = document.getElementById("siteList");
const statusMessage = document.getElementById("statusMessage");

// Popup 内的串行任务锁，防止用户快速连点发出并发请求
let popupLock = Promise.resolve();

initialize();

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
	globalToggle.checked = Boolean(state?.isGlobalEnabled);
	renderList(Array.isArray(state?.blockedSites) ? state.blockedSites : []);
}

// 从事件目标的 data-site-id 属性中安全提取 siteId
function getSiteIdFromEventTarget(target) {
	if (!(target instanceof HTMLElement)) {
		return null;
	}

	const siteId = Number(target.dataset.siteId);
	return Number.isInteger(siteId) && siteId > 0 ? siteId : null;
}

// 将用户操作加入串行队列，保证不会并发发送多个修改请求
function runPopupAction(task) {
	popupLock = popupLock.catch(() => { }).then(task);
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
			setStatus(
				nextEnabled ? "已开启全局屏蔽" : "已关闭全局屏蔽",
				"success",
			);
		} catch (error) {
			console.error("[Nolo] Failed to update global toggle", error);
			globalToggle.checked = !nextEnabled;
			setStatus("保存全局开关失败，请重试", "error");
		}
	});
});

addBtn.onclick = addSite;

input.addEventListener("keydown", (event) => {
	if (event.key === "Enter") {
		event.preventDefault();
		addSite();
	}
});

function addSite() {
	const urlFilter = normalizeUrlFilter(input.value);
	const validationError = getUrlFilterValidationError(urlFilter);
	if (validationError) {
		setStatus(validationError, "error");
		input.focus();
		return;
	}

	runPopupAction(async () => {
		try {
			const response = await sendMessage({
				type: "ADD_SITE",
				urlFilter,
			});

			if (!response?.ok) {
				setStatus(response?.error || "保存规则失败，请重试", "error");
				input.select();
				return;
			}

			applyState(response.state);
			input.value = "";
			input.focus();
			setStatus("已添加 urlFilter 规则", "success");
		} catch (error) {
			console.error("[Nolo] Failed to add site", error);
			setStatus("保存规则失败，请重试", "error");
		}
	});
}

// 将规则列表渲染为 <li> 节点，使用事件委托统一处理子元素的交互
function renderList(sites) {
	siteList.replaceChildren();

	sites.forEach((item) => {
		const li = document.createElement("li");

		const label = document.createElement("span");
		label.textContent = item.urlFilter;

		const actions = document.createElement("div");
		actions.className = "item-ops";

		const toggle = document.createElement("input");
		toggle.type = "checkbox";
		toggle.className = "site-toggle";
		toggle.dataset.siteId = `${item.id}`;
		toggle.checked = Boolean(item.enabled);
		toggle.setAttribute(
			"aria-label",
			`${item.enabled ? "停用" : "启用"}规则：${item.urlFilter}`,
		);

		const deleteButton = document.createElement("button");
		deleteButton.type = "button";
		deleteButton.className = "del-btn";
		deleteButton.dataset.siteId = `${item.id}`;
		deleteButton.textContent = "×";
		deleteButton.setAttribute("aria-label", `删除规则：${item.urlFilter}`);

		actions.append(toggle, deleteButton);
		li.append(label, actions);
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

	const siteId = getSiteIdFromEventTarget(target);
	if (siteId === null) {
		return;
	}

	const nextEnabled = target.checked;

	runPopupAction(async () => {
		try {
			const response = await sendMessage({
				type: "SET_SITE_ENABLED",
				siteId,
				enabled: nextEnabled,
			});

			if (!response?.ok) {
				await initialize();
				setStatus(response?.error || "更新规则失败，请重试", "error");
				return;
			}

			applyState(response.state);
			setStatus(
				nextEnabled ? "已启用规则" : "已停用规则",
				"success",
			);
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

	const siteId = getSiteIdFromEventTarget(target);
	if (siteId === null) {
		return;
	}

	runPopupAction(async () => {
		try {
			const response = await sendMessage({
				type: "DELETE_SITE",
				siteId,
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
