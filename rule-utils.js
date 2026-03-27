(function initializeRuleUtils(globalScope) {
	function normalizeUrlFilter(value) {
		return String(value || "").trim();
	}

	function getUrlFilterValidationError(value) {
		if (!value) {
			return "请输入 urlFilter 规则";
		}

		if (/\s/.test(value)) {
			return "urlFilter 规则中不能包含空白字符";
		}

		if (!/^[\x20-\x7E]+$/.test(value)) {
			return "urlFilter 规则仅支持 ASCII 字符";
		}

		if (value.startsWith("||*")) {
			return "urlFilter 不能以 ||* 开头";
		}

		return "";
	}

	function isValidSiteId(siteId) {
		return Number.isInteger(siteId) && siteId > 0;
	}

	function normalizeState(data) {
		const storedSites = Array.isArray(data?.blockedSites) ? data.blockedSites : [];
		const blockedSites = [];
		const seenIds = new Set();
		let maxSiteId = 0;

		for (const site of storedSites) {
			const id = Number(site?.id);
			const urlFilter = normalizeUrlFilter(site?.urlFilter || "");
			const enabled = site?.enabled !== false;

			if (
				!isValidSiteId(id) ||
				seenIds.has(id) ||
				getUrlFilterValidationError(urlFilter)
			) {
				continue;
			}

			blockedSites.push({ id, urlFilter, enabled });
			seenIds.add(id);
			maxSiteId = Math.max(maxSiteId, id);
		}

		const rawNextSiteId = Number(data?.nextSiteId);
		const nextSiteId =
			Number.isInteger(rawNextSiteId) && rawNextSiteId > maxSiteId
				? rawNextSiteId
				: maxSiteId + 1;

		return {
			blockedSites,
			isGlobalEnabled: data?.isGlobalEnabled !== false,
			nextSiteId: Math.max(nextSiteId, 1),
		};
	}

	function serializeState(state) {
		return {
			blockedSites: state.blockedSites.map((site) => ({
				id: site.id,
				urlFilter: site.urlFilter,
				enabled: site.enabled,
			})),
			isGlobalEnabled: state.isGlobalEnabled,
			nextSiteId: state.nextSiteId,
		};
	}

	function areStatesEqual(left, right) {
		return JSON.stringify(left) === JSON.stringify(right);
	}

	function buildDynamicRules(state, blockedPagePath = "/blocked.html") {
		if (!state.isGlobalEnabled) {
			return [];
		}

		return state.blockedSites
			.filter((site) => site.enabled)
			.map((site) => ({
				id: site.id,
				priority: 1,
				action: {
					type: "redirect",
					redirect: {
						extensionPath: `${blockedPagePath}?ruleId=${site.id}`,
					},
				},
				condition: {
					urlFilter: site.urlFilter,
					resourceTypes: ["main_frame"],
				},
			}));
	}

	const api = {
		areStatesEqual,
		buildDynamicRules,
		getUrlFilterValidationError,
		isValidSiteId,
		normalizeState,
		normalizeUrlFilter,
		serializeState,
		STORAGE_KEYS: ["blockedSites", "isGlobalEnabled", "nextSiteId"],
	};

	if (typeof module !== "undefined" && module.exports) {
		module.exports = api;
	}

	globalScope.NoloRuleUtils = api;
})(typeof globalThis !== "undefined" ? globalThis : self);
