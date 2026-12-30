import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HELPER_BINARY = path.resolve(
	__dirname,
	"..",
	"Loom Computer Use.app",
	"Contents",
	"MacOS",
	"LoomComputerUse",
);

function waitForSocket(socketPath, timeoutMs = 5000) {
	const deadline = Date.now() + timeoutMs;
	return new Promise((resolve, reject) => {
		const check = () => {
			if (fs.existsSync(socketPath)) {
				resolve();
				return;
			}
			if (Date.now() > deadline) {
				reject(new Error(`Timed out waiting for socket at ${socketPath}`));
				return;
			}
			setTimeout(check, 50);
		};
		check();
	});
}

function sendCommand(socketPath, cmd, args = undefined, id = `req-${Date.now()}-${Math.random()}`) {
	return new Promise((resolve, reject) => {
		const client = net.createConnection(socketPath);
		let buffer = "";
		let settled = false;

		const finish = (err, res) => {
			if (settled) return;
			settled = true;
			client.destroy();
			if (err) reject(err);
			else resolve(res);
		};

		client.setTimeout(5000, () => {
			finish(new Error(`Timeout waiting for response to ${cmd}`));
		});

		client.on("error", (err) => finish(err));

		client.on("connect", () => {
			const payload = args === undefined ? { id, cmd } : { id, cmd, args };
			client.write(`${JSON.stringify(payload)}\n`);
		});

		client.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			const nl = buffer.indexOf("\n");
			if (nl !== -1) {
				const line = buffer.slice(0, nl);
				try {
					const parsed = JSON.parse(line);
					finish(null, parsed);
				} catch (err) {
					finish(new Error(`Invalid JSON response: ${line}`));
				}
			}
		});
	});
}

function waitForExit(child, timeoutMs = 5000) {
	if (child.exitCode !== null) {
		return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
	}
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(new Error("Daemon did not exit in time"));
		}, timeoutMs);
		child.once("exit", (code, signal) => {
			clearTimeout(timer);
			resolve({ code, signal });
		});
	});
}

