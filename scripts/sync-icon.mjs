import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const packagePath = join(root, "package.json");
const iconPath = join(root, "icon.svg");
const pkg = JSON.parse(readFileSync(packagePath, "utf8"));
const svg = readFileSync(iconPath);

pkg.magpie ??= {};
pkg.magpie.icon = `data:image/svg+xml;base64,${svg.toString("base64")}`;

writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`);
