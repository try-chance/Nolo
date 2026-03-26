chrome.storage.onChanged.addListener(() => {
	syncRules();
});

async function syncRules() {
	const data = await chrome.storage.local.get([
		"blockedSites",
		"isGlobalEnabled",
	]);
	const sites = data.blockedSites || [];
	const isGlobalEnabled = data.isGlobalEnabled !== false;

	// 1. 获取旧规则 ID
	const oldRules = await chrome.declarativeNetRequest.getDynamicRules();
	const oldIds = oldRules.map((r) => r.id);

	// 2. 如果全局关闭，新规则就是空数组
	let newRules = [];

	if (isGlobalEnabled) {
		// 3. 过滤出那些“已启用”的站点
		newRules = sites
			.filter((site) => site.enabled)
			.map((site, index) => ({
				id: index + 1,
				priority: 1,
				action: {
					type: "redirect",
					redirect: { extensionPath: "/blocked.html" },
				},
				condition: { urlFilter: `${site.url}`, resourceTypes: ["main_frame"] },
			}));
	}

	// 4. 原子级更新
	await chrome.declarativeNetRequest.updateDynamicRules({
		removeRuleIds: oldIds,
		addRules: newRules,
	});
}
