import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

export type Menu = { title: string; help: string; notice?: string; length: number; initial: number; wrap?: boolean; row: (index: number) => string };

/**
 * Single-select overlay shared by every terminal menu in this package: ↑/↓ (or k/j) move,
 * everything else goes to onKey. Renders accent for selection, dashes for notice, and truncates.
 */
export function list<T>(ctx: ExtensionCommandContext, menu: Menu, onKey: (data: string, index: number, done: (result: T | undefined) => void) => void) {
	return ctx.ui.custom<T | undefined>((tui, theme, _keys, done) => {
		let selected = Math.max(0, menu.initial);
		return {
			invalidate() {},
			render(width) {
				const count = Math.max(1, Math.min(menu.length, 12, tui.terminal.rows - 8));
				const start = Math.max(0, Math.min(selected - Math.floor(count / 2), menu.length - count));
				const lines = [theme.fg("accent", menu.title)];
				for (let i = start; i < Math.min(start + count, menu.length); i++) {
					const text = `${i === selected ? ">" : " "} ${menu.row(i)}`;
					lines.push(i === selected ? theme.fg("accent", text) : text);
				}
				if (menu.length > count) lines.push(theme.fg("dim", `${selected + 1}/${menu.length}`));
				if (menu.notice) lines.push(theme.fg("warning", menu.notice));
				lines.push(theme.fg("dim", menu.help));
				return lines.map((line) => truncateToWidth(line, width));
			},
			handleInput(data) {
				const last = Math.max(0, menu.length - 1);
				if (matchesKey(data, Key.up) || matchesKey(data, "k")) selected = menu.wrap && selected === 0 ? last : Math.max(0, selected - 1);
				else if (matchesKey(data, Key.down) || matchesKey(data, "j")) selected = menu.wrap && selected === last ? 0 : Math.min(last, selected + 1);
				else onKey(data, selected, done);
				tui.requestRender();
			},
		};
	});
}
