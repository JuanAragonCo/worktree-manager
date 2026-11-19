#!/usr/bin/env node

import chalk from "chalk";
import ora from "ora";
import process from "node:process";
import { program } from "commander";
import {
  exec as execCallback,
  execFile,
  execSync,
  spawn,
} from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import {
  appendFile,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { select, confirm, input } from "@inquirer/prompts";
import { version } from "./package.json";

const execAsync = promisify(execCallback);
const execFileAsync = promisify(execFile);

async function checkGitExit(child, command) {
  const [[code, signal], stderr] = await Promise.all([
    once(child, "close"),
    text(child.stderr),
  ]);
  if (code !== 0) {
    const status = signal ? `signal ${signal}` : `exit code ${code}`;
    const details = stderr.trim();
    throw new Error(
      `git ${command} failed (${status})${details ? `: ${details}` : ""}`,
    );
  }
}

function reportExecError(err) {
  if (!err.stdout) return err;

  console.log(chalk.red(err.stdout.toString()));
  console.log(chalk.red(err.stack));
  return new Error("See the error above");
}

function exec(command, options) {
  try {
    return execSync(command, options);
  } catch (err) {
    throw reportExecError(err);
  }
}

async function getMainBranch(cwd) {
  const { stdout } = await execFileAsync("git", ["symbolic-ref", "HEAD"], {
    cwd,
  });
  return stdout.trim().slice("refs/heads/".length);
}

const BRANCH_UPDATE_COOLDOWN_MS = 2_000; // 2 Seconds
const lastBranchUpdates = new Map();

async function updateBranch(branchName, force = false) {
  const lastUpdate = lastBranchUpdates.get(branchName);
  if (
    lastUpdate &&
    (!force || lastUpdate.force) &&
    performance.now() - lastUpdate.completedAt < BRANCH_UPDATE_COOLDOWN_MS
  ) {
    return;
  }

  await execAsync(
    `git fetch origin ${branchName}:${branchName} --update-head-ok ${force ? "-f" : ""} 2>&1`,
  );
  lastBranchUpdates.set(branchName, { completedAt: performance.now(), force });
}

const DEFAULT_UPDATED_FILES_CACHE_TTL_MS = 10 * 60 * 1000; // 10 Minutes
const CACHE_FOOTER_BYTES = 8;

async function getUpdatedFilesCachePath(worktree) {
  const cacheDir = join("/tmp", `wtm-updated-files-v2-${process.getuid()}`);
  const key = createHash("sha256").update(worktree).digest("hex");
  try {
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    const directory = await lstat(cacheDir);
    if (
      !directory.isDirectory() ||
      directory.uid !== process.getuid() ||
      (directory.mode & 0o077) !== 0
    ) {
      return;
    }
    return join(cacheDir, `${key}.cache`);
  } catch {
    // The scan can run without a shared cache.
  }
}

async function readUpdatedFilesCache(cachePath, head, mainCommit, keepPatch) {
  let file;
  let keepOpen = false;
  try {
    file = await open(cachePath, "r");
    const { size } = await file.stat();
    if (size <= CACHE_FOOTER_BYTES) return;
    const footerOffset = size - CACHE_FOOTER_BYTES;
    const footer = Buffer.alloc(CACHE_FOOTER_BYTES);
    const { bytesRead } = await file.read(
      footer,
      0,
      footer.length,
      footerOffset,
    );
    if (bytesRead !== footer.length) return;
    const metadataOffset = Number(footer.readBigUInt64LE());
    if (!Number.isSafeInteger(metadataOffset) || metadataOffset >= footerOffset)
      return;
    const cached = JSON.parse(
      await text(
        file.createReadStream({
          start: metadataOffset,
          end: footerOffset - 1,
          autoClose: false,
        }),
      ),
    );
    const { ttlMs = DEFAULT_UPDATED_FILES_CACHE_TTL_MS } = cached;
    const age = Date.now() - cached.createdAt;
    if (
      cached.head === head &&
      cached.mainCommit === mainCommit &&
      age >= 0 &&
      Number.isFinite(ttlMs) &&
      age < ttlMs &&
      Array.isArray(cached.files) &&
      cached.files.every(
        ({ path, start, end }) =>
          typeof path === "string" &&
          Number.isSafeInteger(start) &&
          start >= 0 &&
          Number.isSafeInteger(end) &&
          end >= start &&
          end < metadataOffset,
      )
    ) {
      keepOpen = keepPatch && cached.files.length > 0;
      return { files: cached.files, patchFile: keepOpen ? file : undefined };
    }
  } catch {
    // A missing or unreadable cache entry needs a fresh scan.
  } finally {
    if (!keepOpen) await file?.close();
  }
}

async function saveUpdatedFilesPatch(
  git,
  paths,
  { cachePath, head, mainCommit, keepPatch },
) {
  const directory = cachePath ? dirname(cachePath) : tmpdir();
  const tempPath = join(directory, `wtm-patch-${randomUUID()}.tmp`);
  const header = Buffer.from("\ndiff --git ");
  const starts = paths.length ? [0] : [];
  let bytesWritten = 0;
  let tail = Buffer.alloc(0);

  async function* indexPatches(chunks) {
    for await (const chunk of chunks) {
      // Keep enough bytes to recognize a patch header split across chunks.
      const bytes = Buffer.concat([tail, chunk]);
      const chunkStart = bytesWritten - tail.length;
      let index = bytes.indexOf(header);
      while (index !== -1) {
        starts.push(chunkStart + index + 1);
        index = bytes.indexOf(header, index + header.length);
      }
      tail = bytes.subarray(-(header.length - 1));
      bytesWritten += chunk.length;
      yield chunk;
    }
  }

  try {
    const results = await Promise.allSettled([
      pipeline(
        git.stdout,
        indexPatches,
        createWriteStream(tempPath, { flags: "wx", mode: 0o600 }),
      ),
      checkGitExit(git, "diff"),
    ]);
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
    if (
      paths.length !== starts.length ||
      Boolean(bytesWritten) !== Boolean(paths.length)
    ) {
      throw new Error(
        "Git returned different file lists for diff names and patches",
      );
    }
    const files = paths.map((path, index) => ({
      path,
      start: starts[index],
      end: (starts[index + 1] ?? bytesWritten) - 1,
    }));
    const patchFile =
      keepPatch && files.length ? await open(tempPath, "r") : undefined;
    if (cachePath) {
      // Keep patches and metadata in one file so an atomic rename publishes both.
      try {
        const entry = {
          head,
          mainCommit,
          createdAt: Date.now(),
          ttlMs: DEFAULT_UPDATED_FILES_CACHE_TTL_MS,
          files,
        };
        await appendFile(tempPath, JSON.stringify(entry));
        const footer = Buffer.alloc(CACHE_FOOTER_BYTES);
        footer.writeBigUInt64LE(BigInt(bytesWritten));
        await appendFile(tempPath, footer);
        await rename(tempPath, cachePath);
      } catch {
        // The current scan can still use the files and its open patch file.
      }
    }
    return { files, patchFile };
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
  }
}

async function getComparisonTree(worktree, head, mainCommit, snapshot) {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["merge-base", head, mainCommit],
      {
        cwd: worktree,
      },
    );
    const base = stdout.trim();
    if (base === mainCommit) return snapshot;

    const { stdout: mergeResult } = await execFileAsync(
      "git",
      [
        "merge-tree",
        "--write-tree",
        "--no-messages",
        `--merge-base=${base}`,
        snapshot,
        mainCommit,
      ],
      { cwd: worktree },
    );
    return mergeResult.trim();
  } catch (err) {
    // Show the worktree's contents when the merge conflicts or Git cannot perform it.
    if (err.code === 1 || err.code === 129) return snapshot;
    throw err;
  }
}

