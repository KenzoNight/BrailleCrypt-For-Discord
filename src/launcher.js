/**
 * Discord Launcher — Finds and restarts Discord with CDP debug port
 * 
 * Security: Uses randomized port bound to 127.0.0.1 only (per Gemini's recommendation)
 */

const { execSync, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const net = require('net');

/**
 * Find a free port on localhost
 */
function findFreePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.listen(0, '127.0.0.1', () => {
            const port = server.address().port;
            server.close(() => resolve(port));
        });
        server.on('error', reject);
    });
}

/**
 * Find Discord's installation path
 */
function findDiscordPath() {
    const localAppData = process.env.LOCALAPPDATA || '';
    const discordBase = path.join(localAppData, 'Discord');

    if (!fs.existsSync(discordBase)) {
        throw new Error(`Discord not found at ${discordBase}`);
    }

    // Find the latest app-* version directory
    const entries = fs.readdirSync(discordBase)
        .filter(e => e.startsWith('app-'))
        .sort()
        .reverse();

    if (entries.length === 0) {
        throw new Error('No Discord app version found');
    }

    const latestApp = path.join(discordBase, entries[0], 'Discord.exe');
    if (!fs.existsSync(latestApp)) {
        throw new Error(`Discord.exe not found at ${latestApp}`);
    }

    return latestApp;
}

/**
 * Find Discord's Update.exe path
 */
function findUpdateExe() {
    const localAppData = process.env.LOCALAPPDATA || '';
    const updateExe = path.join(localAppData, 'Discord', 'Update.exe');

    if (!fs.existsSync(updateExe)) {
        throw new Error(`Update.exe not found at ${updateExe}`);
    }

    return updateExe;
}

/**
 * Kill all running Discord processes
 */
function killDiscord() {
    try {
        execSync('taskkill /F /IM Discord.exe /T', { stdio: 'ignore' });
        console.log('[Launcher] Killed existing Discord processes');
    } catch (e) {
        // No Discord processes running, that's fine
        console.log('[Launcher] No existing Discord processes found');
    }
}

/**
 * Launch Discord with the remote debugging port
 * @param {number} port - The debug port to use (0 = auto-pick)
 * @returns {Promise<{process: ChildProcess, port: number}>}
 */
async function launchDiscord(port = 0) {
    // Get a free port if not specified
    if (port === 0) {
        port = await findFreePort();
    }

    console.log(`[Launcher] Using debug port: ${port}`);

    // Kill existing Discord
    killDiscord();

    // Wait a moment for processes to fully terminate
    await new Promise(r => setTimeout(r, 2000));

    const updateExe = findUpdateExe();

    // Launch Discord via Update.exe with the debug flag
    const discordProcess = spawn(updateExe, [
        '--processStart', 'Discord.exe',
        '--process-start-args', `--remote-debugging-port=${port}`
    ], {
        detached: true,
        stdio: 'ignore'
    });

    discordProcess.unref();

    console.log('[Launcher] Discord launched with remote debugging enabled');
    console.log(`[Launcher] CDP endpoint: http://127.0.0.1:${port}`);

    // Wait for Discord to be ready (the debug port to be accessible)
    await waitForPort(port);

    return { process: discordProcess, port };
}

/**
 * Wait for the debug port to become accessible
 */
function waitForPort(port, maxWaitMs = 30000) {
    return new Promise((resolve, reject) => {
        const startTime = Date.now();

        function tryConnect() {
            if (Date.now() - startTime > maxWaitMs) {
                reject(new Error(`Timeout waiting for port ${port} after ${maxWaitMs}ms`));
                return;
            }

            const socket = new net.Socket();
            socket.setTimeout(1000);

            socket.on('connect', () => {
                socket.destroy();
                console.log(`[Launcher] Debug port ${port} is ready`);
                resolve();
            });

            socket.on('error', () => {
                socket.destroy();
                setTimeout(tryConnect, 1000);
            });

            socket.on('timeout', () => {
                socket.destroy();
                setTimeout(tryConnect, 1000);
            });

            socket.connect(port, '127.0.0.1');
        }

        tryConnect();
    });
}

module.exports = {
    launchDiscord,
    killDiscord,
    findDiscordPath,
    findFreePort
};
