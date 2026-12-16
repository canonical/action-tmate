// @ts-check
import * as core from "@actions/core"
import * as github from "@actions/github"
import { Octokit } from "@octokit/rest"
import fs from "fs"
import os from "os"
import path from "path"
import process from "process"

import { execShellCommand, getValidatedEnvVars, updateSshConfig, useSudoPrefix } from "./helpers"
import * as securityLog from "./securityLog"

// Map os.arch() values to the architectures in tmate release binary filenames.
// Possible os.arch() values documented here:
// https://nodejs.org/api/os.html#os_os_arch
// Available tmate binaries listed here:
// https://packages.ubuntu.com/jammy/tmate
// For different Ubuntu releases, change the release (i.e. jammy) to the
// appropriate release.
const TMATE_ARCH_MAP = {
  arm64: 'arm64v8',
  armhf: 'armhf',
  x64: 'amd64',
  ppc64: 'ppc64',
  riscv64: 'riscv64',
  s390x: 's390x'
};

/** @param {number} ms */
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export async function run() {
  try {
    /*  Indicates whether the POST action is running */
    const isPost = !!core.getState('isPost')
    // Since main and post share the same entry point (lib/index.js), we use
    // saveState/getState to distinguish them. This call has no effect on the
    // current run — it tells the GitHub Actions runner to pass 'isPost' to
    // the post step so it can detect itself. Must happen before any early
    // return (e.g. connectivity-check).
    core.saveState('isPost', 'true')

    if (isPost) {
      const message = core.getState('message')
      const tmate = core.getState('tmate')
      if (tmate && message) {
        const shutdown = async () => {
          core.error('Got signal')
          securityLog.sysShutdown(github.context.actor || "unknown", {
            description: "tmate debug session terminated by a cancellation signal",
          })
          await execShellCommand(`${tmate} kill-session`)
          process.exit(1)
        }
        // This is needed to fully support canceling the post-job Action, for details see
        // https://docs.github.com/en/actions/managing-workflow-runs/canceling-a-workflow#steps-github-takes-to-cancel-a-workflow-run
        process.on('SIGINT', shutdown)
        process.on('SIGTERM', shutdown)
        core.debug("Waiting")
        const hasAnyoneConnectedYet = (() => {
          let result = false
          return async () => {
            return result ||=
              !didTmateQuit()
              && '0' !== await execShellCommand(`${tmate} display -p '#{tmate_num_clients}'`, { quiet: true })
          }
        })()

        let connectTimeoutSeconds = parseInt(core.getInput("connect-timeout-seconds"))
        if (Number.isNaN(connectTimeoutSeconds) || connectTimeoutSeconds <= 0) {
          connectTimeoutSeconds = 10 * 60
        }

        for (let seconds = connectTimeoutSeconds; seconds > 0;) {
          console.log(`${await hasAnyoneConnectedYet()
            ? 'Waiting for session to end'
            : `Waiting for client to connect (at most ${seconds} more second(s))`
            }\n${message}`)

          if (continueFileExists()) {
            core.info("Exiting debugging session because the continue file was created")
            break
          }

          if (didTmateQuit()) {
            core.info("Exiting debugging session 'tmate' quit")
            break
          }

          await sleep(5000)
          if (!await hasAnyoneConnectedYet()) seconds -= 5
        }
        // The wait loop can exit on the connect-timeout or the continue file
        // while the detached tmate server is still reachable. Tear it down
        // before auditing it closed, so sys_shutdown cannot claim the
        // remote-access surface is gone while it is still live.
        if (!didTmateQuit()) {
          await execShellCommand(`${tmate} kill-session`)
        }
        securityLog.sysShutdown(github.context.actor || "unknown", {
          description: "tmate debug session closed (detached mode)",
        })
      }
      return
    }

    let tmateExecutable = "tmate"
    if (core.getInput("install-dependencies") !== "false") {
      core.debug("Installing dependencies")
      const optionalSudoPrefix = useSudoPrefix() ? "sudo " : "";
      await execShellCommand(optionalSudoPrefix + 'DEBIAN_FRONTEND=noninteractive apt-get update');
      await execShellCommand(optionalSudoPrefix + 'DEBIAN_FRONTEND=noninteractive apt-get install -y openssh-client xz-utils');
      await execShellCommand(optionalSudoPrefix + 'DEBIAN_FRONTEND=noninteractive apt-get install -y tmate');

      const tmateArch = TMATE_ARCH_MAP[os.arch()];
      if (!tmateArch) {
        throw new Error(`Unsupported architecture: ${os.arch()}`)
      }
      // We change from downloading tmate from source built tar from GitHub to the
      // Ubuntu packages tmate binary. Hence we've removed support for non Ubuntu/Linux
      // platforms/distributions.
      // This decision is to support different architectures.
      tmateExecutable = path.join("/usr/bin/", "tmate")

      // Optionally start the proxy service.
      try {
        await execShellCommand(optionalSudoPrefix + 'systemctl enable tmate-proxy --now');
      } catch (error) {
        core.info(`tmate-proxy not enabled`);
        core.debug(`tmate-proxy error: ${error.message || error}`);
        if (error.stderr) core.debug(`stderr: ${error.stderr}`);
      }
    }
    core.debug("Installed dependencies successfully");

    if (process.platform === "win32") {
      tmateExecutable = 'CHERE_INVOKING=1 tmate'
    } else {
      core.debug("Generating SSH keys")
      fs.mkdirSync(path.join(os.homedir(), ".ssh"), { recursive: true })
      try {
        await execShellCommand(`echo -e 'y\n'|ssh-keygen -q -t rsa -N "" -f ~/.ssh/id_rsa`);
      } catch { }
      core.debug("Generated SSH-Key successfully")
    }

    let newSessionExtra = ""
    let tmateSSHDashI = ""
    let publicSSHKeysWarning = ""
    const limitAccessToActor = core.getInput("limit-access-to-actor")
    if (limitAccessToActor === "true" || limitAccessToActor === "auto") {
      const { actor, apiUrl } = github.context
      const auth = core.getInput('github-token')
      const octokit = new Octokit({ auth, baseUrl: apiUrl, request: { fetch } });

      const keys = await octokit.users.listPublicKeysForUser({
        username: actor
      })
      if (keys.data.length === 0) {
        if (limitAccessToActor === "auto") publicSSHKeysWarning = `No public SSH keys found for ${actor}; continuing without them even if it is less secure (please consider adding an SSH key, see https://docs.github.com/en/authentication/connecting-to-github-with-ssh/adding-a-new-ssh-key-to-your-github-account)`
        else {
          securityLog.authzFail(actor || "unknown", "no_registered_key", {
            description: "Debug session access denied: triggering actor has no registered SSH key",
          })
          throw new Error(`No public SSH keys registered with ${actor}'s GitHub profile`)
        }
      } else {
        const sshPath = path.join(os.homedir(), ".ssh")
        await fs.promises.mkdir(sshPath, { recursive: true })
        const authorizedKeysPath = path.join(sshPath, "authorized_keys")
        await fs.promises.appendFile(authorizedKeysPath, keys.data.map(e => e.key).join('\n'))
        newSessionExtra = `-a "${authorizedKeysPath}"`
        tmateSSHDashI = "ssh -i <path-to-private-SSH-key>"
      }
    }

    const tmate = `${tmateExecutable} -S /tmp/tmate.sock`;

    // Work around potential `set -e` commands in `~/.profile` (looking at you, `setup-miniconda`!)
    await execShellCommand(`echo 'set +e' >/tmp/tmate.bashrc`);
    let setDefaultCommand = `set-option -g default-command "bash --rcfile /tmp/tmate.bashrc" \\;`;

    // The regexes used here for validation are lenient, i.e. may accept
    // values that are not, strictly speaking, valid, but should be good
    // enough for detecting obvious errors, which is all we want here.
    const options = {
      "tmate-server-host": /^[a-z\d\-]+(\.[a-z\d\-]+)*$/i,
      "tmate-server-port": /^\d{1,5}$/,
      "tmate-server-rsa-fingerprint": /./,
      "tmate-server-ed25519-fingerprint": /./,
    }

    let host = "";
    let port = "";
    for (const [key, option] of Object.entries(options)) {
      const value = getValidatedEnvVars(key, option);
      if (value !== undefined) {
        setDefaultCommand = `${setDefaultCommand} set-option -g ${key} "${value}" \\;`;
        if (key === "tmate-server-host") {
          host = value;
        }
        if (key === "tmate-server-port") {
          port = value;
        }
      }
    }

    await updateSshConfig(host || "ssh.tmate.io");

    core.debug("Creating new session")
    await execShellCommand(`${tmate} ${newSessionExtra} ${setDefaultCommand} new-session -d`);
    await execShellCommand(`${tmate} wait tmate-ready`);
    core.debug("Created new session successfully")

    core.debug("Fetching connection strings")
    const tmateSSH = await execShellCommand(`${tmate} display -p '#{tmate_ssh}'`);
    const tmateWeb = await execShellCommand(`${tmate} display -p '#{tmate_web}'`);

    if (core.getInput("connectivity-check") === "true") {
      core.info("Connectivity check: tmate session created successfully")
      core.info(`SSH: ${tmateSSH}`)
      if (tmateWeb) {
        core.info(`Web shell: ${tmateWeb}`)
      }
      await execShellCommand(`${tmate} kill-session`)
      core.info("Connectivity check: session terminated, connectivity verified")
      return
    }

    const tmateSSHPrompt = tmateSSH.replace(/^ssh /, "ssh -o ServerAliveInterval=15 ")

    securityLog.sysStartup(github.context.actor || "unknown", {
      description: "tmate debug session opened; a remote-access surface is now live on the runner",
    })

    const detached = core.getInput("detached")
    if (detached === "true") {
      core.debug("Entering detached mode")

      let message = ''
      if (publicSSHKeysWarning) {
        message += `::warning::${publicSSHKeysWarning}\n`
      }
      if (tmateWeb) {
        message += `::notice::Web shell: ${tmateWeb}\n`
      }
      message += `::notice::SSH: ${tmateSSHPrompt}\n`
      if (tmateSSHDashI) {
        message += `::notice::or: ${tmateSSHPrompt.replace(/^ssh/, tmateSSHDashI)}\n`
      }
      core.saveState('message', message)
      core.saveState('tmate', tmate)

      // Set the SSH command as an output so other jobs can use it
      core.setOutput('ssh-command', tmateSSH)
      // Extract and set the raw SSH address (without the "ssh" prefix)
      core.setOutput('ssh-address', tmateSSH.replace(/^ssh /, ''))
      if (tmateWeb) {
        core.setOutput('web-url', tmateWeb)
      }

      console.log(message)
      return
    }

    core.debug("Entering main loop")
    while (true) {
      if (publicSSHKeysWarning) {
        core.warning(publicSSHKeysWarning)
      }
      if (tmateWeb) {
        core.info(`Web shell: ${tmateWeb}`);
      }
      core.info(`SSH: ${tmateSSHPrompt}`);
      if (tmateSSHDashI) {
        core.info(`or: ${tmateSSHPrompt.replace(/^ssh/, tmateSSHDashI)}`)
      }

      if (continueFileExists()) {
        core.info("Exiting debugging session because the continue file was created")
        break
      }

      if (didTmateQuit()) {
        core.info("Exiting debugging session 'tmate' quit")
        break
      }

      await sleep(5000)
    }

    securityLog.sysShutdown(github.context.actor || "unknown", {
      description: "tmate debug session closed",
    })

  } catch (error) {
    core.setFailed(error);
  }
}

function didTmateQuit() {
  const tmateSocketPath = process.platform === "win32" ? `${core.getInput("msys2-location") || "C:\\msys64"}/tmp/tmate.sock` : "/tmp/tmate.sock"
  return !fs.existsSync(tmateSocketPath)
}

function continueFileExists() {
  const continuePath = process.platform === "win32" ? `${core.getInput("msys2-location") || "C:\\msys64"}/continue` : "/continue"
  return fs.existsSync(continuePath) || fs.existsSync(path.join(process.env.GITHUB_WORKSPACE, "continue"))
}