async function calculateUpdatedFiles(
  worktree,
  { head, mainCommit, cachePath, keepPatch },
) {
  const tempDir = await mkdtemp(join(tmpdir(), "wtm-index-"));
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--git-path", "index"],
      {
        cwd: worktree,
      },
    );
    const indexPath = resolve(worktree, stdout.replace(/\r?\n$/, ""));
    const tempIndex = join(tempDir, "index");
    // Copy the index so git add includes new files without changing what the user staged.
    try {
      await copyFile(indexPath, tempIndex);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    const env = { ...process.env, GIT_INDEX_FILE: tempIndex };
    const add = spawn("git", ["add", "."], {
      cwd: worktree,
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    await checkGitExit(add, "add");

    const { stdout: tree } = await execFileAsync("git", ["write-tree"], {
      cwd: worktree,
      env,
    });
    const comparisonTree = await getComparisonTree(
      worktree,
      head,
      mainCommit,
      tree.trim(),
    );

    function diff(...format) {
      return spawn(
        "git",
        [
          "diff",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--submodule=short",
          "--find-renames",
          ...format,
          mainCommit,
          comparisonTree,
          "--",
        ],
        { cwd: worktree, stdio: ["ignore", "pipe", "pipe"] },
      );
    }

    const git = diff("--name-only", "-z");
    const [names] = await Promise.all([
      text(git.stdout),
      checkGitExit(git, "diff"),
    ]);
    const paths = names.split("\0").filter(Boolean);
    if (!cachePath && !keepPatch) return { files: paths };
    try {
      return await saveUpdatedFilesPatch(diff("--patch"), paths, {
        cachePath,
        head,
        mainCommit,
        keepPatch,
      });
    } catch (err) {
      if (
        !keepPatch &&
        ["EACCES", "EDQUOT", "ENOSPC", "EROFS"].includes(err.code)
      ) {
        return { files: paths };
      }
      throw err;
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function getUpdatedFiles(
  worktree,
  head,
  mainCommit,
  useCache,
  keepPatch,
) {
  const cachePath = useCache
    ? await getUpdatedFilesCachePath(worktree)
    : undefined;
  if (cachePath) {
    const cached = await readUpdatedFilesCache(
      cachePath,
      head,
      mainCommit,
      keepPatch,
    );
    if (cached) return cached;
  }
  return calculateUpdatedFiles(worktree, {
    head,
    mainCommit,
    cachePath,
    keepPatch,
  });
}

async function printPatch(patchFile, { start, end }) {
  const write = promisify(process.stdout.write.bind(process.stdout));
  const buffer = Buffer.allocUnsafe(64 * 1024);
  await write("\n");
  for (let offset = start; offset <= end;) {
    const length = Math.min(buffer.length, end - offset + 1);
    const { bytesRead } = await patchFile.read(buffer, 0, length, offset);
    if (bytesRead === 0) throw new Error("Cached patch was truncated");
    await write(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  await write("\n");
}

async function listWorktrees() {
  const { stdout } = await execFileAsync("git", [
    "worktree",
    "list",
    "--porcelain",
    "-z",
  ]);
  return stdout
    .split("\0\0")
    .filter(Boolean)
    .map((record) => {
      const [path, ...fields] = record.split("\0");
      const branch = fields.find((field) =>
        field.startsWith("branch refs/heads/"),
      );
      return {
        name: path.slice("worktree ".length),
        branch:
          branch?.slice("branch refs/heads/".length) ??
          (fields.includes("detached") ? "detached HEAD" : ""),
        hash: fields
          .find((field) => field.startsWith("HEAD "))
          ?.slice("HEAD ".length),
        isBare: fields.includes("bare"),
      };
    });
}

function formatWorktree(wt) {
  const shortName = wt.name.split("/").slice(-1);

  const branch = chalk.cyan(`[${wt.branch}]`);

  if (wt.updatedFileCount === undefined) {
    return chalk.white(`-> ${shortName} ${branch}`);
  } else if (wt.isSafe) {
    return chalk.white(
      `-> ${shortName} ${branch}${wt.isMain ? chalk.yellow(" (Main Worktree)") : ""}`,
    );
  } else {
    return chalk.magenta(
      `-> ${shortName} ${branch} (Unsafe to remove: ${wt.updatedFileCount} file${wt.updatedFileCount === 1 ? "" : "s"})`,
    );
  }
}

async function removeWorktree(name, branch) {
  const cwd = process.cwd();

  if (name === cwd) {
    throw new Error(`Navigate to another directory before removing: ${name}`);
  }

  await execFileAsync("git", ["worktree", "remove", "--", name]);
  await execFileAsync("git", ["branch", "-D", "--", branch]);

  const remoteBranches = listRemoteBranches();

  const remoteBranch = remoteBranches.find(
    (brnch) => brnch.branchName === branch,
  );
  const deleteBranch =
    remoteBranch &&
    (await confirm({
      message: `Do you wish to delete the remote? (${remoteBranch.branchName})`,
    }));
  if (deleteBranch) {
    await execFileAsync("git", [
      "push",
      "--delete",
      "origin",
      remoteBranch.branchName,
    ]);
    console.log(
      chalk.green(`Remote branch "${remoteBranch.branchName}" removed`),
    );
  }
}

async function enrichWorktrees(
  trees,
  mainBranch,
  { fetch = true, allowStale = false, useCache = true } = {},
) {
  const spinner = ora({
    discardStdin: false,
    // A pseudo-terminal can report a width of zero before it has been sized.
    isSilent: process.stderr.columns === 0,
  });
  function showProgress(text) {
    if (spinner.isEnabled) spinner.start(text);
  }

  const bareTree = trees.find((tree) => tree.isBare);
  async function resolveMainCommit() {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--verify", `refs/heads/${mainBranch}`],
      { cwd: bareTree.name },
    );
    return stdout.trim();
  }

  try {
    const cachedCounts = new Map();
    let mainCommit;
    let shouldFetch = fetch === true;
    if (fetch === "on-cache-miss") {
      mainCommit = await resolveMainCommit().catch((err) => {
        if (err.code !== 128) throw err;
      });
      for (const tree of trees) {
        if (tree.isBare) continue;
        const cachePath = mainCommit
          ? await getUpdatedFilesCachePath(tree.name)
          : undefined;
        const cached = cachePath
          ? await readUpdatedFilesCache(cachePath, tree.hash, mainCommit, false)
          : undefined;
        if (cached) cachedCounts.set(tree.name, cached.files.length);
        else shouldFetch = true;
      }
    }

    if (shouldFetch) {
      showProgress(`Fetching "${mainBranch}"…`);
      try {
        await updateBranch(mainBranch, true);
      } catch (err) {
        spinner.stop();
        const error = reportExecError(err);
        if (!allowStale) throw error;
        console.log(
          chalk.yellow(`It wasn't possible to fetch "${mainBranch}"`),
        );
      }
      const fetchedCommit = await resolveMainCommit();
      if (fetchedCommit !== mainCommit) cachedCounts.clear();
      mainCommit = fetchedCommit;
    }

    mainCommit ??= await resolveMainCommit();
    const enriched = [];
    for (const tree of trees) {
      const isMain = tree.branch === mainBranch;
      const shortName = tree.name.split("/").slice(-1).join("");
      let updatedFileCount = cachedCounts.get(tree.name);
      if (!tree.isBare && updatedFileCount === undefined) {
        showProgress(`Checking worktree "${shortName}"…`);
        const { files } = await getUpdatedFiles(
          tree.name,
          tree.hash,
          mainCommit,
          useCache,
          false,
        );
        updatedFileCount = files.length;
      }
      updatedFileCount ??= 0;
      const isSafe = !tree.isBare && !isMain && updatedFileCount === 0;

      enriched.push({
        ...tree,
        isMain,
        isSafe,
        shortName,
        updatedFileCount,
        mainCommit,
      });
    }
    return enriched;
  } finally {
    spinner.stop();
  }
}

program.version(version, "-v, --version", "Outputs the current version");

program
  .command("list")
  .description("Lists worktrees inside the current directory")
  .option("--no-fetch", "Disables fetching the main branch before running")
  .option(
    "-n, --no-enrich",
    "Disables checks for safety deletion, or main branch",
  )
  .action(async (opts) => {
    try {
      const wts = await listWorktrees();
      const bareTree = wts.find((tree) => tree.isBare);
      if (!bareTree) {
        console.log(chalk.red("This is not a worktree"));
        return;
      }
      if (wts.length === 1) {
        console.log(chalk.yellow("There are no worktrees"));
        return;
      }
      const mainBranch = await getMainBranch(bareTree.name);

      const enriched = opts.enrich
        ? await enrichWorktrees(wts, mainBranch, {
            fetch: opts.fetch,
            allowStale: true,
          })
        : wts;

      console.log(chalk.blueBright(`Found ${enriched.length - 1} worktrees:`));
      for (const wt of enriched) {
        if (wt.isBare) continue;
        console.log(formatWorktree(wt));
      }
    } catch (err) {
      console.error(err);
    }
  });

function listRemoteBranches() {
  const result = exec("git ls-remote --head 2>&1").toString();
  const lines = result.split("\n").slice(1);

  return lines.map((line) => {
    const [hash, branchName] = line.split(/\s+/);

    return {
      hash,
      branchName: branchName && branchName.replace("refs/heads/", ""),
    };
  });
}

program
  .command("remove")
  .description("Removes a worktree from a list")
  .option("-a, --all-safe", "Removes all worktrees that are safe to remove")
  .action(async (opts) => {
    const wts = await listWorktrees();
    const bareTree = wts.find((tree) => tree.isBare);
    if (!bareTree) {
      throw new Error("This is not a worktree");
    }
    const mainBranch = await getMainBranch(bareTree.name);
    const enriched = await enrichWorktrees(wts, mainBranch, {
      useCache: false,
    });

    if (opts.allSafe) {
      for (const wt of enriched) {
        if (!wt.isSafe || wt.isBare) continue;
        await removeWorktree(wt.name, wt.branch);
        console.log(chalk.greenBright(`${wt.name} removed successfully!`));
      }
      return;
    }

    const validOptions = enriched.filter((wt) => !wt.isBare);
    if (!validOptions.length) {
      console.log(chalk.yellow("There are no worktrees to delete"));
      return;
    }

    const selection = await select({
      message: "Which worktree you wish to remove",
      choices: validOptions.map((wt) => {
        return {
          name: formatWorktree(wt),
          value: wt,
        };
      }),
    });

    if (!selection.isSafe) {
      const confirmation = await confirm({
        message: "This is not a safe branch, are you sure?",
      });
      if (!confirmation)
        return console.log(chalk.yellowBright("The branch was not removed"));
    }

    await removeWorktree(selection.name, selection.branch);
    console.log(chalk.greenBright("Worktree removed!"));
  });

const SANITIZE_REGEX = /[^a-zA-Z\/\-]/g;

function createWorktree(name, branchName) {
  exec(`git worktree add ${name} -b ${branchName}`);
}

function changeWorkDir(name) {
  exec(`cd ${name}`);
}

program
  .command("add")
  .argument("<name>")
  .argument("[branch]")
  .option("--no-fetch", "Cancels fetching the main branch before")
  .description("Adds a worktree")
  .action(async (name, branch, opts) => {
    const wts = await listWorktrees();
    const bareBranch = wts.find((wt) => wt.isBare);
    if (!bareBranch) {
      console.log(chalk.red("This is not a valid worktree"));
      return;
    }
    if (opts.fetch) {
      console.log(chalk.blue(`Fetching "${bareBranch.name}" branch...`));
      const mainBranch = await getMainBranch(bareBranch.name);
      try {
        await updateBranch(mainBranch, true);
      } catch (err) {
        reportExecError(err);
        console.log(
          chalk.yellow(`It wasn't possible to fetch "${mainBranch}"`),
        );
      }
    }

    const branchName =
      branch ||
      (await input({
        message: "Enter a branch name",
        default: `feature/${name}`,
      }));

    const s_branchName = branchName.replace(SANITIZE_REGEX, "");
    const s_name = name.replace(SANITIZE_REGEX, "");

    createWorktree(s_name, s_branchName);
    console.log(
      chalk.greenBright(`Worktree ${s_name}(${s_branchName}) created!`),
    );
    changeWorkDir(s_name);
    console.log(chalk.greenBright(`Change working directory to "${s_name}"`));
  });

async function inspectWorktrees(opts) {
  const wts = await listWorktrees();
  const bareBranch = wts.find((wt) => wt.isBare);
  if (!bareBranch) {
    console.log(chalk.red("This is not a valid worktree"));
    return;
  }
  const mainBranch = await getMainBranch(bareBranch.name);
  const enriched = await enrichWorktrees(wts, mainBranch, {
    fetch: opts.fetch ? true : "on-cache-miss",
  });
  const valid = enriched.filter((wt) => wt.updatedFileCount > 0);
  if (!valid.length) {
    console.log(chalk.blue("There are no changed files"));
    return;
  }

  const selection = await select({
    message: "Select which branch you want to inspect:",
    choices: valid.map((wt) => ({
      value: wt,
      name: formatWorktree(wt),
    })),
  });

  const { files, patchFile } = await getUpdatedFiles(
    selection.name,
    selection.hash,
    selection.mainCommit,
    true,
    true,
  );
  if (!patchFile) {
    console.log(chalk.blue("There are no changed files"));
    return;
  }
  try {
    const choices = [
      ...files.map((file) => ({
        name: file.path.replace(/[\x00-\x1f\x7f]/g, (char) =>
          JSON.stringify(char).slice(1, -1),
        ),
        value: file,
      })),
      { name: "Done", value: null },
    ];
    let file;
    do {
      file = await select({
        message: "Select a changed file to inspect",
        choices,
        default: file,
      });
      if (file) await printPatch(patchFile, file);
    } while (file);
  } finally {
    await patchFile.close();
  }
}

program
  .command("inspect")
  .option("--fetch", "Fetch the main branch before checking the cache")
  .action(inspectWorktrees);

await program.parseAsync();
