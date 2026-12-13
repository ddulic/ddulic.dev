// remark-math pairs `$` signs within one paragraph (or one table cell) into
// inline KaTeX, so a sentence with two prices ("$0.010 ... $0.016") renders as
// one italic formula with the words between them run together. Prices in prose
// must be written `\$0.010`. Fail the build when a paragraph or table cell has
// two or more unescaped `$` outside code and at least one sits before a number.
// Usage: node scripts/check-dollar-math.mjs [file.md ...] (default: every post)
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = "src/content/posts";
const files =
	process.argv.length > 2
		? process.argv.slice(2)
		: readdirSync(dir)
				.filter((f) => f.endsWith(".md"))
				.map((f) => join(dir, f));

// Each unit is a paragraph, or a single table cell, with its first line number.
function units(text) {
	const out = [];
	let block = [];
	let start = 0;
	let fenced = false;
	const flush = () => {
		if (!block.length) return;
		if (block.every((l) => l.trim().startsWith("|"))) {
			block.forEach((l, k) => {
				for (const cell of l.split("|")) out.push({ line: start + k, text: cell });
			});
		} else {
			out.push({ line: start, text: block.join("\n") });
		}
		block = [];
	};
	text.split("\n").forEach((line, i) => {
		if (/^\s*(```|~~~)/.test(line)) {
			flush();
			fenced = !fenced;
			return;
		}
		if (fenced) return;
		if (line.trim() === "") return flush();
		if (!block.length) start = i + 1;
		block.push(line);
	});
	flush();
	return out;
}

let bad = 0;
for (const file of files) {
	for (const u of units(readFileSync(file, "utf8"))) {
		const prose = u.text.replace(/`[^`\n]*`/g, "");
		const dollars = prose.match(/(?<!\\)\$/g) ?? [];
		if (dollars.length >= 2 && /(?<!\\)\$\d/.test(prose)) {
			console.error(
				`${file}:${u.line}: "$" before a number gets paired into KaTeX math, write "\\$": ${prose.trim().slice(0, 100)}`,
			);
			bad++;
		}
	}
}
if (bad) process.exit(1);
console.log(`no paired currency "$" in ${files.length} posts`);
