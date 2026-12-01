import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildCodexMcpAddArgs,
  createInstalledConfig,
  findPackageRoot,
  parseSetupArgs,
  resolveInstalledPackageRoot,
  runSetup,
  validateNodeVersion,
  validateRuntimeManifest
} from "../src/installer/setup.js";

describe("one-command installer", () => {
  test("parses safe cross-platform setup defaults and overrides", () => {
    expect(parseSetupArgs(["install"])).toEqual(expect.objectContaining({
      serverName: "c2000-multicore",
      scope: "user",
      register: true,
      installSkill: true,
      doctor: true
    }));
    expect(parseSetupArgs([
      "install",
      "--scope", "project",
      "--workspace", "D:/firmware",
      "--config", "custom.json",
      "--no-skill",
      "--json"
    ])).toEqual(expect.objectContaining({
      scope: "project",
      workspace: "D:/firmware",
      configPath: "custom.json",
      installSkill: false,
      json: true
    }));
  });

  test("rejects a package built for a different OS, architecture, or Node ABI", () => {
    const manifest = {
      version: "0.5.0",
      platform: "darwin",
      arch: "arm64",
      nodeModulesAbi: "127",
      entrypoints: { proxy: "index.js" }
    };
    expect(() => validateRuntimeManifest(manifest, {
      platform: "win32",
      arch: "x64",
      nodeModulesAbi: "127"
    })).toThrow(/darwin-arm64.*win32-x64/);
    expect(() => validateRuntimeManifest(manifest, {
      platform: "darwin",
      arch: "arm64",
      nodeModulesAbi: "115"
    })).toThrow(/ABI 127.*ABI 115/);
  });

  test("accepts the supported Node LTS versions covered by installer CI and native dependencies", () => {
    for (const version of ["v20.19.0", "20.20.1", "v22.12.0", "v22.17.1", "v24.0.0", "v24.6.0"]) {
      expect(() => validateNodeVersion(version)).not.toThrow();
    }
    for (const version of ["v20.10.0", "v21.7.3", "v22.11.0", "v23.11.1", "v25.0.0"]) {
      expect(() => validateNodeVersion(version)).toThrow(/Node\.js .* is unsupported/);
    }
    expect(() => validateNodeVersion("not-a-version")).toThrow(/Could not parse/);
  });

  test("builds the documented Codex CLI registration command without a shell", () => {
    expect(buildCodexMcpAddArgs(
      "c2000-multicore",
      "C:\\Program Files\\c2000\\index.js",
      "C:\\Users\\me\\c2000.json",
      "C:\\Program Files\\nodejs\\node.exe"
    )).toEqual([
      "mcp", "add", "c2000-multicore",
      "--env", "C2000_MCP_CONFIG=C:\\Users\\me\\c2000.json",
      "--",
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\Program Files\\c2000\\index.js"
    ]);
  });

  test("wraps the installed MCP entrypoint with the restart-safe stdio supervisor", () => {
    expect(buildCodexMcpAddArgs(
      "c2000-multicore",
      "C:\\Program Files\\c2000\\dist\\src\\index.js",
      "C:\\Users\\me\\c2000.json",
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\Program Files\\c2000\\scripts\\mcp-supervisor.mjs",
      "C:\\Program Files\\c2000\\current.json"
    )).toEqual([
      "mcp", "add", "c2000-multicore",
      "--env", "C2000_MCP_CONFIG=C:\\Users\\me\\c2000.json",
      "--",
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\Program Files\\c2000\\scripts\\mcp-supervisor.mjs",
      "--initial-delay-ms", "1000",
      "--max-delay-ms", "10000",
      "--max-restarts", "5",
      "--current-pointer", "C:\\Program Files\\c2000\\current.json",
      "--",
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\Program Files\\c2000\\dist\\src\\index.js"
    ]);
  });

  test("generates an absolute durable runtime configuration", () => {
    const workspace = path.resolve("firmware");
    const runtime = path.resolve("runtime");
    const config = createInstalledConfig(workspace, runtime) as {
      ccs: { workspacePath: string };
      filesystem: { allowedReadRoots: string[] };
      programSearchRoots: string[];
      daemon: { runtimeDir: string };
      storage: { sqlitePath: string };
    };
    expect(config.ccs.workspacePath).toBe(workspace);
    expect(config.filesystem.allowedReadRoots).toEqual([workspace]);
    expect(config.programSearchRoots).toEqual([workspace]);
    expect(config.daemon.runtimeDir).toBe(runtime);
    expect(config.storage.sqlitePath).toBe(path.join(runtime, "c2000-debugd.sqlite"));
    expect(createInstalledConfig(undefined, runtime, workspace)).toMatchObject({
      ccs: { scriptingMode: "auto" },
      filesystem: { allowedReadRoots: [workspace] },
      programSearchRoots: [workspace]
    });
    expect(createInstalledConfig(undefined, runtime, workspace).ccs).not.toHaveProperty("workspacePath");
  });

  test("publishes changed same-version runtimes beside an in-use runtime and reuses the active slot", async () => {
    const temporary = await mkdtemp(path.join(os.tmpdir(), "c2000-installer-force-test-"));
    try {
      const packageRoot = path.join(temporary, "package");
      const installRoot = path.join(temporary, "install");
      const version = "9.9.9";
      const installDirectory = path.join(installRoot, "versions", `${version}-${process.platform}-${process.arch}`);
      const newManifest = {
        version,
        builtAt: "2026-08-24T01:00:00.000Z",
        sourceRevision: "new-revision",
        sourceDirty: false,
        platform: process.platform,
        arch: process.arch,
        nodeModulesAbi: process.versions.modules,
        entrypoints: { proxy: "index.js" }
      };
      const oldManifest = {
        ...newManifest,
        builtAt: "2026-07-31T00:00:00.000Z",
        sourceRevision: "old-revision"
      };

      await mkdir(path.join(packageRoot, "dist", "src"), { recursive: true });
      await mkdir(path.join(packageRoot, "scripts"), { recursive: true });
      await writeFile(path.join(packageRoot, "dist", "src", "index.js"), "new-runtime");
      await writeFile(path.join(packageRoot, "dist", "src", "runtime-manifest.json"), JSON.stringify(newManifest));
      await writeFile(path.join(packageRoot, "scripts", "c2000-mcp-doctor.mjs"), "");
      await writeFile(path.join(packageRoot, "scripts", "mcp-supervisor.mjs"), "");
      await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({ name: "c2000-multicore-mcp" }));
      await mkdir(path.join(installDirectory, "dist", "src"), { recursive: true });
      await writeFile(path.join(installDirectory, "dist", "src", "index.js"), "old-runtime");
      await writeFile(path.join(installDirectory, "dist", "src", "runtime-manifest.json"), JSON.stringify(oldManifest));

      const baseArgs = [
        "install", "--install-root", installRoot, "--default-workspace", temporary,
        "--no-register", "--no-skill", "--no-doctor"
      ];
      const dependencies = { packageRoot, homeDirectory: path.join(temporary, "home"), cwd: temporary };
      const upgraded = await runSetup(parseSetupArgs(baseArgs), dependencies);
      expect(upgraded.runtimeAction).toBe("installed-side-by-side");
      expect(upgraded.installDirectory).not.toBe(installDirectory);
      expect(upgraded.installDirectory).toContain(`${installDirectory}-build`);
      expect(upgraded.sourceRevision).toBe("new-revision");
      expect(await readFile(upgraded.entrypoint, "utf8")).toBe("new-runtime");
      expect(await readFile(upgraded.supervisorEntrypoint, "utf8")).toBe("");
      expect(await readFile(path.join(installDirectory, "dist", "src", "index.js"), "utf8")).toBe("old-runtime");

      const boardConfig = {
        ccs: { installPath: "C:/ti/ccs1281/ccs", workspacePath: "old-workspace" },
        boards: [{ boardId: "test-board", probeSerial: "test-probe", ccxmlPath: "target.ccxml" }],
        storage: { sqlitePath: path.join(temporary, "board-registry.sqlite") },
        filesystem: { allowedReadRoots: ["old-workspace", "extra"], allowedWriteRoots: ["logs"] },
        programSearchRoots: ["old-workspace", "artifacts"]
      };
      const original = JSON.stringify(boardConfig);
      await writeFile(upgraded.configPath, original);
      const reused = await runSetup(parseSetupArgs(baseArgs), dependencies);
      expect(await readFile(reused.configPath, "utf8")).toBe(original);
      expect(reused.runtimeAction).toBe("reused");
      expect(reused.installDirectory).toBe(upgraded.installDirectory);
      expect(await readFile(reused.entrypoint, "utf8")).toBe("new-runtime");

      const newWorkspace = path.join(temporary, "new-workspace");
      const sideBySide = await runSetup(parseSetupArgs([...baseArgs, "--force", "--workspace", newWorkspace]), dependencies);
      expect(JSON.parse(await readFile(sideBySide.configPath, "utf8"))).toEqual({
        ...boardConfig,
        ccs: { ...boardConfig.ccs, workspacePath: newWorkspace },
        filesystem: { ...boardConfig.filesystem, allowedReadRoots: [newWorkspace, "extra"] },
        programSearchRoots: [newWorkspace, "artifacts"]
      });
      expect(sideBySide.runtimeAction).toBe("installed-side-by-side");
      expect(sideBySide.installDirectory).not.toBe(installDirectory);
      expect(sideBySide.installDirectory).toContain(`${installDirectory}-build`);
      expect(sideBySide.sourceRevision).toBe("new-revision");
      expect(await readFile(sideBySide.entrypoint, "utf8")).toBe("new-runtime");
      expect(await readFile(path.join(installDirectory, "dist", "src", "index.js"), "utf8")).toBe("old-runtime");
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });

  test("forwards installer --force without colliding with dependency refresh", async () => {
    const source = await readFile("scripts/install-source.ps1", "utf8");
    expect(source).not.toContain("[switch]$ForceDependencyInstall");
    expect(source).toContain('$argument -eq "--force-dependency-install"');
    expect(source).toContain("$InstallerArguments += $argument");
  });

  test.skipIf(process.platform === "win32")(
    "locates the packaged runtime when npm launches the installer through a .bin symlink",
    async () => {
      const temporary = await mkdtemp(path.join(os.tmpdir(), "c2000-installer-link-test-"));
      try {
        const packageRoot = path.join(temporary, "node_modules", "c2000-multicore-mcp");
        const installer = path.join(packageRoot, "dist", "src", "installer", "index.js");
        const binDirectory = path.join(temporary, "node_modules", ".bin");
        await mkdir(path.dirname(installer), { recursive: true });
        await mkdir(binDirectory, { recursive: true });
        await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({
          name: "c2000-multicore-mcp"
        }));
        await writeFile(path.join(packageRoot, "dist", "src", "runtime-manifest.json"), "{}");
        await writeFile(installer, "");
        const linkedEntrypoint = path.join(binDirectory, "c2000-multicore-setup");
        await symlink(path.relative(binDirectory, installer), linkedEntrypoint);

        await expect(findPackageRoot(linkedEntrypoint)).resolves.toBe(await realpath(packageRoot));
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    }
  );

  test("resolves an npm-hoisted dependency root", async () => {
    const temporary = await mkdtemp(path.join(os.tmpdir(), "c2000-installer-hoist-test-"));
    try {
      const packageRoot = path.join(temporary, "node_modules", "c2000-multicore-mcp");
      const dependencyRoot = path.join(temporary, "node_modules", "test-hoisted-dependency");
      await mkdir(packageRoot, { recursive: true });
      await mkdir(dependencyRoot, { recursive: true });
      await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({
        name: "c2000-multicore-mcp"
      }));
      await writeFile(path.join(dependencyRoot, "package.json"), JSON.stringify({
        name: "test-hoisted-dependency",
        main: "index.js"
      }));
      await writeFile(path.join(dependencyRoot, "index.js"), "module.exports = {};\n");

      expect(await realpath(resolveInstalledPackageRoot(packageRoot, "test-hoisted-dependency")))
        .toBe(await realpath(dependencyRoot));
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });

  test("falls back to an idempotent managed Codex config block when the CLI is unavailable", async () => {
    const temporary = await mkdtemp(path.join(os.tmpdir(), "c2000-installer-test-"));
    try {
      const packageRoot = path.join(temporary, "package");
      await mkdir(path.join(packageRoot, "dist", "src", "installer"), { recursive: true });
      await mkdir(path.join(packageRoot, "scripts"), { recursive: true });
      await writeFile(path.join(packageRoot, "dist", "src", "index.js"), "");
      await writeFile(path.join(packageRoot, "dist", "src", "installer", "index.js"), "");
      await writeFile(path.join(packageRoot, "scripts", "c2000-mcp-doctor.mjs"), "");
      await writeFile(path.join(packageRoot, "scripts", "mcp-supervisor.mjs"), "");
      await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({ name: "c2000-multicore-mcp" }));
      await writeFile(path.join(packageRoot, "dist", "src", "runtime-manifest.json"), JSON.stringify({
        version: "9.9.9",
        platform: process.platform,
        arch: process.arch,
        nodeModulesAbi: process.versions.modules,
        entrypoints: { proxy: "index.js" }
      }));
      const unavailable = (() => ({
        pid: 0,
        output: [],
        stdout: "",
        stderr: "",
        status: null,
        signal: null,
        error: Object.assign(new Error("not found"), { code: "ENOENT" })
      })) as unknown as typeof spawnSync;
      const options = parseSetupArgs([
        "install",
        "--install-root", path.join(temporary, "install"),
        "--workspace", temporary,
        "--no-skill",
        "--no-doctor"
      ]);
      const codexConfigPath = path.join(temporary, "home", ".codex", "config.toml");
      await mkdir(path.dirname(codexConfigPath), { recursive: true });
      await writeFile(codexConfigPath, [
        "model = \"gpt-test\"",
        "",
        "[mcp_servers.c2000-multicore]",
        "command = \"old-node\"",
        "args = [\"old-entrypoint\"]",
        "",
        "[mcp_servers.c2000-multicore.env]",
        "C2000_MCP_CONFIG = \"old-config.json\"",
        "",
        "[mcp_servers.keep-me]",
        "command = \"keep\"",
        ""
      ].join("\n"));
      const result = await runSetup(options, {
        packageRoot,
        nodeVersion: "v22.17.1",
        homeDirectory: path.join(temporary, "home"),
        cwd: temporary,
        spawn: unavailable
      });
      expect(result.registration).toBe("config-file");
      const configToml = await readFile(result.codexConfigPath!, "utf8");
      expect(configToml).toContain("# BEGIN c2000-multicore-mcp managed block");
      expect(configToml).toContain("[mcp_servers.c2000-multicore]");
      expect(configToml).toContain("C2000_MCP_CONFIG");
      expect(configToml).toContain("mcp-supervisor.mjs");
      expect(configToml).toContain("--current-pointer");
      expect(configToml).toContain("--initial-delay-ms");
      expect(configToml).not.toContain("old-node");
      expect(configToml).toContain("[mcp_servers.keep-me]");
      expect(configToml).toContain("model = \"gpt-test\"");
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });
});
