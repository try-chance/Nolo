# Nolo (Nolook)

Nolo is a Chrome extension for pages you’d rather stop visiting. Add a rule once. The next time you follow a matching link, Nolo opens its block page with the original URL hidden.

## Using Nolo

1. Open the popup, select **拦截** (Block), paste a URL or enter a Chrome `urlFilter` pattern, and click **添加** (Add). Select **放行** (Allow) to add an exception that takes priority over a matching block rule.
2. Expand **管理已有规则** (Manage saved rules) to enable, disable, or delete a rule. The list stays collapsed when you open the popup. Use the switch at the top to pause or resume all rules at once.
3. If a page is blocked unexpectedly, expand **查看详情** (View details) on the block page to see the matched rule and original URL.

## Rule backups

Open **管理已有规则** and select **导出规则** to save all rules, including disabled ones, to `nolo-backup.json`. The file contains rule patterns in plain text. Keep it private.

Select **导入规则** to merge a backup. Nolo skips duplicates, keeps existing rules and their enabled states, and leaves the global switch unchanged. An invalid backup is rejected in full.

## Preview

<div align="center">
<img width="360" alt="Nolo popup with saved rules expanded, showing the import and export buttons above the block and allow rules" src="docs/images/popup.png" />
</div>

<br />

<div align="center">
<img width="840" alt="Nolo block page with the matched rule and original URL hidden under View details" src="docs/images/blocked.png" />
</div>

## Build & Install

Load the folder as an unpacked extension in your Chromium-based browser (Extensions -> Developer mode -> Load unpacked).

## Privacy & Permissions

Nolo processes URLs locally and never uploads your browsing data or rules.

- `declarativeNetRequest` and `<all_urls>` let Chrome apply your block and allow rules across sites.
- `storage` saves your rules and settings in `chrome.storage.local` on this device.
- `webNavigation` lets Nolo temporarily hold page URLs in memory. When a page is blocked, Nolo saves the original URL in the block page’s history entry so you can view it after refreshing or going back.

## Development

Run `npm ci` to install the development tools. Use `npm run fmt` to format files, `npm run fmt:check` to check formatting, `npm run lint` to check JavaScript, and `npm test` to run the tests.

## License

Nolo is licensed under the [MIT License](LICENSE).