test(
	"Swift helper daemon smoke test (wire contract, blocklist, lifecycle)",
	{ skip: process.platform !== "darwin" },
	async () => {
		assert.ok(fs.existsSync(HELPER_BINARY), `Expected compiled binary at ${HELPER_BINARY}`);

		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-cu-smoke-"));
		const socketPath = path.join(tmpDir, "cu.sock");

		const child = spawn(HELPER_BINARY, ["--socket", socketPath, "--idle-timeout", "60"], {
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stderr = "";
		child.stderr.on("data", (d) => {
			stderr += d.toString("utf8");
		});

		try {
			await waitForSocket(socketPath);

			// Verify socket file mode is 0600 (owner read/write only).
			const mode = fs.statSync(socketPath).mode & 0o777;
			assert.equal(mode, 0o600, `Expected socket mode 0600, got ${mode.toString(8)}`);

			// 1. ping
			const ping = await sendCommand(socketPath, "ping", undefined, "ping-1");
			assert.equal(ping.id, "ping-1");
			assert.equal(ping.ok, true);
			assert.equal(typeof ping.data.version, "string");
			assert.equal(ping.data.pid, child.pid);
			assert.equal(typeof ping.data.uptimeSec, "number");
			assert.equal(typeof ping.data.binaryPath, "string");
			assert.ok(ping.data.binaryPath.endsWith("LoomComputerUse"));

			// 2. permissions
			const perms = await sendCommand(socketPath, "permissions", undefined, "perm-1");
			assert.equal(perms.ok, true);
			assert.equal(perms.data.supported, true);
			assert.equal(typeof perms.data.accessibility, "boolean");
			assert.equal(typeof perms.data.screenRecording, "boolean");
			assert.ok(typeof perms.data.helperPath === "string" || perms.data.helperPath === null);

			// 2b. grant with openSettings: false returns structured grant payload without opening UI
			const grant = await sendCommand(socketPath, "grant", { openSettings: false }, "grant-1");
			assert.equal(grant.ok, true);
			assert.equal(grant.data.prompted, true);
			assert.equal(typeof grant.data.accessibility, "boolean");
			assert.equal(typeof grant.data.screenRecording, "boolean");
			assert.equal(grant.data.openedSettings, false);

			// 3. list_apps
			const appsRes = await sendCommand(socketPath, "list_apps", undefined, "apps-1");
			assert.equal(appsRes.ok, true);
			assert.ok(Array.isArray(appsRes.data.apps));
			assert.ok(appsRes.data.apps.length > 0, "Expected at least one running app on macOS");
			for (const app of appsRes.data.apps.slice(0, 5)) {
				assert.equal(typeof app.name, "string");
				assert.equal(typeof app.pid, "number");
				assert.equal(typeof app.hidden, "boolean");
				assert.equal(typeof app.windowCount, "number");
			}

			// 4. ForbiddenTargets hard blocklist
			const blockedBundles = [
				"com.apple.systempreferences",
				"com.1password.1password",
				"com.apple.dock",
			];
			for (const bundleId of blockedBundles) {
				const launchRes = await sendCommand(socketPath, "launch_app", { bundleId });
				assert.equal(launchRes.ok, false, `launch_app should block ${bundleId}`);
				assert.equal(launchRes.error.code, "forbidden_target");

				const stateRes = await sendCommand(socketPath, "get_app_state", { bundleId });
				assert.equal(stateRes.ok, false, `get_app_state should block ${bundleId}`);
				assert.equal(stateRes.error.code, "forbidden_target");

				const clickRes = await sendCommand(socketPath, "click", { bundleId, x: 10, y: 10 });
				assert.equal(clickRes.ok, false, `click should block ${bundleId}`);
				assert.equal(clickRes.error.code, "forbidden_target");
			}

			// Case-insensitive blocklist check
			const upperRes = await sendCommand(socketPath, "launch_app", {
				bundleId: "COM.APPLE.SYSTEMPREFERENCES",
			});
			assert.equal(upperRes.ok, false);
			assert.equal(upperRes.error.code, "forbidden_target");

			// 4b. Confused-deputy protection: mismatched (bundleId, pid) must be rejected.
			const targetApp = appsRes.data.apps.find(
				(app) =>
					typeof app.bundleId === "string" &&
					app.bundleId.length > 0 &&
					app.pid > 0 &&
					(app.bundleId.toLowerCase() === "com.apple.finder" ||
						!app.bundleId.toLowerCase().startsWith("com.apple.")),
			);
			assert.ok(targetApp, "Expected at least one non-forbidden running app with bundleId and pid");
			const mismatchedRes = await sendCommand(socketPath, "get_app_state", {
				bundleId: "com.example.not-the-same-app",
				pid: targetApp.pid,
			});
			assert.equal(mismatchedRes.ok, false, "Mismatched (bundleId, pid) must be rejected");
			assert.equal(mismatchedRes.error.code, "invalid_arg");

			// 4c. Case-insensitive bundleId lookup (both launch_app alreadyRunning and get_app_state).
			const mixedCaseApp = appsRes.data.apps.find(
				(app) =>
					typeof app.bundleId === "string" &&
					app.bundleId !== app.bundleId.toLowerCase() &&
					app.pid > 0 &&
					app.bundleId.toLowerCase() !== "com.apple.systempreferences" &&
					app.bundleId.toLowerCase() !== "com.apple.dock" &&
					app.bundleId.toLowerCase() !== "com.apple.loginwindow" &&
					app.bundleId.toLowerCase() !== "com.1password.1password",
			);
			if (mixedCaseApp) {
				const lowerId = mixedCaseApp.bundleId.toLowerCase();
				const upperId = mixedCaseApp.bundleId.toUpperCase();
				const stateLower = await sendCommand(socketPath, "get_app_state", {
					bundleId: lowerId,
					includeScreenshot: false,
				});
				assert.equal(stateLower.ok, true, `get_app_state should match ${mixedCaseApp.bundleId} using ${lowerId}`);
				assert.equal(stateLower.data.app.pid, mixedCaseApp.pid);
				assert.equal(stateLower.data.app.bundleId, mixedCaseApp.bundleId);

				// BUG-3 regression: all returned frame coordinates must be numbers, never strings.
				const assertNumericFrame = (frame, label) => {
					if (!frame) return;
					for (const key of ["x", "y", "width", "height"]) {
						assert.equal(typeof frame[key], "number", `${label}.frame.${key} should be number, got ${typeof frame[key]}`);
						assert.ok(Number.isFinite(frame[key]), `${label}.frame.${key} should be finite`);
					}
				};
				assertNumericFrame(stateLower.data.app.frame, "app");
				for (const elem of stateLower.data.elements ?? []) {
					assertNumericFrame(elem.frame, `element(${elem.ref})`);
				}

				// BUG-9 regression: no repeated AXApplication nodes in BFS output.
				const appRoleCount = (stateLower.data.elements ?? []).filter((e) => e.role === "AXApplication").length;
				assert.ok(appRoleCount <= 1, `Expected at most 1 AXApplication node, got ${appRoleCount}`);

				const launchUpper = await sendCommand(socketPath, "launch_app", {
					bundleId: upperId,
				});
				assert.equal(launchUpper.ok, true, `launch_app should match running ${mixedCaseApp.bundleId} using ${upperId}`);
				assert.equal(launchUpper.data.alreadyRunning, true);
				assert.equal(launchUpper.data.pid, mixedCaseApp.pid);
			}

			// At least one running app with a real layer-0 window should report windowCount >= 1.
			const appsWithWindows = appsRes.data.apps.filter((app) => app.windowCount >= 1);
			assert.ok(appsWithWindows.length > 0, "Expected at least one running app with windowCount >= 1");

			// 5. Invalid arguments & unknown commands
			const missingArg = await sendCommand(socketPath, "launch_app", {});
			assert.equal(missingArg.ok, false);
			assert.equal(missingArg.error.code, "invalid_arg");

			const unknownCmd = await sendCommand(socketPath, "nonexistent_cmd", {});
			assert.equal(unknownCmd.ok, false);
			assert.equal(unknownCmd.error.code, "invalid_arg");

			// 6. shutdown & clean exit + socket cleanup
			const shutdown = await sendCommand(socketPath, "shutdown", undefined, "shut-1");
			assert.equal(shutdown.ok, true);
			assert.equal(shutdown.data.stopping, true);

			const exit = await waitForExit(child, 5000);
			assert.equal(exit.code, 0, `Expected clean exit 0, got ${JSON.stringify(exit)}, stderr=${stderr}`);
			assert.equal(fs.existsSync(socketPath), false, "Socket file should be removed on clean shutdown");
		} finally {
			if (child.exitCode === null) {
				child.kill("SIGKILL");
			}
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	},
);
