import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const python = path.join(
  root,
  ".recovery",
  "venv",
  process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
);
const child = spawn(
  python,
  [path.join(root, "scripts/recovery/recover.py"), ...process.argv.slice(2)],
  { cwd: root, env: process.env, stdio: "inherit", windowsHide: true },
);
child.on("error", () => {
  console.error(
    "Recovery environment unavailable; create .recovery/venv and install the pinned requirements.",
  );
  process.exitCode = 1;
});
child.on("exit", (code) => {
  process.exitCode = code ?? 1;
});
