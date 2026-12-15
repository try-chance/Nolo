(function initializeRuleUtils(globalScope) {
	const RULE_ACTIONS = Object.freeze({
		REDIRECT: "redirect",
		ALLOW: "allow",
	});
	const PATTERN_TYPES = Object.freeze({
		URL_FILTER: "urlFilter",
		REGEX_FILTER: "regexFilter",
	});
	const REDIRECT_RULE_PRIORITY = 10;
	const ALLOW_RULE_PRIORITY = 100;
	const BACKUP_VERSION = 1;

	function normalizeRulePattern(value) {
		return String(value || "").trim();
	}

	function normalizeRuleAction(value) {
		const action = String(value || "").trim();
		return Object.values(RULE_ACTIONS).includes(action) ? action : "";
	}

	function normalizePatternType(value) {
		const patternType = String(value || "").trim();
		return Object.values(PATTERN_TYPES).includes(patternType) ? patternType : "";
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

	function isValidRuleId(ruleId) {
		return Number.isInteger(ruleId) && ruleId > 0;
	}

	function getRuleActionValidationError(action) {
		if (normalizeRuleAction(action)) {
			return "";
		}

		return "无效的规则类型";
	}

	function getPatternTypeValidationError(patternType) {
		if (normalizePatternType(patternType)) {
			return "";
		}

		return "无效的规则匹配类型";
	}

	function getPatternValidationError(patternType, pattern) {
		if (patternType === PATTERN_TYPES.URL_FILTER) {
			return getUrlFilterValidationError(pattern);
		}

		if (patternType === PATTERN_TYPES.REGEX_FILTER) {
			if (!pattern) {
				return "请输入 regexFilter 规则";
			}

			if (!/^[\x20-\x7E]+$/.test(pattern)) {
				return "regexFilter 规则仅支持 ASCII 字符";
			}

			return "";
		}

		return "无效的规则匹配类型";
	}

	function getRuleValidationError(rule) {
		const actionError = getRuleActionValidationError(rule?.action);
		if (actionError) {
			return actionError;
		}

		const patternTypeError = getPatternTypeValidationError(rule?.patternType);
		if (patternTypeError) {
			return patternTypeError;
		}

		return getPatternValidationError(rule.patternType, rule.pattern);
	}

	function normalizeStoredRule(rule) {
		const id = Number(rule?.id);
		const action = normalizeRuleAction(rule?.action ?? RULE_ACTIONS.REDIRECT);
		const patternType = normalizePatternType(rule?.patternType ?? PATTERN_TYPES.URL_FILTER);
		const pattern = normalizeRulePattern(rule?.pattern);
		const enabled = rule?.enabled !== false;

		return { id, action, patternType, pattern, enabled };
	}

	function normalizeState(data) {
		const storedRules = Array.isArray(data?.rules) ? data.rules : [];
		const rules = [];
		const seenIds = new Set();
		let maxRuleId = 0;

		for (const storedRule of storedRules) {
			const rule = normalizeStoredRule(storedRule);

			if (!isValidRuleId(rule.id) || seenIds.has(rule.id) || getRuleValidationError(rule)) {
				continue;
			}

			rules.push(rule);
			seenIds.add(rule.id);
			maxRuleId = Math.max(maxRuleId, rule.id);
		}

		const rawNextRuleId = Number(data?.nextRuleId);
		const nextRuleId =
			Number.isInteger(rawNextRuleId) && rawNextRuleId > maxRuleId ? rawNextRuleId : maxRuleId + 1;

		return {
			rules,
			isGlobalEnabled: data?.isGlobalEnabled !== false,
			nextRuleId,
		};
	}

	function serializeState(state) {
		return {
			rules: state.rules.map((rule) => ({
				id: rule.id,
				action: rule.action,
				patternType: rule.patternType,
				pattern: rule.pattern,
				enabled: rule.enabled,
			})),
			isGlobalEnabled: state.isGlobalEnabled,
			nextRuleId: state.nextRuleId,
		};
	}

	function areStatesEqual(left, right) {
		return JSON.stringify(left) === JSON.stringify(right);
	}

	function exportRuleBackup(rules) {
		const backup = rules.map(({ action, patternType, pattern, enabled }) => ({
			action,
			patternType,
			pattern,
			enabled,
		}));
		return JSON.stringify({ version: BACKUP_VERSION, rules: backup }, null, 2);
	}

	function parseRuleBackup(text) {
		let backup;
		try {
			backup = JSON.parse(text);
		} catch {
			throw new Error("无法解析 JSON，请选择 Nolo 备份文件");
		}
		if (backup?.version !== BACKUP_VERSION || !Array.isArray(backup.rules)) {
			throw new Error("不支持的备份格式或版本");
		}

		return backup.rules.map((item, index) => {
			if (
				typeof item?.action !== "string" ||
				typeof item.patternType !== "string" ||
				typeof item.pattern !== "string" ||
				typeof item.enabled !== "boolean"
			) {
				throw new Error(`第 ${index + 1} 条规则的字段缺失或类型错误`);
			}
			const rule = {
				action: normalizeRuleAction(item.action),
				patternType: normalizePatternType(item.patternType),
				pattern: normalizeRulePattern(item.pattern),
				enabled: item.enabled,
			};
			const error = getRuleValidationError(rule);
			if (error) throw new Error(`第 ${index + 1} 条规则：${error}`);
			return rule;
		});
	}

	function ruleKey({ action, patternType, pattern }) {
		return JSON.stringify([action, patternType, pattern]);
	}

	function mergeRules(state, incoming) {
		const seen = new Set(state.rules.map(ruleKey));
		const rules = [...state.rules];
		let nextRuleId = state.nextRuleId;
		for (const rule of incoming) {
			const key = ruleKey(rule);
			if (seen.has(key)) continue;
			seen.add(key);
			rules.push({ ...rule, id: nextRuleId++ });
		}
		return { ...state, rules, nextRuleId };
	}

	function* activeRules(state) {
		if (!state.isGlobalEnabled) return;
		for (const rule of state.rules) {
			if (rule.enabled) yield rule;
		}
	}

	function hasActiveRedirect(state) {
		for (const rule of activeRules(state)) {
			if (rule.action === RULE_ACTIONS.REDIRECT) return true;
		}
		return false;
	}

	function buildDynamicRules(state, blockedPagePath = "/blocked.html") {
		return Array.from(activeRules(state), (rule) => {
			const action =
				rule.action === RULE_ACTIONS.ALLOW
					? { type: RULE_ACTIONS.ALLOW }
					: {
							type: RULE_ACTIONS.REDIRECT,
							redirect: {
								extensionPath: `${blockedPagePath}?ruleId=${rule.id}`,
							},
						};

			return {
				id: rule.id,
				priority: rule.action === RULE_ACTIONS.ALLOW ? ALLOW_RULE_PRIORITY : REDIRECT_RULE_PRIORITY,
				action,
				condition: {
					[rule.patternType]: rule.pattern,
					resourceTypes: ["main_frame"],
				},
			};
		});
	}

	const api = {
		areStatesEqual,
		buildDynamicRules,
		exportRuleBackup,
		getPatternValidationError,
		getRuleActionValidationError,
		getRuleValidationError,
		getUrlFilterValidationError,
		hasActiveRedirect,
		isValidRuleId,
		mergeRules,
		normalizePatternType,
		normalizeRuleAction,
		normalizeRulePattern,
		normalizeState,
		parseRuleBackup,
		serializeState,
		PATTERN_TYPES,
		RULE_ACTIONS,
		STORAGE_KEYS: ["rules", "isGlobalEnabled", "nextRuleId"],
	};

	if (typeof module !== "undefined" && module.exports) {
		module.exports = api;
	}

	globalScope.NoloRuleUtils = api;
})(typeof globalThis !== "undefined" ? globalThis : self);
