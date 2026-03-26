const globalToggle = document.getElementById("globalToggle");
const input = document.getElementById("siteInput");
const addBtn = document.getElementById("addBtn");
const siteList = document.getElementById("siteList");

// 初始化：加载已保存的列表
chrome.storage.local.get(["blockedSites", "isGlobalEnabled"], (res) => {
	const sites = res.blockedSites || [];
	const globalEnabled = res.isGlobalEnabled !== false; // 默认为 true
	globalToggle.checked = globalEnabled;
	renderList(sites);
});

globalToggle.onchange = () => {
	chrome.storage.local.set({ isGlobalEnabled: globalToggle.checked });
};

// 添加逻辑也要改：存入对象而非字符串
addBtn.onclick = () => {
	const url = input.value.trim().toLowerCase();
	if (!url) return;
	chrome.storage.local.get(["blockedSites"], (res) => {
		const sites = res.blockedSites || [];
		sites.push({ url, enabled: true });
		chrome.storage.local.set({ blockedSites: sites }, () => {
			renderList(sites);
			input.value = "";
		});
	});
};

function renderList(sites) {
	siteList.innerHTML = "";
	sites.forEach((item, index) => {
		const li = document.createElement("li");
		li.innerHTML = `
      <span>${item.url}</span>
      <div class="item-ops">
        <input type="checkbox" class="site-toggle" data-index="${index}" ${item.enabled ? "checked" : ""}>
        <span class="del-btn" data-index="${index}">×</span>
      </div>
    `;
		siteList.appendChild(li);
	});
}

// 代理监听列表里的点击（开关或删除）
siteList.onclick = (e) => {
	const index = e.target.dataset.index;
	if (index === undefined) return;

	chrome.storage.local.get(["blockedSites"], (res) => {
		const sites = res.blockedSites || [];
		if (e.target.classList.contains("site-toggle")) {
			sites[index].enabled = e.target.checked;
		} else if (e.target.classList.contains("del-btn")) {
			sites.splice(index, 1);
		}
		chrome.storage.local.set({ blockedSites: sites }, () => renderList(sites));
	});
};
